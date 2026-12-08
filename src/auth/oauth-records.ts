import type { DurableObjectStorage, KVNamespace } from '@cloudflare/workers-types';

type RecordRow = {
  name: string;
  value: string | null;
  expiration: number | null;
  metadata: string | null;
};

type ReadOptions = 'text' | 'json' | { type?: 'text' | 'json' };
type PutOptions = { expiration?: number; expirationTtl?: number; metadata?: unknown };
type ListOptions = { prefix?: string; cursor?: string; limit?: number };
const DAY = 86_400;
const nowSeconds = () => Math.floor(Date.now() / 1000);

// The previous version remains an immutable migration source after 100% cutover.
// This lifetime exceeds all registration records issued by that version.
const legacyLifetime = 91 * DAY;
const legacyDisabledAt = 'legacy_disabled_at';
// Durable proof that the deadline-stamp retirement completed over every prefix.
const retirementCompleteAt = 'retirement_complete_at';

export class OAuthRecords {
  private readonly changes = new Map<string, RecordRow>();
  // Set once the deadline-stamp retirement has completed over every prefix.
  // Deferred to commit() so the marker lands in the same transaction as the
  // migration writes it certifies (SWB-KV-001).
  private retirementPending = false;

  static initialize(storage: DurableObjectStorage) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS oauth_record (name TEXT PRIMARY KEY, value TEXT, expiration INTEGER, metadata TEXT)');
    storage.sql.exec('CREATE INDEX IF NOT EXISTS oauth_expiration ON oauth_record (expiration)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS oauth_config (name TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    storage.sql.exec('INSERT OR IGNORE INTO oauth_config VALUES (?, ?)', legacyDisabledAt, nowSeconds() + legacyLifetime);
  }

  constructor(private readonly storage: DurableObjectStorage, private readonly legacy: KVNamespace) {}

  private get legacyDeadline() {
    return this.storage.sql.exec<{ value: number }>('SELECT value FROM oauth_config WHERE name = ?', legacyDisabledAt).one().value;
  }

  private row(name: string) {
    return this.changes.get(name) ?? this.storage.sql.exec<RecordRow>(
      'SELECT name, value, expiration, metadata FROM oauth_record WHERE name = ?', name,
    ).toArray()[0];
  }

  hasAuthoritativeRecord(name: string): boolean {
    return this.row(name) !== undefined;
  }

  async get(name: string, options?: ReadOptions): Promise<unknown> {
    // A revoked grant must fence every legacy access token, even if an old KV
    // listing omitted that token during revocation.
    if (name.startsWith('token:')) {
      const [, user, grant] = name.split(':');
      if (await this.get('grant:' + user + ':' + grant) === null) return null;
    }
    const row = this.row(name);
    const value = row
      ? (row.expiration !== null && row.expiration <= nowSeconds() ? null : row.value)
      : (nowSeconds() < this.legacyDeadline && !name.startsWith('retry:') ? await this.legacy.get(name) : null);
    const type = typeof options === 'string' ? options : options?.type;
    return value !== null && type === 'json' ? JSON.parse(value) : value;
  }

  async put(name: string, value: string, options?: PutOptions) {
    this.changes.set(name, {
      name, value, expiration: options?.expiration ??
        (options?.expirationTtl === undefined ? null : nowSeconds() + options.expirationTtl),
      metadata: options?.metadata === undefined ? null : JSON.stringify(options.metadata),
    });
  }

  async delete(name: string) {
    this.changes.set(name, { name, value: null, expiration: this.legacyDeadline, metadata: null });
  }

  async list({ prefix = '', cursor, limit = 1000 }: ListOptions = {}) {
    type Key = { name: string; expiration?: number; metadata?: unknown };
    const keys = new Map<string, Key>();
    if (nowSeconds() < this.legacyDeadline) {
      let next: string | undefined;
      do {
        const page = await this.legacy.list({ prefix, cursor: next });
        for (const key of page.keys) keys.set(key.name, key);
        next = page.list_complete ? undefined : page.cursor;
      } while (next);
    }
    const rows = this.storage.sql.exec<RecordRow>(
      'SELECT name, value, expiration, metadata FROM oauth_record WHERE name >= ? AND name < ?',
      prefix, prefix + '\uffff',
    );
    const apply = (row: RecordRow) => {
      keys.delete(row.name);
      if (row.value !== null && (row.expiration === null || row.expiration > nowSeconds())) {
        keys.set(row.name, { name: row.name, expiration: row.expiration ?? undefined,
          metadata: row.metadata === null ? undefined : JSON.parse(row.metadata) });
      }
    };
    for (const row of rows) apply(row);
    for (const row of this.changes.values()) {
      if (row.name.startsWith(prefix)) apply(row);
    }
    const names = [...keys.keys()].filter(name => !cursor || name > cursor).sort();
    const result = names.slice(0, limit);
    return { keys: result.map(name => keys.get(name)!), list_complete: names.length <= limit,
      cursor: names.length > limit ? result.at(-1) : undefined };
  }

