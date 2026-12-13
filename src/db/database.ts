export interface ExecResult {
  changes: number;
  lastInsertRowid?: number | bigint;
  rowsWritten?: number;
}

export interface DatabaseSession {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryFirst<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<ExecResult>;
  /**
   * Run `fn` against one session, committing its writes when it resolves and
   * discarding them when it throws.
   *
   * READ VISIBILITY IS PROFILE-DEPENDENT (SWB-D1-TX-001). `SqliteAdapter` opens
   * a real `BEGIN IMMEDIATE`, so a row written inside `fn` is visible to a read
   * issued through the same session. `D1Adapter` stages writes and flushes them
   * as one batch on commit, so a transaction-local read observes COMMITTED state
   * only, apart from the narrow `queryFirst` overlays listed in d1-adapter.ts.
   *
   * A caller that must report committed truth -- the "mutate, then read the
   * durable row back to build an honest receipt" pattern -- reads back AFTER
   * `transaction()` resolves. `tests/integration/transaction-visibility.test.ts`
   * pins both profiles so this cannot drift silently.
   */
  transaction<T>(fn: (tx: DatabaseSession) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close?(): Promise<void> | void;
  /**
   * Cost the store itself reported for statements this session already ran.
   * D1 exposes rows_read/rows_written; in-memory SQLite does not, so a caller
   * must label its own estimate instead of assuming zero cost. Taking the value
   * (rather than reading it) keeps a delta chargeable exactly once.
   */
  takeQueryMetrics?(): QueryMetrics;
}

export interface QueryMetrics {
  /** True when the read total includes estimates for statements without metadata. */
  rowsReadEstimated?: boolean;
  rowsRead?: number;
  rowsWritten?: number;
}
