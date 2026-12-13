import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter';

/**
 * SWB-LIFECYCLE-001 / F10: the suspended state is delivered as a table rebuild.
 * The Worker never runs migrations itself, so an operator applies this file by
 * hand against D1. That makes operator re-runs and interrupted runs normal, so
 * "apply twice" is a behaviour worth pinning rather than assuming.
 */
const MIGRATION_0001 = readFileSync('src/db/migrations/0001_initial_schema.sql', 'utf8');
const MIGRATION_0005 = readFileSync('src/db/migrations/0005_suspended_state.sql', 'utf8');

async function seeded(): Promise<SqliteAdapter> {
  const db = new SqliteAdapter(':memory:');
  await db.exec(MIGRATION_0001);
  await db.execute(`INSERT INTO projects (id, name, created_at) VALUES ('p', 'P', 1)`);
  await db.execute(`INSERT INTO endpoints (id, project_id, name, role, created_at) VALUES ('a', 'p', 'A', 'agent', 1)`);
  await db.execute(
    `INSERT INTO endpoint_status (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
     VALUES ('a', 'p', 'available', 'seed', 3, 1, 1, 'a')`
  );
  return db;
}

async function stateRow(db: SqliteAdapter) {
  return await db.queryFirst<any>(
    `SELECT endpoint_id, state, description, revision, updated_by FROM endpoint_status`
  );
}

async function setState(db: SqliteAdapter, state: string) {
  await db.execute(`UPDATE endpoint_status SET state = ?, revision = revision + 1 WHERE endpoint_id = 'a'`, [state]);
}

async function stagingTableNames(db: SqliteAdapter) {
  const rows = await db.query<any>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'endpoint_status_new'`
  );
  return rows.map((r) => r.name);
}

describe('suspended-state migration (0005)', () => {
  it('widens endpoint_status and preserves existing rows', async () => {
    const db = await seeded();
    await expect(setState(db, 'suspended')).rejects.toThrow(/CHECK/i);

    await db.exec(MIGRATION_0005);

    expect(await stateRow(db)).toEqual({
      endpoint_id: 'a',
      state: 'available',
      description: 'seed',
      revision: 3,
      updated_by: 'a',
    });
    await expect(setState(db, 'suspended')).resolves.toBeUndefined();
    expect((await stateRow(db))!.state).toBe('suspended');
  });

  it('is re-runnable: a second operator run keeps the data and the widening', async () => {
    const db = await seeded();
    await db.exec(MIGRATION_0005);
    await setState(db, 'suspended');

    await expect(db.exec(MIGRATION_0005)).resolves.toBeUndefined();

    expect((await stateRow(db))!.state).toBe('suspended');
    await setState(db, 'available');
    expect((await stateRow(db))!.state).toBe('available');
    expect(await stagingTableNames(db)).toEqual([]);
  });

  it('recovers from an interrupted run that left a staging table behind', async () => {
    const db = await seeded();
    await db.execute(`CREATE TABLE endpoint_status_new (endpoint_id TEXT PRIMARY KEY)`);

    await expect(db.exec(MIGRATION_0005)).resolves.toBeUndefined();

    expect(await stagingTableNames(db)).toEqual([]);
    await setState(db, 'suspended');
    expect((await stateRow(db))!.state).toBe('suspended');
  });
});
