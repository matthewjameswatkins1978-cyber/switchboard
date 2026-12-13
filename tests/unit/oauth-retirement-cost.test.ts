/**
 * SWB-KV-001 — cost harness: how many KV list operations does one routed OAuth
 * request actually pay, before and after the retirement marker?
 *
 * This is the regression that would have caught the original defect. It counts
 * operations through the REAL `OAuthRecords` and `retireArbitraryExpiry`
 * against a counting legacy KV, rather than asserting on a stub's algebra.
 *
 * Two claims, deliberately measured at both sizes:
 *   - the defect floor: an EMPTY legacy namespace still cost 2 list operations
 *     per routed request (one per deadline prefix) before the marker existed;
 *   - the legacy-size multiplier: 2,500 keys per prefix = 3 KV pages, and the
 *     outer pagination (limit 200) re-runs the full legacy scan per page, so one
 *     request cost 13 x 3 x 2 = 78 list operations.
 * With the marker in place both must be zero on every subsequent request.
 *
 * The fake storage keys `oauth_config` BY NAME. `legacyDeadline` and
 * `retirementComplete()` are both reads of that table, so a fake that answers
 * any name with the deadline makes the marker look present and the candidate
 * look already-complete — a harness that passes while proving nothing.
 */
import { describe, expect, it } from 'vitest';
import { OAuthRecords, retireArbitraryExpiry } from '../../src/auth/oauth-records.js';

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

type Row = { name: string; value: string | null; expiration: number | null; metadata: string | null };

function fakeStorage() {
  const rows: Row[] = [];
  const config = new Map<string, number>([['legacy_disabled_at', now() + 60 * DAY]]);
  const result = (hits: unknown[]) => Object.assign([...hits], { toArray: () => hits, one: () => hits[0] });
  return {
    rows,
    config,
    transactionSync(fn: () => void) { fn(); },
    sql: {
      exec(query: string, ...params: unknown[]) {
        const q = String(query).replace(/\s+/g, ' ').trim();
        if (q.startsWith('SELECT value FROM oauth_config')) {
          // Keyed by name: 'legacy_disabled_at' and 'retirement_complete_at'
          // must never answer each other's question.
          const value = config.get(String(params[0]));
          return result(value === undefined ? [] : [{ value }]);
        }
        if (q.startsWith('INSERT OR IGNORE INTO oauth_config')) {
          const name = String(params[0]);
          if (!config.has(name)) config.set(name, Number(params[1]));
          return result([]);
        }
        if (q.includes('FROM oauth_record WHERE name >= ?')) {
          const [lo, hi] = params as [string, string];
          return result(rows.filter((row) => row.name >= lo && row.name < hi));
        }
        if (q.includes('FROM oauth_record WHERE name = ?')) {
          return result(rows.filter((row) => row.name === params[0]));
        }
        if (q.startsWith('INSERT')) {
          rows.push({
            name: String(params[0]),
            value: params[1] as string | null,
            expiration: params[2] as number | null,
            metadata: params[3] as string | null,
          });
          return result([]);
        }
        return result([]);
      },
    },
  };
}

/** Legacy KV with `keysPerPrefix` keys under both prefixes, KV page size 1000. */
function fakeKV(keysPerPrefix: number) {
  const counters = { list: 0 };
  const pageSize = 1000;
  return {
    counters,
    async list({ prefix = '', cursor }: { prefix?: string; cursor?: string }) {
      counters.list += 1;
      const start = cursor === undefined ? 0 : Number(cursor);
      const end = Math.min(start + pageSize, keysPerPrefix);
      const keys = [];
      for (let i = start; i < end; i += 1) keys.push({ name: `${prefix}${String(i).padStart(6, '0')}` });
      return { keys, list_complete: end >= keysPerPrefix, cursor: end >= keysPerPrefix ? undefined : String(end) };
    },
    async get() { return null; },
    async put() {},
    async delete() {},
  };
}

function makeRecords(keysPerPrefix: number) {
  const kv = fakeKV(keysPerPrefix);
  const storage = fakeStorage();
  const records = new OAuthRecords(storage as never, kv as never);
  const commit = () => (records as unknown as { commit(): void }).commit();
  const markerPresent = () => (records as unknown as { retirementComplete(): boolean }).retirementComplete();
  return { kv, records, commit, markerPresent };
}

/** List operations paid by each successive routed request. */
async function listOpsPerRequest(keysPerPrefix: number, requests: number) {
  const { kv, records, commit, markerPresent } = makeRecords(keysPerPrefix);
  const markerBeforeFirstRequest = markerPresent();
  const perRequest: number[] = [];
  for (let i = 0; i < requests; i += 1) {
    const before = kv.counters.list;
    await retireArbitraryExpiry(records);
    commit();
    perRequest.push(kv.counters.list - before);
  }
  return { perRequest, markerBeforeFirstRequest, markerAfterFirstRequest: markerPresent() };
}

describe('SWB-KV-001 cost per routed OAuth request', () => {
  it('empty legacy namespace: floor of 2 list operations, then zero forever', async () => {
    const { perRequest, markerBeforeFirstRequest, markerAfterFirstRequest } = await listOpsPerRequest(0, 6);
    // The marker must NOT be visible before the first completed pass, or the
    // zero steady state would be proving nothing.
    expect(markerBeforeFirstRequest).toBe(false);
    expect(perRequest[0]).toBe(2); // one list per deadline prefix: grant:, client:
    expect(perRequest.slice(1)).toEqual([0, 0, 0, 0, 0]);
    expect(markerAfterFirstRequest).toBe(true);
  });

  it('2,500 legacy keys per prefix: 78 list operations, then zero forever', async () => {
    const { perRequest, markerBeforeFirstRequest } = await listOpsPerRequest(2_500, 6);
    expect(markerBeforeFirstRequest).toBe(false);
    // 2,500 keys = 3 KV pages; outer pagination (limit 200) = 13 pages;
    // 13 x 3 pages x 2 prefixes = 78 list operations for ONE request.
    expect(perRequest[0]).toBe(78);
    expect(perRequest.slice(1)).toEqual([0, 0, 0, 0, 0]);
  });
});
