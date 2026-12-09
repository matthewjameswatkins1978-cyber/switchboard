import type { DatabaseSession } from '../db/database.js';
import { ensureUsageDayWindow } from '../db/schema.js';
import { SwitchboardError } from '../core/errors.js';

/**
 * SWB-ECON-GOV-001 — repair of the existing resource governor.
 *
 * What was wrong (Lucy's review of 3ef68d5):
 *  - counters ran on a 30-day cycle while the free tier that actually bills us
 *    (Workers requests, D1 rows read/written) resets every UTC day, so a daily
 *    overrun stayed invisible until the month was mostly gone;
 *  - rows read were never part of `highestPercent`, i.e. the single cost that
 *    routine polling drives was the one cost that could not trigger a warning;
 *  - the same daily-window mistake turned a one-day 100k write allowance into
 *    a 3M monthly allowance.
 *
 * This keeps the existing manager, levels and response surfaces. Counters are
 * now per UTC day, rows read have their own soft ceiling and are included in
 * the highest percentage, transitions are recorded once (so a client that polls
 * cannot be warned on every poll), and storage stays a gauge rather than a
 * per-day flow.
 */

export type BudgetStatusLevel =
  | 'HEALTHY'
  | 'WARNING_50'
  | 'WARNING_75'
  | 'THROTTLE_90'
  | 'EXCEEDED_100';

export interface ProjectBudgetLimits {
  /** Requests per accounting window (one UTC day). */
  maxRequests: number;
  /** Rows read per UTC day. The cost routine polling actually drives. */
  maxRowsRead: number;
  /** Rows written per UTC day. */
  maxRowsWritten: number;
  /** Storage is a gauge, not a per-window flow: compared against total bytes. */
  maxStorageBytes: number;
}

export interface BudgetReport {
  projectId: string;
  /** UTC day the counters currently describe. */
  windowStartAt: number;
  /** Legacy field, kept for compatibility: start of the accounting row. */
  cycleStartAt: number;
  requestCount: number;
  rowsRead: number;
  rowsWritten: number;
  storageBytes: number;
  limits: ProjectBudgetLimits;
  percentRequests: number;
  percentRowsRead: number;
  percentRowsWritten: number;
  percentStorage: number;
  highestPercent: number;
  status: BudgetStatusLevel;
  /** Status recorded before this read, so callers can warn on a transition only. */
  previousStatus: BudgetStatusLevel | null;
  statusChanged: boolean;
  /** Cadence stretch the client should apply. Existing field, unchanged meaning. */
  cadenceMultiplier: number;
  /** True when this window's rowsRead includes estimated (unreported) amounts. */
  rowsReadEstimated: boolean;
}

/**
 * Cloudflare Workers Free is 100k requests/day; D1 Free is 100k rows written
 * and 5M rows read/day. The 2M read ceiling is a soft Switchboard budget that
 * leaves account-wide headroom for a second project rather than spending the
 * whole free allowance on one board. These are project counters: they are NOT
 * account-wide billing, and the report says so.
 */
export const DEFAULT_BUDGET_LIMITS: ProjectBudgetLimits = {
  maxRequests: 100_000,
  maxRowsRead: 2_000_000,
  maxRowsWritten: 100_000,
  maxStorageBytes: 500_000_000,
};

export const WINDOW_DURATION_MS = 86_400_000; // one UTC day
/** Client default poll interval; advice only ever stretches from here. */
export const BASE_POLL_INTERVAL_MS = 60_000;
/** Retained name for compatibility with earlier callers/tests. */
export const CYCLE_DURATION_MS = WINDOW_DURATION_MS;

export function utcWindowStart(at: number): number {
  return Math.floor(at / WINDOW_DURATION_MS) * WINDOW_DURATION_MS;
}

function percentOf(value: number, limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  return Math.round((value / limit) * 100);
}

function levelFor(highestPercent: number): { status: BudgetStatusLevel; cadenceMultiplier: number } {
  if (highestPercent >= 100) return { status: 'EXCEEDED_100', cadenceMultiplier: 3.0 };
  if (highestPercent >= 90) return { status: 'THROTTLE_90', cadenceMultiplier: 2.0 };
  if (highestPercent >= 75) return { status: 'WARNING_75', cadenceMultiplier: 1.5 };
  if (highestPercent >= 50) return { status: 'WARNING_50', cadenceMultiplier: 1.2 };
  return { status: 'HEALTHY', cadenceMultiplier: 1.0 };
}

