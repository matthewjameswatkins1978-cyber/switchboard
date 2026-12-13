/**
 * SWB-RECOVERY-FINAL-001 — resource-economy qualification.
 *
 * Proves, on the consolidated candidate, that the original failure mode
 * (unbounded cost per routine poll) cannot recur, and that cleanup is bounded
 * and preserves live work.
 *
 * Measurement honesty: the local SQLite engine does not expose engine-level
 * rows-read metadata (local D1 in this wrangler reports only meta.duration, and
 * the repo harness reports meta: {}). Every rows-read figure below is a BOUND
 * derived from the query plan and the statement shape — an indexed seek that
 * touches at most LIMIT+1 delivery rows per page query plus a fixed number of
 * accounting statements — and is labelled as such. It is not an engine
 * measurement and is never presented as one.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { BudgetManager } from '../../src/operations/budget.js';
import { runHousekeeping } from '../../src/operations/housekeeping.js';
import type { AuthPrincipal } from '../../src/core/types.js';

const DAY = 86_400_000;
const SIZES = [0, 100, 1_000, 10_000] as const;
const CLIENT_COUNTS = [1, 2, 5, 10] as const;
const PAGE = 25;

interface Harness {
  db: SqliteAdapter;
  sql: string[];
  service: SwitchboardService;
  principals: AuthPrincipal[];
  sender: AuthPrincipal;
}

/** Proxy that records every statement while behaving exactly like the db. */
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

async function buildHarness(mailboxSize: number, clientCount: number): Promise<Harness> {
  const raw = new SqliteAdapter(':memory:');
  await initializeSchema(raw);
  const { db, sql } = recording(raw);
  const auth = new AuthService(db);
  const project = 'proj-qual';
  await auth.createProject(project, 'Qualification');
  await auth.registerEndpoint(project, 'qual-sender', 'Sender', 'agent');
  const principals: AuthPrincipal[] = [];
  for (let i = 0; i < clientCount; i++) {
    const rid = `qual-rcv-${i}`;
    await auth.registerEndpoint(project, rid, `Receiver ${i}`, 'agent');
    await auth.issueToken(project, rid, `qual-rcv-token-${i}-${'x'.repeat(20)}`, ['read', 'write']);
    principals.push(await auth.authenticate(`Bearer qual-rcv-token-${i}-${'x'.repeat(20)}`));
  }
  await auth.issueToken(project, 'qual-sender', 'qual-sender-token-' + 'x'.repeat(20), ['read', 'write']);
  const sender = await auth.authenticate('Bearer qual-sender-token-' + 'x'.repeat(20));

  if (mailboxSize > 0) {
    for (let i = 0; i < clientCount; i++) {
      await db.exec(`
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${mailboxSize})
        INSERT INTO messages (project_id, sender_id, id, recipient_type, recipient_id, kind, subject, payload,
          payload_hash, envelope_hash, priority, created_at)
        SELECT '${project}', 'qual-sender', 'msg-${i}-' || n, 'endpoint', 'qual-rcv-${i}', 'chat/text.v1',
          's' || n, '{"text":"x"}', 'ph' || n, 'eh' || n, 'normal', ${Date.now()}
        FROM seq;
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${mailboxSize})
        INSERT INTO message_deliveries (project_id, message_id, sender_id, recipient_id, sequence, status, delivered_at)
        SELECT '${project}', 'msg-${i}-' || n, 'qual-sender', 'qual-rcv-${i}', n, 'STORED', ${Date.now()}
        FROM seq;
      `);
    }
  }
  return { db, sql, service: new SwitchboardService(db), principals, sender };
}

/** Drain one client's mailbox to caught-up; returns pages pulled. */
async function drain(h: Harness, principal: AuthPrincipal): Promise<number> {
  let since = 0;
  let pages = 0;
  for (;;) {
    const res = await h.service.getInbox(principal, { limit: PAGE, sinceSequence: since });
    pages++;
    if (!res.hasMore) break;
    since = res.nextSince ?? since;
    expect(pages).toBeLessThan(10_000); // drain loop safety
  }
  return pages;
}

/** One caught-up (idle) poll; returns the statements it issued. */
async function idlePoll(h: Harness, principal: AuthPrincipal): Promise<string[]> {
  const mark = h.sql.length;
  await h.service.getInbox(principal, { limit: PAGE, sinceSequence: Number.MAX_SAFE_INTEGER - 1 });
  return h.sql.slice(mark);
}

