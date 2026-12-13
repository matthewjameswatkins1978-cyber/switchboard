import { describe, expect, it } from 'vitest';
import { D1Adapter, type D1DatabaseLike } from '../../src/db/d1-adapter.js';

// A metadata-capable test double: local workerd does not consistently expose
// production rows_read/rows_written, so verify propagation separately.
function fixture() {
  let calls = 0;
  const binding = {
    prepare() {
      return {
        bind() { return this; },
        async all() { calls++; return { success: true, results: [{ id: 1 }], meta: { rows_read: 7, rows_written: 0 } }; },
        async first() { calls++; return { id: 1 }; },
        async run() { calls++; return { success: true, meta: { rows_read: 2, rows_written: 3, changes: 1 } }; },
      };
    },
    async batch(statements: unknown[]) { calls++; return statements.map(() => ({ success: true, meta: { rows_read: 4, rows_written: 2 } })); },
    async exec() { calls++; return { count: 1, duration: 0 }; },
  } as unknown as D1DatabaseLike;
  return { db: new D1Adapter(binding), calls: () => calls };
}

describe('D1 governor statement metrics', () => {
  it('captures transactional reads and committed batch metadata without extra calls', async () => {
    const { db, calls } = fixture();
    await db.query('SELECT 1');
    await db.transaction(async tx => {
      await tx.query('SELECT 2');
      await tx.execute('UPDATE example SET id = 1');
      await tx.execute('UPDATE example SET id = 2');
    });
    expect(calls()).toBe(3);
    expect(db.takeQueryMetrics()).toEqual({ rowsRead: 22, rowsWritten: 4, rowsReadEstimated: false });
    expect(db.takeQueryMetrics()).toEqual({});
  });
  it('labels metadata-free first() reads mixed with actual costs', async () => {
    const { db, calls } = fixture();
    await db.queryFirst('SELECT 1');
    await db.transaction(async tx => {
      await tx.queryFirst('SELECT 2');
      await tx.query('SELECT 3');
    });
    expect(calls()).toBe(3);
    expect(db.takeQueryMetrics()).toEqual({ rowsRead: 9, rowsWritten: 0, rowsReadEstimated: true });
  });
  it('does not charge an uncommitted batch', async () => {
    const { db, calls } = fixture();
    await expect(db.transaction(async tx => {
      await tx.execute('UPDATE example SET id = 1');
      throw new Error('cancelled');
    })).rejects.toThrow('cancelled');
    expect(calls()).toBe(0);
    expect(db.takeQueryMetrics()).toEqual({});
  });
});
