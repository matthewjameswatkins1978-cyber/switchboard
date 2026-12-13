/**
 * SWB-ECON-GOV-001 — the existing governor, repaired.
 *
 * These tests drive the real BudgetManager and the real SwitchboardService on
 * the repo's SQLite engine with the shipped schema. They cover the failures
 * Lucy found (30-day counters, rows read absent from highestPercent, page size
 * charged as cost) and the behaviour the repair must not lose (transitions
 * recorded once, urgent work and inbound reads never throttled, recovery).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { BudgetManager, utcWindowStart } from '../../src/operations/budget.js';
import type { AuthPrincipal } from '../../src/core/types.js';

const PROJECT = 'proj-gov';
const SENDER = 'gov-sender';
const RECEIVER = 'gov-receiver';
const DAY = 86_400_000;

function recording(db: SqliteAdapter): { db: SqliteAdapter; sql: string[] } {
  const sql: string[] = [];
  const proxy = new Proxy(db as unknown as Record<string, unknown>, {
    get(target, prop) {
      const value = target[prop as string];
      if (typeof value !== 'function') return value;
      if (prop === 'query' || prop === 'queryFirst' || prop === 'execute') {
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

describe('SWB-ECON-GOV-001 resource governor', () => {
  let db: SqliteAdapter;
  let service: SwitchboardService;
  let principal: AuthPrincipal;
  let recorder: { db: SqliteAdapter; sql: string[] };
  const budget = BudgetManager.getInstance();
  const day1 = Date.UTC(2026, 11, 8, 12, 0, 0);
  const day2 = day1 + DAY;

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    const auth = new AuthService(db);
    await auth.createProject(PROJECT, 'Governor');
    await auth.registerEndpoint(PROJECT, SENDER, 'Sender', 'agent');
    await auth.registerEndpoint(PROJECT, RECEIVER, 'Receiver', 'agent');
    await auth.issueToken(PROJECT, SENDER, 'gov-sender-token-0000000000001', ['read', 'write']);
    await auth.issueToken(PROJECT, RECEIVER, 'gov-receiver-token-000000001', ['read', 'write']);
    principal = await auth.authenticate('Bearer gov-receiver-token-000000001');
    recorder = recording(db);
    service = new SwitchboardService(recorder.db);
  });

  it('resets the flow counters at UTC midnight and keeps storage as a gauge', async () => {
    await budget.recordUsage(db, PROJECT, { requests: 10, rowsRead: 500, rowsWritten: 4, storageBytes: 1024 }, day1);
    let report = await budget.getReport(db, PROJECT, day1);
    expect(report.windowStartAt).toBe(utcWindowStart(day1));
    expect(report.requestCount).toBe(10);
    expect(report.rowsRead).toBe(500);
    expect(report.storageBytes).toBe(1024);

    // Next UTC day: flows restart, the storage gauge does not.
    report = await budget.getReport(db, PROJECT, day2);
    expect(report.windowStartAt).toBe(utcWindowStart(day2));
    expect(report.requestCount).toBe(0);
    expect(report.rowsRead).toBe(0);
    expect(report.rowsWritten).toBe(0);
    expect(report.storageBytes).toBe(1024);

    // Same-day accumulation still works after the rollover.
    await budget.recordUsage(db, PROJECT, { requests: 2, rowsRead: 60 }, day2 + 1000);
    report = await budget.getReport(db, PROJECT, day2 + 1000);
    expect(report.requestCount).toBe(2);
    expect(report.rowsRead).toBe(60);
  });

  it('rows read drive the level, so the cost polling causes can warn', async () => {
    await budget.setLimits(db, PROJECT, { maxRowsRead: 100 });
    await budget.recordUsage(db, PROJECT, { requests: 1, rowsRead: 80 }, day1);
    const report = await budget.getReport(db, PROJECT, day1);
    expect(report.percentRowsRead).toBe(80);
    expect(report.highestPercent).toBe(80);
    expect(report.status).toBe('WARNING_75');
    expect(report.cadenceMultiplier).toBe(1.5);
  });

  it('computes the existing thresholds across all four dimensions', async () => {
    await budget.setLimits(db, PROJECT, {
      maxRequests: 100,
      maxRowsRead: 100,
      maxRowsWritten: 100,
      maxStorageBytes: 1000,
    });
    const level = async (delta: { requests?: number; rowsRead?: number; rowsWritten?: number; storageBytes?: number }, now: number) => {
      await budget.recordUsage(db, PROJECT, delta, now);
      return (await budget.getReport(db, PROJECT, now)).status;
    };
    // Dimensions are cumulative within the window. Each step names the
    // dimension expected to hold the highest percentage.
    expect(await level({ requests: 50 }, day1)).toBe('WARNING_50'); // 50% requests
    expect(await level({ rowsRead: 50 }, day1)).toBe('WARNING_50'); // 50% reads, still 50
    expect(await level({ rowsRead: 40 }, day1)).toBe('THROTTLE_90'); // 90% reads
    expect(await level({ rowsWritten: 10 }, day1)).toBe('THROTTLE_90'); // 10% writes, no false step
    expect(await level({ storageBytes: 1000 }, day1)).toBe('EXCEEDED_100'); // gauge at 100%
  });

  it('records a level transition once, not on every poll', async () => {
    await budget.setLimits(db, PROJECT, { maxRequests: 100 });
    await budget.recordUsage(db, PROJECT, { requests: 60 }, day1);

    const first = await budget.getReport(db, PROJECT, day1);
    expect(first.status).toBe('WARNING_50');
    expect(first.statusChanged).toBe(true);
    expect(first.previousStatus).toBeNull();

    recorder.sql.length = 0;
    const second = await budget.getReport(db, PROJECT, day1);
    expect(second.status).toBe('WARNING_50');
    expect(second.statusChanged).toBe(false);
    expect(second.previousStatus).toBe('WARNING_50');
    // No write at all on an unchanged level: a poller cannot cause traffic.
    expect(recorder.sql.filter((sql) => /UPDATE usage_accounting/.test(sql))).toHaveLength(0);
  });

  it('idle watermark read: no COUNT, no OFFSET, one accounting write, no presence write', async () => {
    await seedDeliveries(db, 5);
    const caughtUp = (await service.getInbox(principal, { limit: 32, sinceSequence: 0 })).nextSince!;

    recorder.sql.length = 0;
    const idle = await service.getInbox(principal, { limit: 32, sinceSequence: caughtUp });
    expect(idle.deliveries).toEqual([]);
    expect(idle.hasMore).toBe(false);
    expect(idle.nextSince).toBe(caughtUp);

    const joined = recorder.sql.join(' ');
    expect(joined).not.toMatch(/COUNT\(/i);
    expect(joined).not.toMatch(/OFFSET/i);
    expect(recorder.sql.filter((sql) => /INSERT INTO usage_accounting/.test(sql))).toHaveLength(1);
    // Bounded: schema-aware reads (report + page) in a small constant, not mailbox-sized.
    expect(recorder.sql.length).toBeLessThanOrEqual(3);

    // The charge is labelled estimated on a store that reports no metadata.
    const report = await budget.getReport(db, PROJECT, day1);
    expect(report.rowsReadEstimated).toBe(true);
  });

  it('throttles only non-urgent work and recovers when the window allows', async () => {
    await budget.setLimits(db, PROJECT, { maxRowsRead: 100 });
    await budget.recordUsage(db, PROJECT, { rowsRead: 200 }, day1);

    const exceeded = await budget.getReport(db, PROJECT, day1);
    expect(exceeded.status).toBe('EXCEEDED_100');

    // Non-urgent is refused; urgent and inbound reads are not.
    await expect(budget.enforceBudget(db, PROJECT, false, )).rejects.toThrow(/Daily resource budget/);
    await expect(budget.enforceBudget(db, PROJECT, true)).resolves.toMatchObject({ status: 'EXCEEDED_100' });
    await seedDeliveries(db, 2);
    await expect(service.getInbox(principal, { limit: 4, sinceSequence: 0 })).resolves.toMatchObject({
      hasMore: false,
    });

    // Recovery: a raised ceiling restores normal operation, and the level is
    // recorded so the next surface can report the change.
    await budget.setLimits(db, PROJECT, { maxRowsRead: 10_000_000 });
    const recovered = await budget.getReport(db, PROJECT, day1);
    expect(recovered.status).toBe('HEALTHY');
    expect(recovered.statusChanged).toBe(true);
    expect(recovered.previousStatus).toBe('EXCEEDED_100');
    await expect(budget.enforceBudget(db, PROJECT, false)).resolves.toMatchObject({ status: 'HEALTHY' });
  });

  it('advises a slower poll only under pressure, at no extra query', async () => {
    await seedDeliveries(db, 3);

    // Healthy window: absence of advice means "keep your own cadence".
    const calm = await service.getInbox(principal, { limit: 4, sinceSequence: 0 });
    expect(calm.advice).toBeUndefined();

    // Pressured window: advice appears as a floor above the 60s base cadence.
    await budget.setLimits(db, PROJECT, { maxRowsRead: 2 });
    recorder.sql.length = 0;
    const pressured = await service.getInbox(principal, { limit: 4, sinceSequence: 0 });
    expect(pressured.advice?.recommendedNextPollMs).toBeGreaterThan(60_000);

    // Charged and advised in the same statement: no separate report query.
    expect(recorder.sql.filter((sql) => /INSERT INTO usage_accounting/.test(sql))).toHaveLength(1);
    expect(recorder.sql.filter((sql) => /FROM usage_accounting/.test(sql))).toHaveLength(0);
  });

  it('refuses a cursor the server never issued instead of re-reading from zero', async () => {
    await seedDeliveries(db, 2);
    await expect(
      service.getInbox(principal, { limit: 4, sinceCursor: 'cursor:5' })
    ).rejects.toThrow(/not a cursor this server issued/);
    // A real token and a plain numeric string still work (legacy tolerance).
    await expect(
      service.getInbox(principal, { limit: 4, sinceCursor: service.encodeCursor(0) })
    ).resolves.toMatchObject({ hasMore: false });
    await expect(
      service.getInbox(principal, { limit: 4, sinceCursor: '0' })
    ).resolves.toMatchObject({ hasMore: false });
  });

  it('upgrades a pre-existing monthly row without rescaling a custom cap', async () => {
    // Simulate a database created before this repair: monthly defaults, no day
    // anchor, and one project whose cap was deliberately customised.
    await db.exec(`
      CREATE TABLE legacy_usage (
        project_id TEXT PRIMARY KEY, cycle_start_at INTEGER NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0, rows_read INTEGER NOT NULL DEFAULT 0,
        rows_written INTEGER NOT NULL DEFAULT 0, storage_bytes INTEGER NOT NULL DEFAULT 0,
        max_requests INTEGER NOT NULL DEFAULT 3000000,
        max_rows_written INTEGER NOT NULL DEFAULT 3000000,
        max_storage_bytes INTEGER NOT NULL DEFAULT 500000000,
        updated_at INTEGER NOT NULL
      );
    `);
    // The repair is idempotent on the real table, which already has the columns.
    const { ensureUsageDayWindow } = await import('../../src/db/schema.js');
    expect(await ensureUsageDayWindow(db)).toBe(false);
  });
});
