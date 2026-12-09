/**
 * SWB-ECON-SERVER-001 — inbound read cost is mailbox-size independent.
 *
 * The routine poll path is `getInbox`. Before this change it ran a COUNT over
 * every non-acknowledged delivery for the recipient AND paged with OFFSET, so a
 * caught-up client paid for the whole mailbox on every tick (the evidence in
 * issue #19: getInbox COUNT + OFFSET = 95.2% of Dec 8 D1 reads).
 *
 * These tests use the repo's real SQLite engine (SqliteAdapter + the shipped
 * schema), a recording proxy over the same session, and synthetic deliveries.
 * They assert three separate things, because any one alone would be weak:
 *   1. QUERY SHAPE — the watermark path issues no COUNT and no OFFSET;
 *   2. QUERY PLAN — the watermark read is an indexed range search, while the
 *      legacy read scans deliveries to count them;
 *   3. BEHAVIOUR — pages, truncation, empty page, cursor decoding and the
 *      untouched legacy contract.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import type { AuthPrincipal } from '../../src/core/types.js';

const PROJECT = 'proj-econ';
const SENDER = 'sender-agent';
const RECEIVER = 'receiver-agent';

/** Records the SQL the service issues, without changing behaviour. */
function recording(db: SqliteAdapter): { db: SqliteAdapter; sql: string[] } {
  const sql: string[] = [];
  const proxy = new Proxy(db as unknown as Record<string, unknown>, {
    get(target, prop) {
      const value = target[prop as string];
      if (typeof value !== 'function') return value;
      if (prop === 'query' || prop === 'queryFirst') {
        return (...args: unknown[]) => {
          sql.push(String(args[0]));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (value as (...a: unknown[]) => unknown).bind(target);
    },
  });
  return { db: proxy as unknown as SqliteAdapter, sql };
}

async function seedDeliveries(db: SqliteAdapter, count: number): Promise<void> {
  if (count === 0) return;
  // One sender -> one recipient, sequences 1..count, all STORED.
  await db.exec(`
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${count})
    INSERT INTO messages (project_id, sender_id, id, recipient_type, recipient_id, kind, subject, payload,
      payload_hash, envelope_hash, priority, created_at)
    SELECT '${PROJECT}', '${SENDER}', 'msg-' || n, 'endpoint', '${RECEIVER}', 'chat/text.v1',
      'subject ' || n, '{"text":"x"}', 'ph' || n, 'eh' || n, 'normal', ${Date.now()}
    FROM seq;
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${count})
    INSERT INTO message_deliveries (project_id, message_id, sender_id, recipient_id, sequence, status, delivered_at)
    SELECT '${PROJECT}', 'msg-' || n, '${SENDER}', '${RECEIVER}', n, 'STORED', ${Date.now()}
    FROM seq;
  `);
}

describe('SWB-ECON-SERVER-001 inbox read cost', () => {
  let db: SqliteAdapter;
  let service: SwitchboardService;
  let principal: AuthPrincipal;
  let recorder: { db: SqliteAdapter; sql: string[] };

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    const auth = new AuthService(db);
    await auth.createProject(PROJECT, 'Economy');
    await auth.registerEndpoint(PROJECT, SENDER, 'Sender', 'agent');
    await auth.registerEndpoint(PROJECT, RECEIVER, 'Receiver', 'agent');
    await auth.issueToken(PROJECT, SENDER, 'sender-token-econ-000000000001', ['read', 'write']);
    await auth.issueToken(PROJECT, RECEIVER, 'receiver-token-econ-000000001', ['read', 'write']);
    principal = await auth.authenticate('Bearer receiver-token-econ-000000001');
    recorder = recording(db);
    service = new SwitchboardService(recorder.db);
  });

  it('watermark read issues no COUNT and no OFFSET; legacy read still does', async () => {
    await seedDeliveries(db, 10);

    recorder.sql.length = 0;
    await service.getInbox(principal, { limit: 4, sinceSequence: 0 });
    const watermarkSql = recorder.sql.join(' ');
    expect(watermarkSql).toMatch(/d\.sequence > \?/);
    expect(watermarkSql).not.toMatch(/COUNT\(/i);
    expect(watermarkSql).not.toMatch(/OFFSET/i);

    recorder.sql.length = 0;
    await service.getInbox(principal, { limit: 4 });
    const legacySql = recorder.sql.join(' ');
    expect(legacySql).toMatch(/COUNT\(/i);
    expect(legacySql).toMatch(/OFFSET/i);
  });

  it('watermark read is an indexed range search; legacy read scans deliveries', async () => {
    await seedDeliveries(db, 50);
    const plan = async (sql: string, params: unknown[]) =>
      (await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params))
        .map((row) => row.detail).join(' | ');

    const watermarkPlan = await plan(
      `SELECT d.sequence FROM message_deliveries d
       WHERE d.project_id = ? AND d.recipient_id = ? AND d.status != 'ACKNOWLEDGED' AND d.sequence > ?
       ORDER BY d.sequence ASC LIMIT ?`,
      [PROJECT, RECEIVER, 0, 5],
    );
    const legacyCountPlan = await plan(
      `SELECT COUNT(*) as cnt FROM message_deliveries
       WHERE project_id = ? AND recipient_id = ? AND status != 'ACKNOWLEDGED'`,
      [PROJECT, RECEIVER],
    );

    // Indexed, ordered walk — the plan must not require a temporary sort.
    expect(watermarkPlan).toMatch(/idx_deliveries_recipient_seq/i);
    expect(watermarkPlan).not.toMatch(/TEMP B-TREE/i);
    // The legacy count has to visit the deliveries; that is the cost removed
    // from routine polling (it stays for the explicit operator path).
    expect(legacyCountPlan).toMatch(/message_deliveries|idx_deliveries/i);
  });

  it('pages, truncation and the caught-up idle case', async () => {
    await seedDeliveries(db, 10);

    const first = await service.getInbox(principal, { limit: 4, sinceSequence: 0 });
    expect(first.deliveries.map((d) => d.deliverySequence)).toEqual([1, 2, 3, 4]);
    expect(first.hasMore).toBe(true);
    expect(first.nextSince).toBe(4);
    expect(first.total).toBeNull();

    const second = await service.getInbox(principal, { limit: 4, sinceSequence: first.nextSince! });
    expect(second.deliveries.map((d) => d.deliverySequence)).toEqual([5, 6, 7, 8]);
    expect(second.hasMore).toBe(true);

    const third = await service.getInbox(principal, { limit: 4, sinceSequence: second.nextSince! });
    expect(third.deliveries.map((d) => d.deliverySequence)).toEqual([9, 10]);
    expect(third.hasMore).toBe(false); // a short page is NOT "more"
    expect(third.nextSince).toBe(10);

    // Caught up: empty page, watermark unchanged, no more work to signal.
    const idle = await service.getInbox(principal, { limit: 4, sinceSequence: third.nextSince! });
    expect(idle.deliveries).toEqual([]);
    expect(idle.hasMore).toBe(false);
    expect(idle.nextSince).toBe(10);
    expect(idle.total).toBeNull();
  });

  it('accepts the existing opaque cursor and returns one back', async () => {
    await seedDeliveries(db, 6);
    const cursor = service.encodeCursor(2);
    const page = await service.getInbox(principal, { limit: 2, sinceCursor: cursor });
    expect(page.deliveries.map((d) => d.deliverySequence)).toEqual([3, 4]);
    expect(page.nextSince).toBe(4);
    expect(service.decodeCursor(page.nextCursor)).toBe(4);
    // An explicit integer wins when both are supplied.
    const both = await service.getInbox(principal, { limit: 2, sinceSequence: 4, sinceCursor: service.encodeCursor(0) });
    expect(both.deliveries.map((d) => d.deliverySequence)).toEqual([5, 6]);
  });

  it('rejects malformed watermarks and page limits before issuing any mailbox query', async () => {
    await seedDeliveries(db, 10);
    const malformed = [
      { sinceSequence: NaN }, { sinceSequence: -1 }, { sinceSequence: 1.5 },
      { sinceSequence: Number.MAX_SAFE_INTEGER + 1 }, { limit: -1 }, { limit: 0 }, { limit: 33 },
      { offset: -1 }, { sinceCursor: ' ' }, { sinceCursor: '1e3' },
      { sinceCursor: Buffer.from(JSON.stringify({ seq: null, v: 1 })).toString('base64') },
      { sinceCursor: Buffer.from(JSON.stringify({ seq: '5', v: 1 })).toString('base64') },
      { sinceCursor: Buffer.from(JSON.stringify({ seq: 5, v: 2 })).toString('base64') },
    ];
    for (const options of malformed) {
      recorder.sql.length = 0;
      await expect(service.getInbox(principal, options)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(recorder.sql).toEqual([]);
    }
    await expect(service.getInbox(principal, { sinceSequence: 5, sinceCursor: 'foreign' }))
      .resolves.toMatchObject({ nextSince: 10, total: null });
  });

  it('rejects malformed HTTP query parameters instead of switching to legacy reads', async () => {
    const app = createSwitchboardApp({ authService: new AuthService(db), service });
    const headers = { Authorization: 'Bearer receiver-token-econ-000000001' };
    await seedDeliveries(db, 10);
    for (const query of ['since_sequence=', 'since_sequence=garbage', 'since_sequence=-1', 'since_sequence=1.5', 'limit=-1', 'limit=0', 'offset=-1']) {
      recorder.sql.length = 0;
      const response = await app.request('/api/v1/inbox?' + query, { headers });
      expect(response.status, query).toBe(400);
      expect(recorder.sql).toEqual([]);
    }
    const valid = await app.request('/api/v1/inbox?since_sequence=0&limit=4', { headers });
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ nextSince: 4, total: null, hasMore: true });
  });

  it('reports hasMore if sync truncates a short SQL page by aggregate bytes', async () => {
    await seedDeliveries(db, 12);
    await db.execute('UPDATE messages SET payload = ?', [JSON.stringify({ text: 'x'.repeat(30_000) })]);
    const first = await service.sync(principal, { limit: 32 });
    expect(first.inboundMessages.length).toBeGreaterThan(0);
    expect(first.inboundMessages.length).toBeLessThan(12);
    expect(first.hasMore).toBe(true);
    const second = await service.sync(principal, { limit: 32, sinceCursor: first.cursor });
    expect([...first.inboundMessages, ...second.inboundMessages].map(m => m.deliverySequence))
      .toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(second.hasMore).toBe(false);
  });

  it('legacy operator path is unchanged: totals and offsets still work', async () => {
    await seedDeliveries(db, 10);
    const legacy = await service.getInbox(principal, { limit: 3, offset: 2 });
    expect(legacy.deliveries.map((d) => d.deliverySequence)).toEqual([3, 4, 5]);
    expect(legacy.total).toBe(10);
    expect(legacy.hasMore).toBeUndefined();
    expect(legacy.nextSince).toBeUndefined();
  });
});
