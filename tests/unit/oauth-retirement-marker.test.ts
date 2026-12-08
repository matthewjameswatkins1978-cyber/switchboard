import { describe, expect, it } from 'vitest';
import { retireArbitraryExpiry, type OAuthRecordStore } from '../../src/auth/oauth-records.js';

// SWB-KV-001: routine OAuth requests must not enumerate the legacy KV namespace.
// These tests count KV list operations directly, so the regression is measured
// rather than inferred from timing.

const DAY = 86_400;

type Row = { value: string; expiration?: number; metadata?: unknown };

class CountingStore implements OAuthRecordStore {
  readonly rows = new Map<string, Row>();
  listCalls = 0;
  getCalls = 0;
  writes = 0;
  marked = false;
  failGet = false;
  now = Math.floor(Date.now() / 1000);

  async get(name: string) {
    this.getCalls += 1;
    if (this.failGet) throw new Error('kv unavailable');
    const row = this.rows.get(name);
    if (!row) return null;
    if (row.expiration !== undefined && row.expiration <= this.now) return null;
    return row.value;
  }

  async put(name: string, value: string, options?: { expiration?: number; expirationTtl?: number }) {
    this.writes += 1;
    this.rows.set(name, { value, expiration: options?.expiration });
  }

  async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
    this.listCalls += 1;
    const live = [...this.rows.entries()]
      .filter(([name]) => name.startsWith(options.prefix ?? ''))
      .map(([name]) => name)
      .sort();
    const after = options.cursor === undefined ? live : live.filter(name => name > options.cursor!);
    const limit = options.limit ?? 1000;
    const page = after.slice(0, limit);
    return {
      keys: page.map(name => ({ name })),
      list_complete: after.length <= limit,
      cursor: after.length > limit ? page.at(-1) : undefined,
    };
  }

  // Durable marker, as OAuthRecords implements it in SQL.
  retirementComplete() {
    return this.marked;
  }

  markRetirementComplete() {
    this.marked = true;
  }

  seed(name: string, value: Record<string, unknown>, lifetimeSeconds = 90 * DAY) {
    this.rows.set(name, { value: JSON.stringify(value), expiration: this.now + lifetimeSeconds });
  }
}

describe('SWB-KV-001 retirement is not repeated per request', () => {
  it('scans once, retires the stamps, and marks completion', async () => {
    const store = new CountingStore();
    store.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: store.now + 90 * DAY });
    store.seed('client:c1', { clientId: 'c1', registrationExpiresAt: store.now + 90 * DAY });

    expect(await retireArbitraryExpiry(store)).toBe(2);
    expect(store.listCalls).toBeGreaterThan(0);
    expect(store.marked).toBe(true);

    const grant = JSON.parse(store.rows.get('grant:lucy-chat:g1')!.value);
    expect(grant.expiresAt).toBeUndefined();
    expect(grant.refreshTokenId).toBe('abc');
  });

  it('performs zero KV list operations on 100 subsequent requests', async () => {
    const store = new CountingStore();
    store.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: store.now + 90 * DAY });

    await retireArbitraryExpiry(store);
    const afterFirst = store.listCalls;
    expect(afterFirst).toBeGreaterThan(0);

    for (let i = 0; i < 100; i += 1) {
      expect(await retireArbitraryExpiry(store)).toBe(0);
    }

    expect(store.listCalls).toBe(afterFirst);
    expect(store.getCalls).toBeLessThan(10);
  });

  it('leaves the marker absent when a scan fails, and retries safely', async () => {
    const store = new CountingStore();
    store.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: store.now + 90 * DAY });
    store.failGet = true;

    await expect(retireArbitraryExpiry(store)).rejects.toThrow('kv unavailable');
    expect(store.marked).toBe(false);

    store.failGet = false;
    expect(await retireArbitraryExpiry(store)).toBe(1);
    expect(store.marked).toBe(true);
  });

  it('does not mark completion when the store exposes no marker (older embedders)', async () => {
    const store = new CountingStore();
    const bare: OAuthRecordStore = {
      get: name => store.get(name),
      put: (name, value, options) => store.put(name, value, options),
      list: options => store.list(options),
    };
    store.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: store.now + 90 * DAY });

    expect(await retireArbitraryExpiry(bare)).toBe(1);
    // Still scans: without a durable marker there is nothing to short-circuit on.
    expect(store.listCalls).toBeGreaterThan(0);
    expect(store.marked).toBe(false);
  });
});
