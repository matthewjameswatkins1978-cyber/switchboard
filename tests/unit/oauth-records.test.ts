import { describe, expect, it } from 'vitest';
import { retireArbitraryExpiry, type OAuthRecordStore } from '../../src/auth/oauth-records.js';

const DAY = 86_400;

type Row = { value: string; expiration?: number; metadata?: unknown };

/** KV semantics the retirement relies on: an expired key is gone, a live one is not. */
class FakeStore implements OAuthRecordStore {
  readonly rows = new Map<string, Row>();
  writes = 0;
  now = Math.floor(Date.now() / 1000);

  async get(name: string, options?: 'text' | 'json' | { type?: 'text' | 'json' }) {
    const row = this.rows.get(name);
    if (!row) return null;
    if (row.expiration !== undefined && row.expiration <= this.now) return null;
    const type = typeof options === 'string' ? options : options?.type;
    return type === 'json' ? JSON.parse(row.value) : row.value;
  }

  async put(name: string, value: string, options?: { expiration?: number; expirationTtl?: number; metadata?: unknown }) {
    this.writes += 1;
    const expiration = options?.expiration ??
      (options?.expirationTtl === undefined ? undefined : this.now + options.expirationTtl);
    this.rows.set(name, { value, expiration, metadata: options?.metadata });
  }

  async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
    const live = [...this.rows.entries()]
      .filter(([name, row]) => name.startsWith(options.prefix ?? '') &&
        (row.expiration === undefined || row.expiration > this.now))
      .map(([name]) => name)
      .sort();
    const after = options.cursor === undefined ? live : live.filter(name => name > options.cursor!);
    const limit = options.limit ?? 1000;
    const page = after.slice(0, limit);
    return {
      keys: page.map(name => {
        const row = this.rows.get(name)!;
        return { name, expiration: row.expiration, metadata: row.metadata };
      }),
      list_complete: after.length <= limit,
      cursor: after.length > limit ? page.at(-1) : undefined,
    };
  }

  seed(name: string, value: Record<string, unknown>, lifetimeSeconds: number) {
    this.rows.set(name, { value: JSON.stringify(value), expiration: this.now + lifetimeSeconds });
  }
}

describe('retireArbitraryExpiry', () => {
  it('removes the deadline from a live grant and client registration', async () => {
    const store = new FakeStore();
    store.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: store.now + 90 * DAY }, 90 * DAY);
    store.seed('client:c1', { clientId: 'c1', registrationExpiresAt: store.now + 90 * DAY }, 90 * DAY);

    expect(await retireArbitraryExpiry(store)).toBe(true);

    const grant = (await store.get('grant:lucy-chat:g1', 'json')) as Record<string, unknown>;
    expect(grant).toEqual({ refreshTokenId: 'abc' });
    expect(store.rows.get('grant:lucy-chat:g1')?.expiration).toBeUndefined();
    const client = (await store.get('client:c1', 'json')) as Record<string, unknown>;
    expect(client).toEqual({ clientId: 'c1' });
    expect(store.rows.get('client:c1')?.expiration).toBeUndefined();
    expect(store.rows.get('config:authorization-never-expires')?.expiration).toBeUndefined();
  });

  it('does not resurrect a record whose deadline has already passed', async () => {
    const store = new FakeStore();
    store.rows.set('grant:lucy-chat:expired', {
      value: JSON.stringify({ refreshTokenId: 'old', expiresAt: store.now - 100 }),
      expiration: store.now - 100,
    });

    await retireArbitraryExpiry(store);

    expect(await store.get('grant:lucy-chat:expired')).toBeNull();
    expect(store.rows.get('grant:lucy-chat:expired')?.expiration).toBe(store.now - 100);
    expect(store.rows.has('grant:lucy-chat:revoked')).toBe(false);
  });

  it('is idempotent', async () => {
    const store = new FakeStore();
    store.seed('client:c1', { clientId: 'c1', registrationExpiresAt: store.now + 90 * DAY }, 90 * DAY);
    expect(await retireArbitraryExpiry(store)).toBe(true);
    const writesAfterFirstRun = store.writes;
    expect(await retireArbitraryExpiry(store)).toBe(false);
    expect(store.writes).toBe(writesAfterFirstRun);
  });

  it('keeps a grant usable after more than 90 idle days', async () => {
    const control = new FakeStore();
    control.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: control.now + 90 * DAY }, 90 * DAY);
    control.now += 91 * DAY;
    expect(await control.get('grant:lucy-chat:g1')).toBeNull();

    const store = new FakeStore();
    store.seed('grant:lucy-chat:g1', { refreshTokenId: 'abc', expiresAt: store.now + 90 * DAY }, 90 * DAY);
    await retireArbitraryExpiry(store);
    store.now += 91 * DAY;
    expect(await store.get('grant:lucy-chat:g1', 'json')).toEqual({ refreshTokenId: 'abc' });
  });
});