  commit() {
    if (!this.changes.size && !this.retirementPending) return;
    const deadline = this.legacyDeadline;
    this.storage.transactionSync(() => {
      for (const row of this.changes.values()) {
        this.storage.sql.exec('INSERT OR REPLACE INTO oauth_record VALUES (?, ?, ?, ?)',
          row.name, row.value, row.expiration, row.metadata);
      }
      if (this.retirementPending) {
        this.storage.sql.exec('INSERT OR IGNORE INTO oauth_config VALUES (?, ?)',
          retirementCompleteAt, nowSeconds());
      }
      this.storage.sql.exec("DELETE FROM oauth_record WHERE expiration <= ? AND (name LIKE 'retry:%' OR ? >= ?)",
        nowSeconds(), nowSeconds(), deadline);
    });
    this.retirementPending = false;
  }

  /** True once a complete retirement pass has been committed for this object. */
  retirementComplete(): boolean {
    return this.storage.sql.exec('SELECT value FROM oauth_config WHERE name = ?', retirementCompleteAt)
      .toArray().length > 0;
  }

  /** Requests the completion marker; written atomically by the next commit(). */
  markRetirementComplete() {
    this.retirementPending = true;
  }
}

/** The subset of KV semantics the OAuth provider needs from a record store. */
export interface OAuthRecordStore {
  hasAuthoritativeRecord?(name: string): boolean;
  // Durable completion marker for the deadline-stamp retirement (SWB-KV-001).
  // When present and true, the retirement scan is skipped entirely.
  retirementComplete?(): boolean;
  markRetirementComplete?(): void;
  get(name: string, options?: 'text' | 'json' | { type?: 'text' | 'json' }): Promise<unknown>;
  put(name: string, value: string, options?: { expiration?: number; expirationTtl?: number; metadata?: unknown }): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: { name: string; expiration?: number; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

// Authorization is valid until it is explicitly revoked, so a record written by a
// version that imposed a deadline has to lose that deadline when this version takes
// over. A live grant or client registration is rewritten without the stamp and
// without its KV expiration; a record whose deadline has already passed is left to
// expire, so an expired or revoked grant cannot be resurrected. Nothing here is
// naively repeatable state: a run over a store with no stamps writes nothing, so the
// check is safe on every authorization request.
const deadlineFields: [prefix: string, field: string][] = [
  ['grant:', 'expiresAt'],
  ['client:', 'registrationExpiresAt'],
];

export async function retireArbitraryExpiry(store: OAuthRecordStore): Promise<number> {
  // The legacy namespace is immutable after cutover, so one complete pass is
  // enough for the lifetime of the store. Without this guard every OAuth
  // request re-enumerates both prefixes (SWB-KV-001).
  if (store.retirementComplete?.()) return 0;
  const now = nowSeconds();
  let retired = 0;
  for (const [prefix, field] of deadlineFields) {
    let cursor: string | undefined;
    do {
      const page = await store.list({ prefix, cursor, limit: 200 });
      for (const key of page.keys) {
        const raw = await store.get(key.name);
        if (typeof raw !== 'string') continue;
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          continue;
        }
        const deadline = record[field];
        if (typeof deadline === 'number') {
          if (deadline <= now) continue;
          delete record[field];
        } else if (deadline !== undefined || key.expiration !== undefined ||
            store.hasAuthoritativeRecord?.(key.name) !== false) {
          continue;
        }
        // Copy still-valid durable legacy records as well so ending fallback
        // cannot make an otherwise permanent registration or grant vanish.
        await store.put(key.name, JSON.stringify(record),
          key.metadata === undefined ? undefined : { metadata: key.metadata });
        retired += 1;
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  // Reached only when both prefixes scanned to completion without throwing.
  store.markRetirementComplete?.();
  return retired;
}

/**
 * Fixed-shape log line for a failed deadline-stamp retirement (SWB-007).
 *
 * The raw error text is deliberately not logged: a KV failure message can
 * quote record names or values, and these records are credential-bearing.
 * The earlier bare event name made a real failure undiagnosable, so this
 * keeps a bounded classification (error class and numeric code) instead.
 */
export function retirementFailureLog(error: unknown): string {
  const named = error instanceof Error ? error : undefined;
  const rawCode: unknown = named === undefined ? undefined : (named as unknown as { code?: unknown }).code;
  const code = typeof rawCode === 'number' ? rawCode : undefined;
  return JSON.stringify({
    event: 'switchboard.oauth.expiry_retirement_failed',
    error_class: named?.name ?? typeof error,
    error_code: code,
  });
}
