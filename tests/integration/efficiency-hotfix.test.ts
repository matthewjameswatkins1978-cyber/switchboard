import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * SWB-EFFICIENCY-001 — hotfix index reconciliation.
 *
 * Lucy applied three additive indexes directly on live staging D1 (5 Dec UTC).
 * This suite proves the repository migration 0006 reproduces exactly those
 * indexes, that the dominant hot paths actually use them, and that query
 * results are identical before/after the indexes exist on a realistically
 * populated database (active + acknowledged + archived, duplicate ids across
 * senders).
 */

const HOTFIX_INDEXES = [
  { name: 'idx_messages_project_id', table: 'messages', sql: 'CREATE INDEX IF NOT EXISTS idx_messages_project_id ON messages(project_id, id)' },
  { name: 'idx_archived_messages_project_id', table: 'archived_messages', sql: 'CREATE INDEX IF NOT EXISTS idx_archived_messages_project_id ON archived_messages(project_id, id)' },
  { name: 'idx_messages_project_created_at', table: 'messages', sql: 'CREATE INDEX IF NOT EXISTS idx_messages_project_created_at ON messages(project_id, created_at DESC)' },
] as const;

function migrationSql(): string {
  const migrationPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'src',
    'db',
    'migrations',
    '0006_swbeff001_hotfix_indexes.sql'
  );
  return readFileSync(migrationPath, 'utf8');
}

