import { describe, it, expect } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';
import { createSimulatedD1 } from '../support/simulated-d1.js';
import { initializeSchema } from '../../src/db/schema.js';
import type { DatabaseSession } from '../../src/db/database.js';

/**
 * SWB-D1-TX-001 — transaction-local read visibility is a documented, pinned
 * asymmetry, not a silent trap.
 *
 * `SqliteAdapter.transaction()` issues `BEGIN IMMEDIATE`, so a row written
 * inside the callback is visible to a read issued through the same session.
 * `D1Adapter.transaction()` stages writes and flushes them as a single batch at
 * commit, so a read issued through the transaction session sees COMMITTED state
 * only — plus the narrow `queryFirst` overlays that the delivery-sequence,
 * message-hash and presence paths explicitly depend on.
 *
 * Consequence for callers: "mutate, then read the durable row back to build an
 * honest receipt" inside `transaction()` reports the OLD value on the D1
 * profile and the NEW value on SQLite. Read back after commit if the receipt
 * must state committed truth (see `AuthService.electEnrolment`).
 *
 * The divergence below is asserted on purpose. If someone later makes staged
 * state broadly readable, adds a general overlay, or refuses staged reads with
 * a typed error, this test must fail so the change is a recorded decision
 * rather than a silent difference between storage profiles.
 *
 * This is the minimum remedy named by SWB-D1-TX-001: "document the asymmetry in
 * DatabaseSession.transaction and pin it with a cross-profile parity test that
 * reads back a row written in the same transaction."
 */

const PROBE_TABLE = `CREATE TABLE IF NOT EXISTS tx_visibility_probe (
  id TEXT PRIMARY KEY,
  note TEXT NOT NULL
)`;

async function readVisibility(db: DatabaseSession): Promise<{ inside: string | null; after: string | null }> {
  await db.exec(PROBE_TABLE);
  let inside: string | null = null;
  await db.transaction(async (tx) => {
    await tx.execute('INSERT INTO tx_visibility_probe (id, note) VALUES (?, ?)', ['probe-1', 'written-in-transaction']);
    // Same session, inside the callback: the natural "write then read back"
    // receipt pattern.
    const row = await tx.queryFirst<{ note: string }>('SELECT note FROM tx_visibility_probe WHERE id = ?', ['probe-1']);
    inside = row?.note ?? null;
  });
  const afterRow = await db.queryFirst<{ note: string }>('SELECT note FROM tx_visibility_probe WHERE id = ?', ['probe-1']);
  return { inside, after: afterRow?.note ?? null };
}

describe('SWB-D1-TX-001: transaction-local readback across storage profiles', () => {
  it('SQLite profile: an in-transaction read sees its own uncommitted write', async () => {
    const db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    const { inside, after } = await readVisibility(db);
    await db.close?.();
    expect(inside).toBe('written-in-transaction');
    expect(after, 'the write must also be durable after commit').toBe('written-in-transaction');
  });

  it('D1 profile: an in-transaction read still sees pre-commit state (documented asymmetry)', async () => {
    const db = new D1Adapter(createSimulatedD1());
    await initializeSchema(db);
    const { inside, after } = await readVisibility(db);
    await db.close?.();
    expect(
      inside,
      'D1 stages writes for one batch, so a transaction-local read must show committed state only; ' +
        'if this changes, update the DatabaseSession.transaction contract and the receipt callers that rely on it'
    ).toBeNull();
    expect(after, 'the staged write must be durable once the transaction commits').toBe('written-in-transaction');
  });

  it('rollback discards the staged write on both profiles', async () => {
    const sqlite = new SqliteAdapter(':memory:');
    const d1 = new D1Adapter(createSimulatedD1());
    for (const db of [sqlite, d1]) {
      await initializeSchema(db);
      await db.exec(PROBE_TABLE);
      await expect(
        db.transaction(async (tx) => {
          await tx.execute('INSERT INTO tx_visibility_probe (id, note) VALUES (?, ?)', ['probe-2', 'rolled-back']);
          throw new Error('deliberate rollback');
        })
      ).rejects.toThrow('deliberate rollback');
      const row = await db.queryFirst<{ id: string }>('SELECT id FROM tx_visibility_probe WHERE id = ?', ['probe-2']);
      expect(row, 'a rolled-back transaction must leave no durable row').toBeNull();
    }
    await sqlite.close?.();
    await d1.close?.();
  });
});