export class BudgetManager {
  private static instance: BudgetManager;

  static getInstance(): BudgetManager {
    if (!BudgetManager.instance) {
      BudgetManager.instance = new BudgetManager();
    }
    return BudgetManager.instance;
  }

  /**
   * Current window report. One row read; the rollover update only fires when
   * the UTC day actually changed, and the transition update only when the level
   * actually moved, so a caught-up poller does not write here.
   */
  async getReport(db: DatabaseSession, projectId: string, now: number = Date.now()): Promise<BudgetReport> {
    type UsageRow = {
      cycle_start_at: number;
      day_start_at: number | null;
      request_count: number;
      rows_read: number;
      rows_written: number;
      storage_bytes: number;
      max_requests: number;
      max_rows_read: number | null;
      max_rows_written: number;
      max_storage_bytes: number;
      last_status: string | null;
      rows_read_estimated: number | null;
    };
    const load = (): Promise<UsageRow | null> =>
      db.queryFirst<UsageRow>(
        `SELECT cycle_start_at, day_start_at, request_count, rows_read, rows_written, storage_bytes,
                max_requests, max_rows_read, max_rows_written, max_storage_bytes,
                last_status, rows_read_estimated
         FROM usage_accounting WHERE project_id = ?`,
        [projectId]
      );

    let row: UsageRow | null;
    try {
      row = await load();
    } catch (err) {
      // The Worker never runs migrations itself. If this database predates the
      // day-window repair, add the columns once instead of failing every sync
      // with a 500; once applied, operator migration 0008 is a no-op.
      const message = String((err as { message?: string } | null)?.message ?? err);
      if (!/no such column|has no column/i.test(message)) throw err;
      await ensureUsageDayWindow(db);
      row = await load();
    }

    const limits: ProjectBudgetLimits = {
      maxRequests: row?.max_requests ?? DEFAULT_BUDGET_LIMITS.maxRequests,
      maxRowsRead: row?.max_rows_read ?? DEFAULT_BUDGET_LIMITS.maxRowsRead,
      maxRowsWritten: row?.max_rows_written ?? DEFAULT_BUDGET_LIMITS.maxRowsWritten,
      maxStorageBytes: row?.max_storage_bytes ?? DEFAULT_BUDGET_LIMITS.maxStorageBytes,
    };

    const windowStartAt = utcWindowStart(now);
    const cycleStartAt = row?.cycle_start_at ?? now;
    let requestCount = row?.request_count ?? 0;
    let rowsRead = row?.rows_read ?? 0;
    let rowsWritten = row?.rows_written ?? 0;
    let rowsReadEstimated = (row?.rows_read_estimated ?? 0) === 1;
    const storageBytes = row?.storage_bytes ?? 0;

    // UTC daily rollover: the three flow counters restart, storage does not.
    const storedWindow = row?.day_start_at ?? 0;
    if (row && storedWindow < windowStartAt) {
      requestCount = 0;
      rowsRead = 0;
      rowsWritten = 0;
      rowsReadEstimated = false;
      await db.execute(
        `UPDATE usage_accounting
         SET day_start_at = ?, request_count = 0, rows_read = 0, rows_written = 0,
             rows_read_estimated = 0, updated_at = ?
         WHERE project_id = ? AND day_start_at < ?`,
        [windowStartAt, now, projectId, windowStartAt]
      );
    }

    const percentRequests = percentOf(requestCount, limits.maxRequests);
    const percentRowsRead = percentOf(rowsRead, limits.maxRowsRead);
    const percentRowsWritten = percentOf(rowsWritten, limits.maxRowsWritten);
    const percentStorage = percentOf(storageBytes, limits.maxStorageBytes);
    const highestPercent = Math.max(
      percentRequests,
      percentRowsRead,
      percentRowsWritten,
      percentStorage
    );

    const { status, cadenceMultiplier } = levelFor(highestPercent);
    const previousStatus = (row?.last_status as BudgetStatusLevel | null) ?? null;
    // A freshly created row at HEALTHY is not a transition worth recording;
    // storing it would charge every new project one write for nothing.
    const firstEscalation = previousStatus === null && status !== 'HEALTHY';
    const statusChanged = (previousStatus !== null && previousStatus !== status) || firstEscalation;

    // Record the level once per transition: this is what lets a surface warn
    // about a crossing without sending a message on every poll.
    if (row && statusChanged) {
      await db.execute(
        `UPDATE usage_accounting SET last_status = ?, updated_at = ? WHERE project_id = ?`,
        [status, now, projectId]
      );
    }

    return {
      projectId,
      windowStartAt,
      cycleStartAt,
      requestCount,
      rowsRead,
      rowsWritten,
      storageBytes,
      limits,
      percentRequests,
      percentRowsRead,
      percentRowsWritten,
      percentStorage,
      highestPercent,
      status,
      previousStatus,
      statusChanged,
      cadenceMultiplier,
      rowsReadEstimated,
    };
  }

