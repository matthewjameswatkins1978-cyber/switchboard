export interface ExecResult {
  changes: number;
  lastInsertRowid?: number | bigint;
  rowsWritten?: number;
}

export interface DatabaseSession {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryFirst<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<ExecResult>;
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