const isAccountingWrite = (s: string) => /INSERT INTO usage_accounting|UPDATE usage_accounting/.test(s);

describe('SWB-RECOVERY-FINAL-001 resource-economy qualification', () => {
  it('idle poll cost is constant in mailbox size and client count (0/100/1k/10k × 1/2/5/10)', async () => {
    const observed: { size: number; clients: number; stmts: number; acctWrites: number }[] = [];
    const baseline = { stmts: -1, acctWrites: -1 };

    for (const size of SIZES) {
      for (const clients of CLIENT_COUNTS) {
        const h = await buildHarness(size, clients);
        for (const p of h.principals) await drain(h, p);
        for (const p of h.principals) {
          const stmts = await idlePoll(h, p);
          const acct = stmts.filter(isAccountingWrite).length;
          if (baseline.stmts === -1) {
            baseline.stmts = stmts.length;
            baseline.acctWrites = acct;
          }
          // Every caught-up poller, at every scale, costs the same.
          expect({ size, clients, stmts: stmts.length, acctWrites: acct }).toEqual({
            size,
            clients,
            stmts: baseline.stmts,
            acctWrites: baseline.acctWrites,
          });
          expect(acct).toBe(1); // exactly one accounting write per idle poll
          for (const s of stmts) {
            expect(s.toUpperCase()).not.toContain('COUNT(');
            expect(s.toUpperCase()).not.toMatch(/OFFSET\s*\?/);
          }
          observed.push({ size, clients, stmts: stmts.length, acctWrites: acct });
        }
        // Rows-read BOUND per idle poll (plan-derived, labelled): the page query
        // touches at most LIMIT+1 indexed delivery rows (here 0 when caught up),
        // the accounting upsert writes 1 row and reads back 1 window row, plus
        // the fixed storage-gauge read. Bounded by constants, not mailbox size.
        expect(baseline.stmts).toBeLessThanOrEqual(4);
        expect(baseline.acctWrites).toBe(1);
      }
    }
    // Emit the measured matrix for the release report (machine-readable lines).
    for (const o of observed) {
      console.log(`MEASURE idle size=${o.size} clients=${o.clients} stmts=${o.stmts} acctWrites=${o.acctWrites}`);
    }
    console.log(`MEASURE rowsReadBoundPerIdlePoll="<= ${PAGE + 1} delivery rows if mail is waiting; ~0 data rows caught up; +1 accounting upsert row + fixed window read-back (plan-derived bound, not an engine measurement)"`);
  }, 240_000);

  it('the page query is an indexed seek at every mailbox size — no scan, no sort', async () => {
    for (const size of SIZES) {
      const h = await buildHarness(size, 1);
      await drain(h, h.principals[0]);
      const stmts = await idlePoll(h, h.principals[0]);
      const pageQuery = stmts.find((s) => /FROM message_deliveries d/.test(s));
      expect(pageQuery).toBeDefined();
      const plan = await h.db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${pageQuery}`, [
        'proj-qual',
        'qual-rcv-0',
        Number.MAX_SAFE_INTEGER - 1,
        PAGE + 1,
      ]);
      const detail = plan.map((r) => r.detail).join(' | ');
      expect(detail).not.toMatch(/SCAN/i);
      expect(detail).not.toMatch(/TEMP B-TREE/i);
      expect(detail).toMatch(/USING.*INDEX/i);
      console.log(`MEASURE plan size=${size} detail="${detail}"`);
    }
  }, 120_000);

  it('prolonged idle across UTC days charges a fresh window each day and never grows', async () => {
    const h = await buildHarness(100, 2);
    const p = h.principals[0];
    const budget = BudgetManager.getInstance();
    const day1 = Date.UTC(2026, 11, 9, 10, 0, 0);

    // Day 1: drain, then idle. A one-off storage charge proves the gauge survives rollover.
    await BudgetManager.getInstance().recordUsage(h.db, 'proj-qual', { storageBytes: 4096 }, day1);
    await drain(h, p);
    const day1Stmts = (await idlePoll(h, p)).length;
    let report = await budget.getReport(h.db, 'proj-qual', day1);
    const day1Reads = report.rowsRead;

    // Day 2 and day 3: same idle shape, fresh window, no accumulation.
    for (const day of [day1 + DAY, day1 + 2 * DAY]) {
      await budget.recordUsage(h.db, 'proj-qual', {}, day - 1); // force the window row into the new day
      const stmts = await idlePoll(h, p);
      expect(stmts.length).toBe(day1Stmts); // cost does not drift with idle days
      report = await budget.getReport(h.db, 'proj-qual', day);
      expect(report.windowStartAt).toBe(day - (day % DAY) || day);
      expect(report.rowsRead).toBeLessThanOrEqual(day1Reads + PAGE + 2); // a day of idle polling stays at the floor
      expect(report.status).toBe('HEALTHY');
    }
    // The storage gauge never reset across the day boundaries.
    expect(report.storageBytes).toBe(4096);
  }, 120_000);

  it('concurrent accounting cannot lose updates (50 parallel charges, one row)', async () => {
    const h = await buildHarness(0, 1);
    const budget = BudgetManager.getInstance();
    const now = Date.now();
    await Promise.all(
      Array.from({ length: 50 }, () => budget.recordUsage(h.db, 'proj-qual', { rowsRead: 10 }, now))
    );
    const report = await budget.getReport(h.db, 'proj-qual', now);
    expect(report.rowsRead).toBe(500);
    const rows = await h.db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM usage_accounting WHERE project_id = 'proj-qual'`
    );
    expect(rows[0].n).toBe(1);
  });

  it('exhaustion throttles non-urgent sends only, and recovery is immediate when the ceiling rises', async () => {
    const h = await buildHarness(5, 1);
    const p = h.principals[0];
    const budget = BudgetManager.getInstance();
    await budget.setLimits(h.db, 'proj-qual', { maxRowsRead: 10 });
    const now = Date.now();
    await budget.recordUsage(h.db, 'proj-qual', { rowsRead: 100 }, now); // 1000% of read ceiling

    // Reads are never throttled, even fully exhausted.
    const inbox = await h.service.getInbox(p, { limit: PAGE, sinceSequence: 0 });
    expect(inbox.deliveries.length).toBe(5);

    // Non-urgent send is refused.
    const send = h.service.sendMessage(h.sender, {
      id: 'msg-throttled',
      recipientType: 'endpoint',
      recipientId: p.endpointId,
      kind: 'chat/text.v1',
      subject: 'nope',
      payload: { text: 'x' },
    });
    await expect(send).rejects.toThrow(/exceeded|Throttling|THROTTLED/i);

    // Urgent send goes through.
    const urgent = await h.service.sendMessage(h.sender, {
      id: 'msg-urgent',
      recipientType: 'endpoint',
      recipientId: p.endpointId,
      kind: 'chat/text.v1',
      subject: 'urgent',
      payload: { text: 'x' },
      priority: 'urgent',
    });
    expect(urgent.recipientCount).toBe(1);

    // Recovery: raise the ceiling; the next report is HEALTHY and sends work again.
    await budget.setLimits(h.db, 'proj-qual', { maxRowsRead: 2_000_000 });
    const report = await budget.getReport(h.db, 'proj-qual', now);
    expect(report.status).toBe('HEALTHY');
    const ok = await h.service.sendMessage(h.sender, {
      id: 'msg-after-recovery',
      recipientType: 'endpoint',
      recipientId: p.endpointId,
      kind: 'chat/text.v1',
      subject: 'again',
      payload: { text: 'x' },
    });
    expect(ok.recipientCount).toBe(1);
  }, 120_000);

  it('cleanup is bounded per run, drains obsolete records fully, and never touches live work', async () => {
    const h = await buildHarness(0, 1);
    const now = Date.now();
    const old = 30 * DAY;
    // 1,200 obsolete STORED (past every window), 40 fresh STORED (live work),
    // 60 old ACKNOWLEDGED (retention candidates). Old messages pair 1:1 with
    // deliveries; fresh messages must survive.
    await h.db.exec(`
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1200)
      INSERT INTO messages (project_id, sender_id, id, recipient_type, recipient_id, kind, subject, payload,
        payload_hash, envelope_hash, priority, created_at)
      SELECT 'proj-qual', 'qual-sender', 'old-' || n, 'endpoint', 'qual-rcv-0', 'chat/text.v1',
        'old' || n, '{"text":"x"}', 'oph' || n, 'oeh' || n, 'normal', ${now - old}
      FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1200)
      INSERT INTO message_deliveries (project_id, message_id, sender_id, recipient_id, sequence, status, delivered_at)
      SELECT 'proj-qual', 'old-' || n, 'qual-sender', 'qual-rcv-0', n, 'STORED', ${now - old}
      FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 60)
      INSERT INTO messages (project_id, sender_id, id, recipient_type, recipient_id, kind, subject, payload,
        payload_hash, envelope_hash, priority, created_at)
      SELECT 'proj-qual', 'qual-sender', 'ack-' || n, 'endpoint', 'qual-rcv-0', 'chat/text.v1',
        'ack' || n, '{"text":"x"}', 'aph' || n, 'aeh' || n, 'normal', ${now - old}
      FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 60)
      INSERT INTO message_deliveries (project_id, message_id, sender_id, recipient_id, sequence, status, delivered_at, acknowledged_at)
      SELECT 'proj-qual', 'ack-' || n, 'qual-sender', 'qual-rcv-0', 100000 + n, 'ACKNOWLEDGED', ${now - old}, ${now - old}
      FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40)
      INSERT INTO messages (project_id, sender_id, id, recipient_type, recipient_id, kind, subject, payload,
        payload_hash, envelope_hash, priority, created_at)
      SELECT 'proj-qual', 'qual-sender', 'live-' || n, 'endpoint', 'qual-rcv-0', 'chat/text.v1',
        'live' || n, '{"text":"x"}', 'lph' || n, 'leh' || n, 'normal', ${now}
      FROM seq;
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40)
      INSERT INTO message_deliveries (project_id, message_id, sender_id, recipient_id, sequence, status, delivered_at)
      SELECT 'proj-qual', 'live-' || n, 'qual-sender', 'qual-rcv-0', 200000 + n, 'STORED', ${now}
      FROM seq;
    `);

    // The worker's cron profile: aggressive retention, hard live cutoff, bounded run.
    let runs = 0;
    let deadLettered = 0;
    let archivedDeliveries = 0;
    let archivedMessages = 0;
    for (;;) {
      const report = await runHousekeeping(h.db, {
        projectId: 'proj-qual',
        retentionDays: 1,
        liveDeliveryAgeDays: 7,
        maxItemsPerRun: 500,
      });
      runs++;
      // Bounded: no category ever exceeds the per-run cap.
      expect(report.deadLetteredDeliveries).toBeLessThanOrEqual(500);
      expect(report.archivedDeliveries).toBeLessThanOrEqual(500);
      expect(report.archivedMessages).toBeLessThanOrEqual(500);
      deadLettered += report.deadLetteredDeliveries;
      archivedDeliveries += report.archivedDeliveries;
      archivedMessages += report.archivedMessages;
      if (
        report.deadLetteredDeliveries === 0 &&
        report.archivedDeliveries === 0 &&
        report.archivedMessages === 0
      ) {
        break;
      }
      expect(runs).toBeLessThan(20); // drain terminates
    }

    console.log(`MEASURE cleanup runs=${runs} deadLettered=${deadLettered} archivedDeliveries=${archivedDeliveries} archivedMessages=${archivedMessages} maxPerRun=500`);

    // Every obsolete record left the operational tables; live work is intact.
    const remain = await h.db.query<{ n: number; kind: string }>(`
      SELECT
        (SELECT COUNT(*) FROM message_deliveries WHERE message_id LIKE 'old-%' OR message_id LIKE 'ack-%') AS obsolete_deliveries,
        (SELECT COUNT(*) FROM messages WHERE id LIKE 'old-%' OR id LIKE 'ack-%') AS obsolete_messages,
        (SELECT COUNT(*) FROM message_deliveries WHERE message_id LIKE 'live-%' AND status = 'STORED') AS live_deliveries,
        (SELECT COUNT(*) FROM messages WHERE id LIKE 'live-%') AS live_messages,
        (SELECT COUNT(*) FROM archived_deliveries) AS archived_rows
    `);
    expect(remain[0].obsolete_deliveries).toBe(0);
    expect(remain[0].obsolete_messages).toBe(0);
    expect(remain[0].live_deliveries).toBe(40);
    expect(remain[0].live_messages).toBe(40);
    expect(remain[0].archived_rows).toBe(deadLettered + 60);

    // A run with nothing to do is genuinely free of effects.
    const before = await h.db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM archived_deliveries`);
    const quiet = await runHousekeeping(h.db, { projectId: 'proj-qual', maxItemsPerRun: 500 });
    const after = await h.db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM archived_deliveries`);
    expect(quiet.deadLetteredDeliveries + quiet.archivedDeliveries + quiet.archivedMessages).toBe(0);
    expect(after[0].n).toBe(before[0].n);
  }, 240_000);
});