  /**
   * Charge observed cost. One atomic statement, no read-before-write: the same
   * upsert also performs the UTC rollover when the day changed, so accounting
   * overhead per request stays one write regardless of mailbox size.
   */
  async recordUsage(
    db: DatabaseSession,
    projectId: string,
    delta: { requests?: number; rowsRead?: number; rowsWritten?: number; storageBytes?: number; rowsReadEstimated?: boolean },
    now: number = Date.now()
  ): Promise<void> {
    const req = delta.requests ?? 0;
    const read = delta.rowsRead ?? 0;
    const written = delta.rowsWritten ?? 0;
    const storage = delta.storageBytes ?? 0;
    const estimated = delta.rowsReadEstimated ? 1 : 0;
    const windowStartAt = utcWindowStart(now);

    await db.execute(
      `INSERT INTO usage_accounting
       (project_id, cycle_start_at, day_start_at, request_count, rows_read, rows_written,
        storage_bytes, rows_read_estimated, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         day_start_at = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.day_start_at ELSE usage_accounting.day_start_at END,
         request_count = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.request_count ELSE usage_accounting.request_count + excluded.request_count END,
         rows_read = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.rows_read ELSE usage_accounting.rows_read + excluded.rows_read END,
         rows_written = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.rows_written ELSE usage_accounting.rows_written + excluded.rows_written END,
         rows_read_estimated = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.rows_read_estimated ELSE MAX(usage_accounting.rows_read_estimated, excluded.rows_read_estimated) END,
         storage_bytes = CASE WHEN excluded.storage_bytes > 0 THEN excluded.storage_bytes ELSE usage_accounting.storage_bytes END,
         updated_at = excluded.updated_at`,
      [
        projectId, now, windowStartAt, req, read, written, storage, estimated, now,
        windowStartAt, windowStartAt, windowStartAt, windowStartAt, windowStartAt,
      ]
    );
  }