describe('SWB-EFFICIENCY-001 hotfix index reconciliation', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  const projectId = 'proj-workshop';

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    await authService.createProject(projectId, 'Workshop');
    for (const ep of ['agent-a', 'agent-b']) {
      await authService.registerEndpoint(projectId, ep, ep, 'agent');
      await authService.issueToken(projectId, ep, `tok-${ep}`, ['read', 'write']);
    }
  });

  /** Seed a realistically populated board directly through the service API. */
  async function seedBoard(): Promise<{ principalA: any; principalB: any }> {
    const principalA = { projectId, endpointId: 'agent-a', scopes: ['read', 'write'] } as any;
    const principalB = { projectId, endpointId: 'agent-b', scopes: ['read', 'write'] } as any;

    // 60 historical threads; each thread has 10 messages.
    for (let t = 0; t < 60; t++) {
      const threadId = `th-${String(t).padStart(3, '0')}`;
      for (let m = 0; m < 10; m++) {
        const sender = m % 2 === 0 ? principalA : principalB;
        await service.sendMessage(sender, {
          id: `msg-${t}-${m}`,
          recipientType: 'endpoint',
          recipientId: m % 2 === 0 ? 'agent-b' : 'agent-a',
          kind: 'task.update.v1',
          subject: `thread ${threadId} update ${m}`,
          payload: { threadId, seq: m },
          priority: 'normal',
          threadId,
        } as any);
      }
    }

    // Acknowledge roughly half of each inbox so COUNT scans real mixed state.
    for (const principal of [principalA, principalB]) {
      const inbox = await service.getInbox(principal, { limit: 500 });
      const acks = inbox.deliveries
        .filter((_, i) => i % 2 === 0)
        .map((d) => ({ messageId: d.id, senderId: d.senderId }));
      await service.sync(principal, { acknowledgements: acks } as any);
    }

    // Archive a portion of history so archived_messages is populated too.
    await db.exec(`INSERT INTO archived_messages
      (id, sender_id, project_id, recipient_type, recipient_id, kind, subject, payload,
       payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs,
       created_at, archived_at)
      SELECT id, sender_id, project_id, recipient_type, recipient_id, kind, subject, payload,
             payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs,
             created_at, created_at + 1
      FROM messages WHERE internal_id % 4 = 0`);

    return { principalA, principalB };
  }

  async function indexNames(): Promise<Set<string>> {
    const rows = await db.query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`
    );
    return new Set(rows.map((r) => r.name));
  }

  it('migration 0006 creates exactly the three live hotfix indexes, idempotently', async () => {
    // initializeSchema (fresh board) must already carry them.
    const fresh = await indexNames();
    for (const idx of HOTFIX_INDEXES) {
      expect(fresh.has(idx.name)).toBe(true);
    }

    // Re-applying the migration file must be a no-op (idempotent).
    const sql = migrationSql();
    await db.exec(sql);
    const after = await indexNames();
    expect(after.size).toBe(fresh.size);

    // Index definitions match the live hotfix exactly.
    const detail = await db.query<{ name: string; tbl_name: string; sql: string }>(
      `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'`
    );
    for (const idx of HOTFIX_INDEXES) {
      const row = detail.find((d) => d.name === idx.name);
      expect(row, idx.name).toBeDefined();
      expect(row!.tbl_name).toBe(idx.table);
      expect(row!.sql?.replace(/\s+/g, ' ').replace(/if not exists /i, '').toLowerCase()).toBe(
        idx.sql.replace(/\s+/g, ' ').replace(/if not exists /i, '').toLowerCase()
      );
    }
  });

  it('hot paths use the hotfix indexes with identical results before/after', async () => {
    const { principalA, principalB } = await seedBoard();

    // Simulate the pre-hotfix board: drop exactly the three indexes.
    for (const idx of HOTFIX_INDEXES) {
      await db.exec(`DROP INDEX IF EXISTS ${idx.name}`);
    }
    expect([...(await indexNames())].filter((n) => HOTFIX_INDEXES.some((i) => i.name === n))).toEqual([]);

    // BEFORE captures: plans + full result sets.
    const threadId = 'th-007';
    const beforeThread = await service.getThread(principalA, threadId, 50);
    const threadPlanSql = `SELECT m.id FROM messages m
       WHERE m.project_id = ? AND (m.thread_id = ? OR m.id = ?)
       ORDER BY m.created_at ASC LIMIT 50`;
    const beforeThreadPlan = (await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${threadPlanSql}`, [projectId, threadId, threadId])).map((r) => r.detail);
    const beforeMessage = await service.getMessage(principalA, 'msg-7-1');
    const beforeBoard = await service.getBoard(principalA);
    const beforeInbox = await service.getInbox(principalA, { limit: 50 });

    // Apply the exact migration file.
    await db.exec(migrationSql());

    // AFTER: same queries.
    const afterThread = await service.getThread(principalA, threadId, 50);
    const afterThreadPlan = (await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${threadPlanSql}`, [projectId, threadId, threadId])).map((r) => r.detail);
    const afterMessage = await service.getMessage(principalA, 'msg-7-1');
    const afterBoard = await service.getBoard(principalA);
    const afterInbox = await service.getInbox(principalA, { limit: 50 });

    // Result semantics preserved exactly.
    expect(afterThread).toEqual(beforeThread);
    expect(afterMessage).toEqual(beforeMessage);
    const stripClock = (b: any) => {
      const { serverTime, ...rest } = b;
      void serverTime;
      return rest;
    };
    expect(stripClock(afterBoard)).toEqual(stripClock(beforeBoard));
    expect(afterInbox.total).toBe(beforeInbox.total);
    expect(afterInbox.deliveries).toEqual(beforeInbox.deliveries);

    // Duplicate ids across senders resolve to their own sender's message.
    await service.sendMessage(principalA, {
      id: 'shared-id',
      recipientType: 'endpoint',
      recipientId: 'agent-b',
      kind: 'task.update.v1',
      subject: 'from a',
      payload: {},
      priority: 'normal',
    } as any);
    await service.sendMessage(principalB, {
      id: 'shared-id',
      recipientType: 'endpoint',
      recipientId: 'agent-a',
      kind: 'task.update.v1',
      subject: 'from b',
      payload: {},
      priority: 'normal',
    } as any);
    const gotA = await service.getMessage(principalA, 'shared-id', 'agent-a');
    expect(gotA?.senderId).toBe('agent-a');
    const gotB = await service.getMessage(principalB, 'shared-id', 'agent-b');
    expect(gotB?.senderId).toBe('agent-b');
    // Unqualified lookup stays deterministic (lowest internal_id match).
    const unq = await service.getMessage(principalA, 'shared-id');
    expect(unq?.senderId).toBe('agent-a');

    // Plans: before = full scan of messages; after = index searches, and the
    // board recency path must use the hotfix index with no temporary sort.
    // BEFORE: one index scoped only by project (reads every row of the project),
    // no hotfix index involved.
    expect(beforeThreadPlan.join(' | ')).not.toMatch(/idx_messages_project_id|idx_messages_thread/);
    // AFTER: the planner reaches for a hotfix index; locally it prefers
    // idx_messages_project_created_at (satisfies ORDER BY, no temp sort). On
    // live D1 with real stats the exact-id leg uses idx_messages_project_id
    // (verified by Lucy: 1120 -> 0 rows for missing lookups).
    expect(afterThreadPlan.join(' | ')).toMatch(/idx_messages_project_id|idx_messages_thread|idx_messages_project_created_at/);
    expect(afterThreadPlan.join(' | ')).not.toMatch(/TEMP B-TREE/);

    // get_message by project+id must hit the exact lookup index (single row).
    const messagePlan = (
      await db.query<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT m.id FROM messages m WHERE m.project_id = ? AND m.id = ?`,
        [projectId, 'msg-7-1']
      )
    ).map((r) => r.detail);
    expect(messagePlan.join(' | ')).toMatch(/idx_messages_project_id/);

    const boardPlanSql = `SELECT m.id FROM messages m WHERE m.project_id = ? ORDER BY m.created_at DESC LIMIT 20`;
    const boardPlan = (await db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${boardPlanSql}`, [projectId])).map((r) => r.detail);
    expect(boardPlan.join(' | ')).toMatch(/idx_messages_project_created_at/);
    expect(boardPlan.join(' | ')).not.toMatch(/TEMP B-TREE/i);
  });

  it('deliveries counts and inbox pagination are stable across the reconciliation', async () => {
    const { principalA } = await seedBoard();

    const total = await service.getInbox(principalA, { limit: 1 });
    const pages: number[] = [];
    let offset = 0;
    for (;;) {
      const page = await service.getInbox(principalA, { limit: 5, offset });
      pages.push(page.deliveries.length);
      if (page.deliveries.length < 5) break;
      offset += 5;
    }
    expect(pages.reduce((a, b) => a + b, 0)).toBe(total.total);

    // Re-applying the migration changes nothing observable.
    await db.exec(migrationSql());
    const after = await service.getInbox(principalA, { limit: 500 });
    expect(after.total).toBe(total.total);
  });
});