  /**
   * Charge one read and return the window it lands in, in ONE statement.
   *
   * An observer that never syncs still needs to learn "poll less often", but it
   * must not pay a second query to find out. So the window totals and limits
   * come back from the same upsert that records the cost. Advice is undefined
   * below 75%: an idle board is never told to slow down for nothing, and the
   * client applies the value as a floor over its own cadence.
   */
  async chargeAndAdvise(
    db: DatabaseSession,
    projectId: string,
    delta: { requests?: number; rowsRead?: number; rowsWritten?: number; storageBytes?: number; rowsReadEstimated?: boolean },
    now: number = Date.now()
  ): Promise<{ recommendedNextPollMs: number } | undefined> {
    const req = delta.requests ?? 0;
    const read = delta.rowsRead ?? 0;
    const written = delta.rowsWritten ?? 0;
    const storage = delta.storageBytes ?? 0;
    const estimated = delta.rowsReadEstimated ? 1 : 0;
    const windowStartAt = utcWindowStart(now);

    const rows = await db.query<{
      request_count: number;
      rows_read: number;
      rows_written: number;
      storage_bytes: number;
      max_requests: number;
      max_rows_read: number;
      max_rows_written: number;
      max_storage_bytes: number;
    }>(
      `INSERT INTO usage_accounting
       (project_id, cycle_start_at, day_start_at, request_count, rows_read, rows_written,
        storage_bytes, rows_read_estimated, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         day_start_at = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.day_start_at ELSE usage_accounting.day_start_at END,
         request_count = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.request_count ELSE usage_accounting.request_count + excluded.request_count END,
         rows_read = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.rows_read ELSE usage_accounting.rows_read + excluded.rows_read END,
         rows_written = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.rows_written ELSE usage_accounting.rows_written + excluded.rows_written END,
         rows_read_estimated = CASE WHEN usage_accounting.day_start_at < ? THEN excluded.rows_read_estimated ELSE MAX(usage_accounting.rows_read_estimated, excluded.rows_read_estimated) END,
         storage_bytes = CASE WHEN excluded.storage_bytes > 0 THEN excluded.storage_bytes ELSE usage_accounting.storage_bytes END,
         updated_at = excluded.updated_at
       RETURNING request_count, rows_read, rows_written, storage_bytes,
                 max_requests, max_rows_read, max_rows_written, max_storage_bytes`,
      [
        projectId, now, windowStartAt, req, read, written, storage, estimated, now,
        windowStartAt, windowStartAt, windowStartAt, windowStartAt, windowStartAt,
      ]
    );

    const totals = rows[0];
    if (!totals) return undefined;
    const highestPercent = Math.max(
      percentOf(totals.request_count, totals.max_requests),
      percentOf(totals.rows_read, totals.max_rows_read),
      percentOf(totals.rows_written, totals.max_rows_written),
      percentOf(totals.storage_bytes, totals.max_storage_bytes)
    );
    if (highestPercent < 75) return undefined;
    const { cadenceMultiplier } = levelFor(highestPercent);
    return { recommendedNextPollMs: Math.round(BASE_POLL_INTERVAL_MS * cadenceMultiplier) };
  }

  /**
   * Throttle only non-urgent work once the window is spent. Inbound delivery,
   * acknowledgement and recovery paths are never blocked by this rule.
   */
  async enforceBudget(db: DatabaseSession, projectId: string, isUrgent = false): Promise<BudgetReport> {
    const report = await this.getReport(db, projectId);
    if (report.status === 'EXCEEDED_100' && !isUrgent) {
      throw new SwitchboardError(
        'THROTTLED',
        `Daily resource budget for project '${projectId}' exceeded (${report.highestPercent}%: ${report.percentRequests}% requests, ${report.percentRowsRead}% rows read, ${report.percentRowsWritten}% rows written). Throttling non-urgent operations; urgent sends, inbound delivery, acknowledgements and recovery continue.`,
        { retryAfterSeconds: 3600 }
      );
    }
    return report;
  }

  async setLimits(db: DatabaseSession, projectId: string, limits: Partial<ProjectBudgetLimits>): Promise<void> {
    const now = Date.now();
    const existing = await this.getReport(db, projectId, now);
    const updatedLimits: ProjectBudgetLimits = {
      maxRequests: limits.maxRequests ?? existing.limits.maxRequests,
      maxRowsRead: limits.maxRowsRead ?? existing.limits.maxRowsRead,
      maxRowsWritten: limits.maxRowsWritten ?? existing.limits.maxRowsWritten,
      maxStorageBytes: limits.maxStorageBytes ?? existing.limits.maxStorageBytes,
    };

    await db.execute(
      `INSERT INTO usage_accounting
       (project_id, cycle_start_at, day_start_at, max_requests, max_rows_read, max_rows_written, max_storage_bytes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         max_requests = excluded.max_requests,
         max_rows_read = excluded.max_rows_read,
         max_rows_written = excluded.max_rows_written,
         max_storage_bytes = excluded.max_storage_bytes,
         updated_at = excluded.updated_at`,
      [
        projectId,
        now,
        utcWindowStart(now),
        updatedLimits.maxRequests,
        updatedLimits.maxRowsRead,
        updatedLimits.maxRowsWritten,
        updatedLimits.maxStorageBytes,
        now,
      ]
    );
  }
}
