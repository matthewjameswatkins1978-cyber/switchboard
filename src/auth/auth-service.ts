import type { DatabaseSession } from '../db/database.js';
import type { AuthPrincipal, EndpointRole, EndpointState } from '../core/types.js';
import { SwitchboardError } from '../core/errors.js';
import { hasScope } from '../core/authorize.js';

export async function sha256(text: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}


/**
 * SWB-CLOCK-IN-001: cryptographically random, URL-safe secret for the
 * enrolment-request token. Stored only as a SHA-256 hash; the plaintext
 * exists only in the single response that hands it to its legitimate holder.
 */
export function randomSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function isConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE|CONSTRAINT|already exists/i.test(msg);
}
/**
 * Provisioning-time invariant: the observer role is read-only by
 * definition. No credential for an observer endpoint may carry scopes
 * beyond 'read', on issue or on rotation. Enforcement of scopes on
 * every operation is the domain authorizer's job; this keeps the
 * dangerous misconfiguration from being minted in the first place.
 */
function assertScopesAllowedForRole(role: string, scopes: string[]): void {
  if (role === 'observer' && scopes.some((s) => s !== 'read')) {
    throw new SwitchboardError(
      'FORBIDDEN',
      `Role 'observer' is read-only; scopes beyond 'read' cannot be issued`
    );
  }
}

/**
 * ACCESS-001-SWB: standalone effective-access resolver used by BOTH binding
 * paths — the bearer credential path (authenticate) and the OAuth path
 * (worker serveOAuth) — so canonical grants and steward consent are enforced
 * per request no matter how the caller authenticated. Returns null scopes
 * when no canonical grant rows exist (legacy credential scopes govern).
 */
export async function resolveCanonicalAccess(
  db: DatabaseSession,
  projectId: string,
  endpointId: string,
): Promise<{ scopes: string[] | null; steward: boolean }> {
  const grantRows = await db.query<{ scope: string; permissions: string }>(
    `SELECT scope, permissions FROM access_grants WHERE project_id = ? AND endpoint_id = ?`,
    [projectId, endpointId]
  );
  let scopes: string[] | null = null;
  if (grantRows.length) {
    const union = new Set<string>();
    for (const row of grantRows) {
      let perms: string[] = [];
      try { perms = JSON.parse(row.permissions); } catch { perms = []; }
      for (const p of perms) if (p === 'read' || p === 'write') union.add(p);
    }
    scopes = [...union].sort();
  }
  const binding = await db.queryFirst<{ consent_status: string }>(
    `SELECT consent_status FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
    [projectId, endpointId]
  );
  return { scopes, steward: binding?.consent_status === 'consented' };
}

/**
 * SWB-ENROL-002: resolve the separate owner enrolment election for one
 * authenticated endpoint. The election is a distinct bit on the EXISTING
 * owner-consent record: it is never derived from steward consent, never a
 * credential scope, and never implied by any other authority. It grants only
 * the narrow machine-enroller capability to the ONE designated endpoint, and
 * only while that endpoint's own credential is the one presented.
 */
export async function resolveEnrolAuthority(
  session: DatabaseSession,
  projectId: string,
  endpointId: string,
): Promise<'election' | null> {
  const row = await session.queryFirst<{ enrol_election: string | null }>(
    `SELECT enrol_election FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
    [projectId, endpointId]
  );
  return row?.enrol_election === 'elected' ? 'election' : null;
}

/**
 * ACCESS-001-SWB-R2 (Latchkey review): effective OAuth rights are the
 * owner-approved consent ceiling intersected with live canonical grant
 * state. With no canonical rows the legacy base is the credential's own
 * ordinary read/write subset (already within the ceiling); with canonical
 * rows they govern but can never widen past the ceiling, so a read-only
 * consent plus a write grant can never yield write.
 */
export function effectiveConsentScopes(canonicalScopes: string[] | null, ceiling: string[]): string[] {
  const base = canonicalScopes ?? ceiling.filter((s) => s === 'read' || s === 'write');
  return base.filter((s) => ceiling.includes(s));
}

export class AuthService {
  private db: DatabaseSession;

  constructor(db: DatabaseSession) {
    this.db = db;
  }

  async authenticate(rawToken: string): Promise<AuthPrincipal> {
    if (!rawToken || typeof rawToken !== 'string') {
      throw new SwitchboardError('UNAUTHORIZED', 'Missing or invalid authorization token');
    }

    const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
    if (!token) {
      throw new SwitchboardError('UNAUTHORIZED', 'Bearer token is empty');
    }

    const tokenHash = await sha256(token);
    const row = await this.db.queryFirst<{
      endpoint_id: string;
      project_id: string;
      scopes: string;
      expires_at: number | null;
      revoked: number;
      role: EndpointRole;
    }>(
      `SELECT c.endpoint_id, c.project_id, c.scopes, c.expires_at, c.revoked, e.role
       FROM credentials c
       JOIN endpoints e ON c.endpoint_id = e.id AND c.project_id = e.project_id
       WHERE c.token_hash = ?`,
      [tokenHash]
    );

    if (!row) {
      throw new SwitchboardError('UNAUTHORIZED', 'Invalid credentials');
    }

    if (row.revoked === 1) {
      throw new SwitchboardError('UNAUTHORIZED', 'Credential has been revoked');
    }

    if (row.expires_at !== null && Date.now() > row.expires_at) {
      throw new SwitchboardError('UNAUTHORIZED', 'Credential has expired');
    }

    const endpointState = await this.db.queryFirst<{ state: string | null }>(
      `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
      [row.endpoint_id, row.project_id]
    );
    if (endpointState?.state === 'suspended') {
      throw new SwitchboardError(
        'SUSPENDED',
        'Endpoint is suspended — wait for reactivation instead of rotating or re-authenticating'
      );
    }
    if (endpointState?.state === 'retired') {
      throw new SwitchboardError('UNAUTHORIZED', 'Endpoint has been retired');
    }

    // ACCESS-001-SWB: when canonical per-identity grant rows exist they are
    // the authoritative effective permission state for EVERY binding type;
    // legacy credential scopes remain valid only until a grant is written,
    // so a narrowed or revoked grant can never be bypassed by an old token.
    const canonicalScopes = await this.resolveEffectiveScopes(row.project_id, row.endpoint_id);
    let scopes: string[] = [];
    try {
      scopes = JSON.parse(row.scopes);
    } catch {
      scopes = row.scopes.split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (canonicalScopes !== null) {
      // ACCESS-001-SWB-R2 (Latchkey review): canonical grants are the
      // authoritative effective state but can never widen past the
      // provisioning-time role invariant - a stale write grant row must
      // not make an observer identity able to send. Role widening stays
      // an explicit owner action.
      scopes = row.role === 'observer'
        ? canonicalScopes.filter((s) => s === 'read')
        : canonicalScopes;
    }

    // ACCESS-001-SWB: steward authority is a persisted OWNER-CONSENTED
    // binding (access_bindings), never a token claim. It only takes effect
    // when the consented identity also presents a credential carrying the
    // access-manage capability; ordinary agents cannot self-elevate.
    const stewardBinding = await this.db.queryFirst<{ consent_status: string }>(
      `SELECT consent_status FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [row.project_id, row.endpoint_id]
    );
    const steward = stewardBinding?.consent_status === 'consented';

    return {
      endpointId: row.endpoint_id,
      projectId: row.project_id,
      scopes,
      role: row.role ?? 'agent',
      steward,
    };
  }

  async describeCaller(rawToken: string): Promise<{
    endpointId: string;
    projectId: string;
    role: EndpointRole;
    scopes: string[];
    state: string;
    expiresAt: number | null;
    createdAt: number;
  }> {
    // authenticate() enforces presence, revocation and expiry; the row it
    // matched must still exist here. Never returns token material or hashes.
    const principal = await this.authenticate(rawToken);
    const token = rawToken.startsWith('Bearer ') ? rawToken.slice(7).trim() : rawToken.trim();
    const tokenHash = await sha256(token);
    const row = await this.db.queryFirst<{
      expires_at: number | null;
      created_at: number;
    }>(`SELECT expires_at, created_at FROM credentials WHERE token_hash = ?`, [tokenHash]);
    if (!row) {
      throw new SwitchboardError('UNAUTHORIZED', 'Invalid credentials');
    }
    const statusRow = await this.db.queryFirst<{ state: string | null }>(
      `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
      [principal.endpointId, principal.projectId]
    );
    return {
      endpointId: principal.endpointId,
      projectId: principal.projectId,
      role: principal.role,
      scopes: principal.scopes,
      state: statusRow?.state ?? 'available',
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  async createProject(id: string, name: string): Promise<void> {
    const now = Date.now();
    await this.db.execute(
      `INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)`,
      [id, name, now]
    );
  }

  async registerEndpoint(
    projectId: string,
    endpointId: string,
    name: string,
    role: EndpointRole = 'agent',
    opts: { createOnly?: boolean } = {}
  ): Promise<void> {
    // ACCESS-001-SWB: create-only registration never overwrites or
    // resurrects an existing identity; collisions are typed errors.
    if (opts.createOnly) {
      const existing = await this.db.queryFirst<{ project_id: string }>(
        `SELECT project_id FROM endpoints WHERE id = ?`,
        [endpointId]
      );
      if (existing) {
        throw new SwitchboardError(
          existing.project_id === projectId ? 'CONFLICT' : 'CONFLICT',
          `Endpoint '${endpointId}' already exists in project '${existing.project_id}'; create-only registration never overwrites existing identities`
        );
      }
    }
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      // Ensure project exists
      await tx.execute(
        `INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)`,
        [projectId, projectId, now]
      );
      // Insert endpoint. ACCESS-001-SWB-R1: for create-only registration the
      // collision is enforced AT THE INSERT, not only in the pre-read above —
      // a concurrent same-id registration that wins the insert can never be
      // overwritten by a loser that passed the earlier existence check.
      const inserted = await tx.execute(
        `INSERT INTO endpoints (id, project_id, name, role, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO ${opts.createOnly ? 'NOTHING' : 'UPDATE SET name = excluded.name, role = excluded.role'}`,
        [endpointId, projectId, name, role, now]
      );
      if (opts.createOnly && (inserted.changes ?? 0) === 0) {
        const existing = await tx.queryFirst<{ project_id: string }>(
          `SELECT project_id FROM endpoints WHERE id = ?`,
          [endpointId]
        );
        throw new SwitchboardError(
          'CONFLICT',
          `Endpoint '${endpointId}' already exists in project '${existing?.project_id ?? 'unknown'}'; create-only registration never overwrites existing identities`
        );
      }
      // Initialize default status
      await tx.execute(
        `INSERT OR IGNORE INTO endpoint_status
         (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
         VALUES (?, ?, 'available', 'Endpoint initialized', 1, ?, ?, ?)`,
        [endpointId, projectId, now, now, endpointId]
      );
    });
  }

  /**
   * SWB-ENROL-001 (+ R1 repairs): machine-enroller authority. Creates a NEW
   * agent endpoint in the enroller's own project with a client-generated
   * credential at fixed ['read','write'] scopes, no expiry. Semantics:
   * - Existing endpoint ids are never touched or rotated (CONFLICT); the
   *   enroller cannot impersonate or re-key an existing identity. Ids and
   *   token hashes are globally unique, so a cross-project id collision or
   *   a token bound elsewhere is CONFLICT, never a hijack.
   * - Idempotent replay: re-presenting the SAME token for an identity this
   *   enroller already enrolled succeeds with status 'replayed' ONLY when
   *   the committed identity is an active, unexpired, non-revoked AGENT in
   *   a non-suspended, non-retired state. Expired, revoked, suspended,
   *   retired or role-mismatched identities are CONFLICT — replay never
   *   resurrects anything.
   * - Race safety: D1 commits a transaction as one atomic batch, but the
   *   read phase runs BEFORE that batch commits, so concurrent same-key
   *   enrolments can both pass the existence check. A constraint failure
   *   on commit is therefore mapped deterministically: re-read the
   *   committed state and replay only if the winner is this exact
   *   enrolment, otherwise CONFLICT. Failed batches write nothing, so
   *   there is no partial state and no orphan credential.
   * - The token secret never originates server-side, so no committed
   *   enrolment can orphan an unrecoverable credential.
   */
  async enrollEndpoint(
    actor: AuthPrincipal,
    endpointId: string,
    name: string,
    rawToken: string
  ): Promise<{ endpointId: string; projectId: string; role: 'agent'; scopes: string[]; status: 'enrolled' | 'replayed' }> {
    // SWB-ENROL-002: the enroller never supplies its own project or identity.
    // Both come from the authenticated principal, and the authority that
    // permits the call is re-resolved from durable state inside the
    // enrolment transaction below — never from the request body.
    const projectId = actor.projectId;
    // SWB-CLOCK-IN-001: universal joining. Any compatible client may enrol
    // under a safe, lowercase-start id in the enroller's own project. The
    // old pi-only namespace was the gap; authority is unchanged — the
    // enroller still never touches existing identities, mints agent role
    // with fixed [read, write] and no expiry, and cannot cross projects.
    if (!/^[a-z0-9][a-z0-9_\-.:]{1,63}$/.test(endpointId)) {
      throw new SwitchboardError(
        'INVALID_INPUT',
        `Endpoint id '${endpointId}' must match ^[a-z0-9][a-z0-9_\\-.:]{1,63}$`
      );
    }
    const tokenHash = await sha256(rawToken);
    const now = Date.now();
    const scopes = ['read', 'write'];

    // Single classification of the committed state, used both inside the
    // transaction and (after a lost commit race) against the live tables.
    const classify = async (
      tx: Pick<DatabaseSession, 'queryFirst'>
    ): Promise<'enrolled' | 'replayed'> => {
      const endpoint = await tx.queryFirst<{ project_id: string; role: string }>(
        `SELECT project_id, role FROM endpoints WHERE id = ?`,
        [endpointId]
      );

      if (!endpoint) {
        // The token hash is globally unique: if this token is already bound
        // to a different identity, fail closed with a typed conflict before
        // any staged write instead of crashing the commit with a raw
        // constraint error.
        const cred = await tx.queryFirst<{ endpoint_id: string }>(
          `SELECT endpoint_id FROM credentials WHERE token_hash = ?`,
          [tokenHash]
        );
        if (cred) {
          throw new SwitchboardError(
            'CONFLICT',
            `Enrolment token is already bound to endpoint '${cred.endpoint_id}'; generate a fresh token`
          );
        }
        return 'enrolled';
      }

      if (endpoint.project_id !== projectId) {
        throw new SwitchboardError(
          'CONFLICT',
          `Endpoint id '${endpointId}' already exists in another project; ids are globally unique`
        );
      }

      // Replay ONLY against an active, unexpired agent identity.
      const cred = await tx.queryFirst<{
        endpoint_id: string;
        project_id: string;
        revoked: number;
        scopes: string;
        expires_at: number | null;
      }>(
        `SELECT endpoint_id, project_id, revoked, scopes, expires_at FROM credentials WHERE token_hash = ?`,
        [tokenHash]
      );
      const statusRow = await tx.queryFirst<{ state: string }>(
        `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
        [endpointId, projectId]
      );
      const unexpired = cred != null && (cred.expires_at === null || cred.expires_at > now);
      const activeState =
        statusRow != null && !['suspended', 'retired'].includes(statusRow.state);
      if (
        cred &&
        cred.endpoint_id === endpointId &&
        cred.project_id === projectId &&
        cred.revoked === 0 &&
        unexpired &&
        cred.scopes === JSON.stringify(scopes) &&
        endpoint.role === 'agent' &&
        activeState
      ) {
        return 'replayed';
      }
      throw new SwitchboardError(
        'CONFLICT',
        `Endpoint '${endpointId}' exists in project '${projectId}' and is not replay-eligible (revoked, expired, suspended, retired, or different credential); enrolment never mutates existing identities`
      );
    };

    let status: 'enrolled' | 'replayed';
    try {
      status = await this.db.transaction(async (tx) => {
        // SWB-ENROL-002: authority is read from DURABLE state inside the same
        // transaction as the write, so a withdrawn election cannot be raced
        // into an enrolment and a caller-supplied endpoint id is never
        // consulted. Only two paths exist: the explicitly issued 'enroll'
        // credential scope, or an active owner election designating THIS
        // authenticated endpoint.
        await this.requireEnrolAuthority(actor, tx);
        const outcome = await classify(tx);
        if (outcome === 'replayed') return 'replayed';
        await tx.execute(
          `INSERT INTO endpoints (id, project_id, name, role, created_at)
           VALUES (?, ?, ?, 'agent', ?)`,
          [endpointId, projectId, name, now]
        );
        // SWB-CLOCK-IN-001: enrolled is NOT ready. The new identity starts
        // offline and must clock in (or piggyback its own statusUpdate) to
        // announce real availability; until then it never appears assignable.
        await tx.execute(
          `INSERT INTO endpoint_status
           (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
           VALUES (?, ?, 'offline', 'Enrolled; awaiting clock-in', 1, ?, ?, ?)`,
          [endpointId, projectId, now, now, endpointId]
        );
        await tx.execute(
          `INSERT INTO credentials (token_hash, endpoint_id, project_id, scopes, expires_at, revoked, created_at)
           VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          [tokenHash, endpointId, projectId, JSON.stringify(scopes), now]
        );
        // ACCESS-001-SWB: enrolment seeds the canonical grant record for the
        // freshly minted identity so access management has a stable starting
        // state. Replay never touches grants (never resurrects).
        await tx.execute(
          `INSERT INTO access_grants (project_id, endpoint_id, scope, permissions, revision, updated_at, updated_by)
           VALUES (?, ?, ?, ?, 1, ?, 'enrolment')`,
          [projectId, endpointId, projectId, JSON.stringify(scopes), now]
        );
        return 'enrolled';
      });
    } catch (err) {
      // Concurrent same-key enrolment won between our read phase and our
      // batch commit. Map against the committed state: a typed verdict from
      // the re-read (replayed or CONFLICT) is more accurate than the raw
      // constraint error. 'enrolled' from the re-read would mean our own
      // batch failed while nothing exists — never claim success then.
      if (!isConstraintError(err)) throw err;
      const verdict = await classify(this.db);
      if (verdict !== 'replayed') {
        throw err;
      }
      status = verdict;
    }

    return { endpointId, projectId, role: 'agent', scopes, status };
  }
  async issueToken(
    projectId: string,
    endpointId: string,
    rawToken: string,
    scopes: string[] = ['read', 'write'],
    expiresInMs?: number
  ): Promise<void> {
    const tokenHash = await sha256(rawToken);
    const now = Date.now();
    const expiresAt = expiresInMs ? now + expiresInMs : null;

    const targetRoleRow = await this.db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = ? AND project_id = ?`,
      [endpointId, projectId]
    );
    assertScopesAllowedForRole(targetRoleRow?.role ?? 'agent', scopes);

    const lifecycle = await this.db.queryFirst<{ state: string | null }>(
      `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
      [endpointId, projectId]
    );
    if (lifecycle?.state === 'suspended') {
      throw new SwitchboardError(
        'FORBIDDEN',
        `Cannot issue credentials for suspended endpoint '${endpointId}'; reactivate it first`
      );
    }
    if (lifecycle?.state === 'retired') {
      throw new SwitchboardError(
        'FORBIDDEN',
        `Cannot issue credentials for retired endpoint '${endpointId}'`
      );
    }

    const existing = await this.db.queryFirst<{
      endpoint_id: string;
      project_id: string;
      revoked: number;
      scopes: string;
      expires_at: number | null;
    }>(
      `SELECT endpoint_id, project_id, revoked, scopes, expires_at FROM credentials WHERE token_hash = ?`,
      [tokenHash]
    );

    if (existing) {
      if (existing.revoked === 1) {
        throw new SwitchboardError(
          'CONFLICT',
          'Cannot issue or reactivate a revoked token'
        );
      }
      if (existing.endpoint_id !== endpointId || existing.project_id !== projectId) {
        throw new SwitchboardError(
          'CONFLICT',
          'Cannot issue token: token is already assigned to a different endpoint'
        );
      }
      // Immutable replay: an expired row can never be reactivated, and a live
      // row can only be re-stated identically. Anything else is an explicit
      // rotation, never a silent mutation of scopes or expiry.
      if (existing.expires_at !== null && existing.expires_at <= now) {
        throw new SwitchboardError(
          'CONFLICT',
          'Cannot reactivate an expired credential; issue a fresh token'
        );
      }
      let storedScopes: string[] = [];
      try {
        storedScopes = JSON.parse(existing.scopes);
      } catch {
        storedScopes = [];
      }
      const sortedStored = [...storedScopes].sort();
      const sortedScopes = [...scopes].sort();
      const sameScopes =
        sortedStored.length === sortedScopes.length &&
        sortedStored.every((s, i) => s === sortedScopes[i]);
      const sameExpiry =
        (existing.expires_at === null && expiresAt === null) ||
        (typeof existing.expires_at === 'number' &&
          typeof expiresAt === 'number' &&
          Math.abs(existing.expires_at - expiresAt) <= 60000);
      if (!sameScopes || !sameExpiry) {
        throw new SwitchboardError(
          'CONFLICT',
          'Token is already issued with different parameters; use rotate for replacement'
        );
      }
      return;
    }

    await this.db.execute(
      `INSERT INTO credentials (token_hash, endpoint_id, project_id, scopes, expires_at, revoked, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      [tokenHash, endpointId, projectId, JSON.stringify(scopes), expiresAt, now]
    );
  }

  async revokeToken(rawToken: string): Promise<void> {
    const tokenHash = await sha256(rawToken);
    await this.db.execute(`UPDATE credentials SET revoked = 1 WHERE token_hash = ?`, [tokenHash]);
  }

  async rotateToken(
    projectId: string,
    endpointId: string,
    newToken: string,
    options: {
      oldToken?: string;
      gracePeriodMs?: number;
      scopes?: string[];
      newExpiresInMs?: number;
    } = {}
  ): Promise<{ endpointId: string; status: 'rotated'; gracePeriodMs: number }> {
    const now = Date.now();
    const gracePeriodMs = options.gracePeriodMs ?? 0;
    const newTokenHash = await sha256(newToken);
    const newExpiresAt = options.newExpiresInMs ? now + options.newExpiresInMs : null;
    const scopes = options.scopes ?? ['read', 'write'];
    const rotateTargetRole = await this.db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = ? AND project_id = ?`,
      [endpointId, projectId]
    );
    assertScopesAllowedForRole(rotateTargetRole?.role ?? 'agent', scopes);

    await this.db.transaction(async (tx) => {
      const endpoint = await tx.queryFirst<{ id: string }>(
        `SELECT id FROM endpoints WHERE id = ? AND project_id = ?`,
        [endpointId, projectId]
      );
      if (!endpoint) {
        throw new SwitchboardError(
          'NOT_FOUND',
          `Endpoint '${endpointId}' not found in project '${projectId}'`
        );
      }

      // Check if replacement token has already been used (active, expired, or revoked)
      const existingNew = await tx.queryFirst<{ revoked: number }>(
        `SELECT revoked FROM credentials WHERE token_hash = ?`,
        [newTokenHash]
      );
      if (existingNew) {
        throw new SwitchboardError(
          'CONFLICT',
          'Cannot use previously used credential as replacement token; replacement tokens must be fresh and unused'
        );
      }

      // 1. Issue new token (must be fresh)
      await tx.execute(
        `INSERT INTO credentials (token_hash, endpoint_id, project_id, scopes, expires_at, revoked, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
        [newTokenHash, endpointId, projectId, JSON.stringify(scopes), newExpiresAt, now]
      );

      // 2. Handle old token(s)
      if (options.oldToken) {
        const oldTokenHash = await sha256(options.oldToken);
        const oldCred = await tx.queryFirst<{
          revoked: number;
          expires_at: number | null;
        }>(
          `SELECT revoked, expires_at FROM credentials
           WHERE token_hash = ? AND endpoint_id = ? AND project_id = ?`,
          [oldTokenHash, endpointId, projectId]
        );

        if (!oldCred) {
          throw new SwitchboardError('UNAUTHORIZED', 'Invalid old credential for rotation');
        }

        if (oldCred.revoked === 1) {
          throw new SwitchboardError(
            'UNAUTHORIZED',
            'Cannot rotate a revoked credential; revoked credentials cannot be reactivated'
          );
        }

        if (oldCred.expires_at !== null && oldCred.expires_at <= now) {
          throw new SwitchboardError(
            'UNAUTHORIZED',
            'Cannot rotate an expired credential; expired credentials cannot be reactivated'
          );
        }

        if (gracePeriodMs > 0) {
          const graceExpiresAt = now + gracePeriodMs;
          const effectiveOldExpiresAt =
            oldCred.expires_at !== null
              ? Math.min(oldCred.expires_at, graceExpiresAt)
              : graceExpiresAt;

          await tx.execute(
            `UPDATE credentials
             SET expires_at = ?
             WHERE token_hash = ? AND endpoint_id = ? AND project_id = ? AND revoked = 0`,
            [effectiveOldExpiresAt, oldTokenHash, endpointId, projectId]
          );
        } else {
          await tx.execute(
            `UPDATE credentials
             SET revoked = 1
             WHERE token_hash = ? AND endpoint_id = ? AND project_id = ?`,
            [oldTokenHash, endpointId, projectId]
          );
        }
      } else {
        if (gracePeriodMs > 0) {
          const graceExpiresAt = now + gracePeriodMs;
          await tx.execute(
            `UPDATE credentials
             SET expires_at = CASE
               WHEN expires_at IS NULL THEN ?
               WHEN expires_at > ? THEN ?
               ELSE expires_at
             END
             WHERE endpoint_id = ? AND project_id = ? AND token_hash != ?
               AND revoked = 0
               AND (expires_at IS NULL OR expires_at > ?)`,
            [graceExpiresAt, graceExpiresAt, graceExpiresAt, endpointId, projectId, newTokenHash, now]
          );
        } else {
          await tx.execute(
            `UPDATE credentials
             SET revoked = 1
             WHERE endpoint_id = ? AND project_id = ? AND token_hash != ?
               AND revoked = 0`,
            [endpointId, projectId, newTokenHash]
          );
        }
      }
    });

    return { endpointId, status: 'rotated', gracePeriodMs };
  }

  /**
   * ACCESS-001-SWB: owner consent for steward authority. Only an admin-role
   * credential may record consent; the target must be a non-admin identity.
   * Idempotent per request_id; recorded consent never lapses silently and
   * can be withdrawn with clearStewardConsent.
   */
  async approveStewardConsent(
    actor: AuthPrincipal,
    input: { identityId: string; requestId: string },
  ): Promise<Record<string, unknown>> {
    if (actor.role !== 'admin' || !actor.scopes.includes('admin')) {
      throw new SwitchboardError('FORBIDDEN', 'Steward consent requires an admin credential');
    }
    if (!input.requestId || input.requestId.length > 128) {
      throw new SwitchboardError('INVALID_INPUT', 'request_id is required (max 128 chars)');
    }
    const target = await this.db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = ? AND project_id = ?`,
      [input.identityId, actor.projectId]
    );
    if (!target) {
      throw new SwitchboardError('NOT_FOUND', `Identity '${input.identityId}' not found in project`);
    }
    if (target.role === 'admin') {
      throw new SwitchboardError('FORBIDDEN', 'Steward consent cannot be granted to an administrator identity');
    }
    await this.db.execute(
      `INSERT INTO access_bindings (project_id, endpoint_id, consent_status, consented_by, request_id, created_at)
      VALUES (?, ?, 'consented', ?, ?, ?)
      ON CONFLICT(project_id, endpoint_id) DO UPDATE SET consent_status = 'consented', consented_by = excluded.consented_by, request_id = excluded.request_id, created_at = excluded.created_at`,
      [actor.projectId, input.identityId, actor.endpointId, input.requestId, Date.now()]
    );
    return {
      identity_id: input.identityId,
      consent_status: 'consented',
      consented_by: actor.endpointId,
      request_id: input.requestId,
      note: 'Steward authority activates only when this identity authenticates with an access-manage-capable credential',
    };
  }

  /** Withdraw a steward binding; takes effect on the identity's next authentication. */
  async clearStewardConsent(actor: AuthPrincipal, identityId: string): Promise<Record<string, unknown>> {
    if (actor.role !== 'admin' || !actor.scopes.includes('admin')) {
      throw new SwitchboardError('FORBIDDEN', 'Steward consent withdrawal requires an admin credential');
    }
    // Same preservation rule as applyOwnerConsent: steward withdrawal clears the
    // consent columns only, so the separate enrolment election on the same row
    // survives an admin steward withdrawal.
    await this.db.execute(
      `UPDATE access_bindings
          SET consent_status = 'none', consented_by = ?, request_id = ?
        WHERE project_id = ? AND endpoint_id = ?`,
      [actor.endpointId, 'steward-withdrawn-by:' + actor.endpointId, actor.projectId, identityId]
    );
    return { identity_id: identityId, consent_status: 'withdrawn' };
  }

  /**
   * SWB-ENROL-002: single authorizer for machine enrolment. Two legitimate
   * paths only:
   *   (a) the explicitly issued 'enroll' credential scope (SWB-ENROL-001), or
   *   (b) an active owner enrolment election that designates THIS
   *       authenticated endpoint.
   * Steward consent is never a path. Possession is proven by the presented
   * credential — the authenticated principal's own endpoint id — never by an
   * id supplied in a request body, so a caller cannot claim a known elected
   * identity it does not hold. Resolved against a session so the check can
   * share the enrolment transaction's view of durable state.
   */
  async requireEnrolAuthority(
    actor: AuthPrincipal,
    session: DatabaseSession = this.db,
  ): Promise<'scope' | 'election'> {
    if (hasScope(actor, 'enroll')) return 'scope';
    if ((await resolveEnrolAuthority(session, actor.projectId, actor.endpointId)) === 'election') {
      return 'election';
    }
    throw new SwitchboardError(
      'FORBIDDEN',
      'Machine enrolment requires the issued enroll scope or an active owner enrolment election for the authenticated endpoint',
      { details: { op: 'enrollAgent', endpointId: actor.endpointId } }
    );
  }

  // ── SWB-CLOCK-IN-001: universal self-enrolment ──────────────────────────
  //
  // An agent with no credential anywhere requests a slot by name; the project
  // owner approves or denies; the agent then redeems its approved request
  // together with its own client-generated login token. Design invariants:
  //   * The request token is the single secret the agent holds, and it IS the
  //     single-use redeem proof (no second capability exists to mint, relay
  //     or drop). It is stored only as a hash; the plaintext exists only in
  //     the single response that hands it to its legitimate holder.
  //   * A pending request carries zero access: nothing here reads or writes
  //     messages, and the agent has no credential to authenticate with.
  //   * The request is consumable exactly once (single-use is a consumption
  //     rule, never an arbitrary expiry); approval and redemption themselves
  //     never expire.
  //   * The owner approves BY NAME and never sees or handles any secret.
  //   * Redemption performs the same insert path as enrollEndpoint (agent
  //     role, fixed [read, write], no expiry, offline until clock-in), so the
  //     request flow can never mint wider authority than the enroller path.
  //   * Bounded: pending requests per project are capped so an unauthenticated
  //     route cannot accumulate unbounded state.

  static readonly MAX_PENDING_ENROLMENT_REQUESTS_PER_PROJECT = 100;

  async createEnrolmentRequest(
    input: { projectId: string; endpointId: string; name: string; reason?: string }
  ): Promise<{ requestId: number; requestToken: string }> {
    if (!/^[a-z0-9][a-z0-9_\-.:]{1,63}$/.test(input.endpointId)) {
      throw new SwitchboardError(
        'INVALID_INPUT',
        `Endpoint id '${input.endpointId}' must match ^[a-z0-9][a-z0-9_\\-.:]{1,63}$`
      );
    }
    const project = await this.db.queryFirst<{ id: string }>(
      `SELECT id FROM projects WHERE id = ?`,
      [input.projectId]
    );
    if (!project) {
      throw new SwitchboardError('NOT_FOUND', `Project '${input.projectId}' does not exist`);
    }
    const pending = await this.db.queryFirst<{ n: number }>(
      `SELECT COUNT(*) AS n FROM enrolment_requests WHERE project_id = ? AND status = 'pending'`,
      [input.projectId]
    );
    if ((pending?.n ?? 0) >= AuthService.MAX_PENDING_ENROLMENT_REQUESTS_PER_PROJECT) {
      throw new SwitchboardError(
        'THROTTLED',
        'Too many pending enrolment requests for this project; wait for the owner to decide existing ones'
      );
    }
    // ALPHA-002 (response-loss resilience): a requester that lost its request
    // token, or a client that abandoned a pending request, must never be
    // permanently stranded behind its own stale pending row. Re-requesting
    // by the same project+endpoint supersedes the abandoned pending request
    // (it carries no access and its token is only a hash); decided requests
    // stay final history. The partial unique index
    // idx_enrolment_requests_pending makes this race-free under concurrency.
    await this.db.execute(
      `DELETE FROM enrolment_requests
       WHERE project_id = ? AND endpoint_id = ? AND status = 'pending'`,
      [input.projectId, input.endpointId]
    );
    const requestToken = randomSecret();
    const requestTokenHash = await sha256(requestToken);
    let result;
    try {
      result = await this.db.execute(
        `INSERT INTO enrolment_requests
         (project_id, endpoint_id, name, reason, status, request_token_hash, requested_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
        [input.projectId, input.endpointId, input.name, input.reason ?? null, requestTokenHash, Date.now()]
      );
    } catch (err) {
      if (isConstraintError(err)) {
        throw new SwitchboardError(
          'CONFLICT',
          `A concurrent enrolment request for '${input.endpointId}' was just created; retry shortly`
        );
      }
      throw err;
    }
    return { requestId: Number(result.lastInsertRowid ?? 0), requestToken };
  }

  async pollEnrolmentRequest(
    requestToken: string
  ): Promise<{
    requestId: number;
    projectId: string;
    endpointId: string;
    status: string;
    decidedAt: number | null;
    redeemedAt: number | null;
  }> {
    const tokenHash = await sha256(requestToken);
    const row = await this.db.queryFirst<{
      id: number;
      project_id: string;
      endpoint_id: string;
      status: string;
      decided_at: number | null;
      redeemed_at: number | null;
    }>(
      `SELECT id, project_id, endpoint_id, status, decided_at, redeemed_at
       FROM enrolment_requests WHERE request_token_hash = ?`,
      [tokenHash]
    );
    if (!row) {
      throw new SwitchboardError('NOT_FOUND', 'Unknown enrolment request token');
    }
    return {
      requestId: row.id,
      projectId: row.project_id,
      endpointId: row.endpoint_id,
      status: row.status,
      decidedAt: row.decided_at,
      redeemedAt: row.redeemed_at,
    };
  }

  private async requireReviewer(actor: AuthPrincipal) {
    if (actor.role === 'admin' && actor.scopes.includes('admin')) return;
    // Election already permits direct creation of the same fixed agent grant.
    // Neither ordinary access management nor a machine token alone suffices.
    const writable = actor.scopes.includes('read') && actor.scopes.includes('write');
    const steward = actor.steward && actor.scopes.includes('access-manage');
    if (actor.role !== 'agent' || !(writable || steward) ||
        !await resolveEnrolAuthority(this.db, actor.projectId, actor.endpointId)) {
      throw new SwitchboardError('FORBIDDEN', 'Active owner enrolment election required');
    }
  }

  async decideEnrolmentRequest(actor: AuthPrincipal, requestId: number, decision: 'approve' | 'deny') {
    if (decision !== 'approve' && decision !== 'deny') throw new SwitchboardError('INVALID_INPUT', 'Invalid decision');
    const [row] = await this.listEnrolmentRequests(actor, requestId);
    if (!row) {
      // Preserve the existing admin HTTP contract without exposing foreign ids to stewards.
      if (actor.role === 'admin' && actor.scopes.includes('admin') &&
          await this.db.queryFirst('SELECT id FROM enrolment_requests WHERE id = ?', [requestId])) {
        throw new SwitchboardError('FORBIDDEN', 'Enrolment request belongs to another project');
      }
      throw new SwitchboardError('NOT_FOUND', 'Unknown project enrolment request');
    }
    if (row.endpointId === actor.endpointId) throw new SwitchboardError('FORBIDDEN', 'Self approval prohibited');
    const status = decision === 'approve' ? 'approved' : 'denied';
    if (row.status === 'pending') {
      // Recheck the delegation in the conditional write, including on D1.
      await this.db.execute(
        `UPDATE enrolment_requests SET status = ?, decided_at = ?, decided_by = ?
         WHERE id = ? AND project_id = ? AND endpoint_id = ? AND status = 'pending'
         AND (? = 1 OR EXISTS (SELECT 1 FROM access_bindings WHERE project_id = ? AND endpoint_id = ?
           AND enrol_election = 'elected' AND (? = 1 OR consent_status = 'consented')))`,
        [status, Date.now(), actor.endpointId, requestId, actor.projectId, row.endpointId,
         actor.role === 'admin' && actor.scopes.includes('admin') ? 1 : 0, actor.projectId, actor.endpointId,
         actor.scopes.includes('read') && actor.scopes.includes('write') ? 1 : 0]
      );
    }
    const [receipt] = await this.listEnrolmentRequests(actor, requestId);
    if (receipt?.status !== status || receipt.decidedBy !== actor.endpointId) {
      throw new SwitchboardError('CONFLICT', 'Request replaced or decision already final');
    }
    return receipt;
  }

  async listEnrolmentRequests(
    actor: AuthPrincipal, requestId?: number, pendingOnly = false
  ): Promise<
    Array<{
      projectId: string; role: string; permissions: string[];
      id: number;
      endpointId: string;
      name: string;
      reason: string | null;
      status: string;
      requestedAt: number;
      decidedAt: number | null;
      decidedBy: string | null;
      redeemedAt: number | null;
    }>
  > {
    await this.requireReviewer(actor);
    if (requestId !== undefined && (!Number.isSafeInteger(requestId) || requestId <= 0)) {
      throw new SwitchboardError('INVALID_INPUT', 'Invalid request id');
    }
    const filter = requestId !== undefined ? ' AND id = ?' : pendingOnly ? " AND status = 'pending'" : '';
    const rows = await this.db.query<{
      id: number;
      endpoint_id: string;
      name: string;
      reason: string | null;
      status: string;
      requested_at: number;
      decided_at: number | null;
      decided_by: string | null;
      redeemed_at: number | null;
    }>(
      `SELECT id, endpoint_id, name, reason, status, requested_at, decided_at, decided_by, redeemed_at
       FROM enrolment_requests WHERE project_id = ?${filter} ORDER BY id DESC LIMIT 200`,
      requestId === undefined ? [actor.projectId] : [actor.projectId, requestId]
    );
    return rows.map((r) => ({
      projectId: actor.projectId, role: 'agent', permissions: ['read', 'write'],
      id: r.id,
      endpointId: r.endpoint_id,
      name: r.name,
      reason: r.reason,
      status: r.status,
      requestedAt: r.requested_at,
      decidedAt: r.decided_at,
      decidedBy: r.decided_by,
      redeemedAt: r.redeemed_at,
    }));
  }

  /**
   * Agent-side completion: the approved request token + the agent's own
   * client-generated token. One atomic batch: identity creation and the
   * single-use consumption of the request happen together, so a failed
   * insert consumes nothing and a lost race writes nothing. Enrolment via
   * this path is identical to the enroller path except there is no enroller
   * principal: authority IS the owner's approval.
   */
  async redeemEnrolmentRequest(
    input: { requestToken: string; token: string; name?: string }
  ): Promise<{ endpointId: string; projectId: string; status: 'enrolled'; state: EndpointState; clockInRequired: true }> {
    const requestTokenHash = await sha256(input.requestToken);
    const row = await this.db.queryFirst<{
      id: number;
      project_id: string;
      endpoint_id: string;
      name: string;
      status: string;
      redeemed_at: number | null;
    }>(
      `SELECT id, project_id, endpoint_id, name, status, redeemed_at
       FROM enrolment_requests WHERE request_token_hash = ?`,
      [requestTokenHash]
    );
    if (!row) {
      throw new SwitchboardError('NOT_FOUND', 'Unknown enrolment request token');
    }
    if (row.status !== 'approved' || row.redeemed_at !== null) {
      // ALPHA-002 (response-loss resilience): if THIS request was already
      // redeemed and the presenting client token IS the durable credential
      // it produced, the agent merely lost the first response — replay the
      // success (with the identity's current state) instead of stranding a
      // legitimate agent behind its own completed enrolment. Anything else
      // fails closed with the same indistinguishable refusal as before.
      if (row.status === 'approved' && row.redeemed_at !== null) {
        const replayTokenHash = await sha256(input.token);
        const replayCred = await this.db.queryFirst<{ endpoint_id: string; revoked: number }>(
          `SELECT endpoint_id, revoked FROM credentials WHERE token_hash = ?`,
          [replayTokenHash]
        );
        if (replayCred && replayCred.endpoint_id === row.endpoint_id && replayCred.revoked === 0) {
          const stateRow = await this.db.queryFirst<{ state: string }>(
            `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
            [row.endpoint_id, row.project_id]
          );
          return {
            endpointId: row.endpoint_id,
            projectId: row.project_id,
            status: 'enrolled',
            state: (stateRow?.state ?? 'offline') as EndpointState,
            clockInRequired: true,
          };
        }
      }
      // Indistinguishable refusal: a denied request and a consumed one fail
      // closed with the same typed error.
      throw new SwitchboardError(
        'FORBIDDEN',
        'Enrolment request is not redeemable: not approved or already redeemed'
      );
    }
    const endpointId = row.endpoint_id;
    const projectId = row.project_id;
    const now = Date.now();
    const name = input.name ?? row.name;
    const tokenHash = await sha256(input.token);
    const scopes = ['read', 'write'];

    // One atomic batch: identity creation and the single-use consumption of
    // the request happen together, so a failed insert consumes nothing and a
    // concurrent double-redeem loses on the endpoint/token uniqueness and
    // writes nothing (the D1 staged read cannot see the winner's commit, so
    // the loser's insert hits the constraint and the whole batch fails).
    let status: 'enrolled';
    try {
      status = await this.db.transaction(async (tx) => {
        const decided = await tx.queryFirst<{ status: string; redeemed_at: number | null }>(
          `SELECT status, redeemed_at FROM enrolment_requests WHERE id = ?`,
          [row.id]
        );
        if (decided?.status !== 'approved' || decided.redeemed_at !== null) {
          throw new SwitchboardError(
            'CONFLICT',
            'Enrolment request is no longer redeemable: already redeemed or re-decided'
          );
        }
        const endpoint = await tx.queryFirst<{ project_id: string }>(
          `SELECT project_id FROM endpoints WHERE id = ?`,
          [endpointId]
        );
        if (endpoint) {
          throw new SwitchboardError(
            'CONFLICT',
            `Endpoint '${endpointId}' already exists in project '${endpoint.project_id}'; enrolment never overwrites existing identities`
          );
        }
        const cred = await tx.queryFirst<{ endpoint_id: string }>(
          `SELECT endpoint_id FROM credentials WHERE token_hash = ?`,
          [tokenHash]
        );
        if (cred) {
          throw new SwitchboardError(
            'CONFLICT',
            `Login token is already bound to endpoint '${cred.endpoint_id}'; generate a fresh token`
          );
        }
        await tx.execute(
          `INSERT INTO endpoints (id, project_id, name, role, created_at)
           VALUES (?, ?, ?, 'agent', ?)`,
          [endpointId, projectId, name, now]
        );
        // Enrolled is NOT ready (SWB-CLOCK-IN-001): starts offline.
        await tx.execute(
          `INSERT INTO endpoint_status
           (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
           VALUES (?, ?, 'offline', 'Enrolled; awaiting clock-in', 1, ?, ?, ?)`,
          [endpointId, projectId, now, now, endpointId]
        );
        await tx.execute(
          `INSERT INTO credentials (token_hash, endpoint_id, project_id, scopes, expires_at, revoked, created_at)
           VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          [tokenHash, endpointId, projectId, JSON.stringify(scopes), now]
        );
        await tx.execute(
          `INSERT INTO access_grants (project_id, endpoint_id, scope, permissions, revision, updated_at, updated_by)
           VALUES (?, ?, ?, ?, 1, ?, 'enrolment-request')`,
          [projectId, endpointId, projectId, JSON.stringify(scopes), now]
        );
        await tx.execute(
          `UPDATE enrolment_requests SET redeemed_at = ?
           WHERE id = ? AND redeemed_at IS NULL AND status = 'approved'`,
          [now, row.id]
        );
        return 'enrolled' as const;
      });
    } catch (err) {
      // Lost a race between our staged read and the commit: classify against
      // the committed state exactly like enrollEndpoint does. Only a genuine
      // replay of THIS identity+token is a success; everything else stays a
      // typed conflict and nothing was written.
      if (!isConstraintError(err)) throw err;
      const endpoint = await this.db.queryFirst<{ project_id: string }>(
        `SELECT project_id FROM endpoints WHERE id = ?`,
        [endpointId]
      );
      const cred = await this.db.queryFirst<{ endpoint_id: string; revoked: number }>(
        `SELECT endpoint_id, revoked FROM credentials WHERE token_hash = ?`,
        [tokenHash]
      );
      const request = await this.db.queryFirst<{ redeemed_at: number | null }>(
        `SELECT redeemed_at FROM enrolment_requests WHERE id = ?`,
        [row.id]
      );
      if (
        endpoint?.project_id === projectId &&
        cred?.endpoint_id === endpointId &&
        cred.revoked === 0 &&
        request?.redeemed_at != null
      ) {
        status = 'enrolled';
      } else {
        throw err;
      }
    }

    return { endpointId, projectId, status, state: 'offline' as EndpointState, clockInRequired: true };
  }
  /**
   * SWB-ENROL-002: OWNER action recording the separate enrolment election.
   * Reuses the existing owner-consent storage (access_bindings) and the same
   * admin-credential approval surface as steward consent, but as its own bit:
   * recording or clearing it never changes consent_status, and holding
   * steward consent never yields enrolment authority. The target must be an
   * existing, active, non-admin identity. Durable until explicitly withdrawn
   * — no expiry and no inactivity timeout, because a silently lapsed election
   * would strand unattended enrolment. Idempotent per request_id in effect:
   * re-electing the same identity is a replay of the same durable state.
   */
  async electEnrolment(
    actor: AuthPrincipal,
    input: { identityId: string; requestId: string },
  ): Promise<Record<string, unknown>> {
    if (actor.role !== 'admin' || !actor.scopes.includes('admin')) {
      throw new SwitchboardError('FORBIDDEN', 'Enrolment election requires an admin credential');
    }
    if (!input.requestId || input.requestId.length > 128) {
      throw new SwitchboardError('INVALID_INPUT', 'request_id is required (max 128 chars)');
    }
    await this.requireEnrolElectionTarget(actor.projectId, input.identityId);
    // One atomic statement, shared with the owner-verified surface below, so
    // there is no window in which the election is half-written. An existing
    // steward consent row keeps its consent_status, consented_by, request_id
    // and created_at untouched: only the separate election columns are written.
    await this.writeEnrolElection(
      actor.projectId,
      input.identityId,
      actor.endpointId,
      input.requestId
    );
    // Read back only AFTER the write is durable: a D1 transaction stages its
    // writes until commit, so a read inside one would report stale state.
    const committed = await this.db.queryFirst<{
      enrol_election: string;
      enrol_elected_at: number | null;
      enrol_elected_by: string | null;
      consent_status: string;
    }>(
      `SELECT enrol_election, enrol_elected_at, enrol_elected_by, consent_status
         FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [actor.projectId, input.identityId]
    );
    return {
      identity_id: input.identityId,
      enrol_election: committed?.enrol_election === 'elected' ? 'elected' : 'none',
      elected_by: committed?.enrol_elected_by ?? actor.endpointId,
      elected_at: committed?.enrol_elected_at ?? null,
      steward_consent: committed?.consent_status === 'consented' ? 'consented' : 'none',
      request_id: input.requestId,
      effect:
        'narrow machine-enroller authority only: create NEW agent identities with fixed read/write scopes; never admin, never existing identities, never implied by steward consent',
    };
  }

  /**
   * SWB-ENROL-002-R1 (bootstrap repair, after Lucy's source review of a5999e3):
   * the SAME separate election, recorded through the EXISTING owner-verified
   * approval surface - the owner passphrase on the OAuth consent screen -
   * instead of an admin credential.
   *
   * Why: the admin route is circular when the only known admin credential is
   * unusable, which stranded unattended bootstrap even though the owner was
   * present and verifiable. This method is deliberately NOT reachable from any
   * conversational, HTTP or MCP tool: its only caller is the owner-verified
   * OAuth approval handler in chatgpt-oauth.ts.
   *
   * It writes exactly the same durable columns as electEnrolment and never
   * touches consent_status / consented_by / request_id / created_at of an
   * existing steward row: an election can never be manufactured into steward
   * consent, and steward consent can never be read as an election. The target
   * must be an existing, active, non-admin identity; WITHDRAWAL deliberately
   * has no such requirement, because a suspended or retired machine can still
   * hold a stale election and the owner must always be able to take it away.
   * Durable until explicitly withdrawn - no expiry and no inactivity timeout;
   * withdrawal takes effect on the next enrolment request.
   */
  async applyOwnerElection(
    projectId: string,
    identityId: string,
    action: 'elect' | 'withdraw',
    requestId: string,
  ): Promise<Record<string, unknown>> {
    if (!requestId || requestId.length > 128) {
      throw new SwitchboardError('INVALID_INPUT', 'request_id is required (max 128 chars)');
    }
    if (action === 'elect') {
      // Electing GRANTS narrow machine-enroller authority, so the target must
      // be an existing, active, non-admin identity.
      await this.requireEnrolElectionTarget(projectId, identityId);
      await this.writeEnrolElection(projectId, identityId, 'owner-consent', requestId);
    } else {
      // SWB-ENROL-002-ACCEPTANCE (defect 2): withdrawing REDUCES authority, so
      // it must never be gated on the target being active. A suspended or
      // retired machine can hold a stale election, and the owner has to be able
      // to take it away - otherwise the only remaining revocation path is the
      // admin credential this whole surface exists to make unnecessary.
      await this.requireEnrolElectionIdentity(projectId, identityId);
      await this.db.execute(
        `UPDATE access_bindings
            SET enrol_election = 'none', enrol_elected_at = NULL,
                enrol_elected_by = NULL, enrol_request_id = NULL
          WHERE project_id = ? AND endpoint_id = ?`,
        [projectId, identityId]
      );
    }
    // Read back only AFTER the write is durable (#12: a D1 transaction stages
    // its writes until commit, so a read inside one would report stale state).
    const committed = await this.db.queryFirst<{
      enrol_election: string;
      enrol_elected_at: number | null;
      enrol_elected_by: string | null;
      consent_status: string;
    }>(
      `SELECT enrol_election, enrol_elected_at, enrol_elected_by, consent_status
         FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, identityId]
    );
    return {
      identity_id: identityId,
      enrol_election: committed?.enrol_election === 'elected' ? 'elected' : 'none',
      elected_by: committed?.enrol_elected_by ?? null,
      elected_at: committed?.enrol_elected_at ?? null,
      steward_consent: committed?.consent_status === 'consented' ? 'consented' : 'none',
      request_id: requestId,
      authorised_by: 'owner-verified-consent-screen',
      effect:
        'narrow machine-enroller authority only: create NEW agent identities with fixed read/write scopes; never admin, never existing identities, never implied by steward consent',
    };
  }

  /**
   * The one atomic election write, shared by the admin route and the
   * owner-verified surface. A single statement, so a crash or a concurrent
   * request can never leave the election half-recorded, and an existing
   * steward row's consent bookkeeping is left untouched.
   */
  private async writeEnrolElection(
    projectId: string,
    identityId: string,
    electedBy: string,
    requestId: string,
  ): Promise<void> {
    const now = Date.now();
    await this.db.execute(
      `INSERT INTO access_bindings
         (project_id, endpoint_id, consent_status, consented_by, request_id, created_at,
          enrol_election, enrol_elected_at, enrol_elected_by, enrol_request_id)
       VALUES (?, ?, 'none', ?, ?, ?, 'elected', ?, ?, ?)
       ON CONFLICT(project_id, endpoint_id) DO UPDATE SET
         enrol_election = 'elected',
         enrol_elected_at = excluded.enrol_elected_at,
         enrol_elected_by = excluded.enrol_elected_by,
         enrol_request_id = excluded.enrol_request_id`,
      [projectId, identityId, electedBy, requestId, now, now, electedBy, requestId]
    );
  }

  /** An election target must be an existing, active, non-admin identity. */
  private async requireEnrolElectionTarget(projectId: string, identityId: string): Promise<void> {
    const target = await this.db.queryFirst<{ role: string; state: string | null }>(
      `SELECT e.role, s.state
         FROM endpoints e
         LEFT JOIN endpoint_status s
           ON s.endpoint_id = e.id AND s.project_id = e.project_id
        WHERE e.id = ? AND e.project_id = ?`,
      [identityId, projectId]
    );
    if (!target) {
      throw new SwitchboardError('NOT_FOUND', `Identity '${identityId}' not found in project`);
    }
    if (target.role === 'admin') {
      throw new SwitchboardError(
        'FORBIDDEN',
        'Enrolment election cannot be granted to an administrator identity'
      );
    }
    if (target.state === 'suspended' || target.state === 'retired') {
      throw new SwitchboardError(
        'FORBIDDEN',
        `Identity '${identityId}' is ${target.state}; elect only an active machine enroller`
      );
    }
  }

  /**
   * SWB-ENROL-002-ACCEPTANCE: withdrawal only requires that the identity
   * exists. It deliberately ignores role and lifecycle state, because revoking
   * a stale election from a suspended or retired machine is exactly when the
   * owner most needs it. Only a genuinely unknown id is refused, so a typo
   * cannot look like a successful revocation.
   */
  private async requireEnrolElectionIdentity(projectId: string, identityId: string): Promise<void> {
    const target = await this.db.queryFirst<{ id: string }>(
      `SELECT id FROM endpoints WHERE id = ? AND project_id = ?`,
      [identityId, projectId]
    );
    if (!target) {
      throw new SwitchboardError('NOT_FOUND', `Identity '${identityId}' not found in project`);
    }
  }

  /** Withdraw the enrolment election; takes effect on the next enrolment request. */
  async clearEnrolmentElection(
    actor: AuthPrincipal,
    identityId: string,
  ): Promise<Record<string, unknown>> {
    if (actor.role !== 'admin' || !actor.scopes.includes('admin')) {
      throw new SwitchboardError('FORBIDDEN', 'Enrolment election withdrawal requires an admin credential');
    }
    await this.db.execute(
      `UPDATE access_bindings
          SET enrol_election = 'none', enrol_elected_at = NULL,
              enrol_elected_by = NULL, enrol_request_id = NULL
        WHERE project_id = ? AND endpoint_id = ?`,
      [actor.projectId, identityId]
    );
    const committed = await resolveEnrolAuthority(this.db, actor.projectId, identityId);
    return {
      identity_id: identityId,
      enrol_election: committed === 'election' ? 'elected' : 'none',
    };
  }

  // =========================================================================
  // ACCESS-001-SWB: canonical per-identity access management.
  //
  // The serving provider (this Switchboard project) is the truth for
  // effective access. access_grants rows, when present, override legacy
  // credential scopes at every authentication for bearer AND OAuth bindings
  // (see authenticate()); revocation therefore applies on the next request
  // without touching token plaintext, message history or identity.
  //
  // Every operation: authenticates the ACTOR from the transport (never a
  // caller-supplied actor field), requires the access-manage scope AND
  // owner/steward authority (requireAccessManage at the transport layer),
  // denies before mutation, records an idempotency receipt keyed by
  // (actor, request_id), verifies the committed state by readback, and
  // returns a truthful receipt. No token material or hash is ever returned.
  // =========================================================================

  /**
   * Authoritative effective ordinary scopes for an identity in a project.
   * Returns null when no canonical grant rows exist (legacy credential
   * scopes govern); otherwise returns the union of grant permissions,
   * restricted to the ordinary read/write vocabulary.
   */
  async resolveEffectiveScopes(projectId: string, endpointId: string): Promise<string[] | null> {
    // ACCESS-001-SWB-R2 (Latchkey review): single source of truth - this
    // method and the exported resolveCanonicalAccess() implemented the same
    // union twice and could drift silently. Both now share one resolver.
    return (await resolveCanonicalAccess(this.db, projectId, endpointId)).scopes;
  }

  /** Current canonical state for one identity: grants, revision, binding. */
  private async readAccessState(projectId: string, endpointId: string) {
    return this.readAccessStateOf(this.db, projectId, endpointId);
  }

  /** ACCESS-001-SWB-R2: readAccessState against an explicit session (tx) handle. */
  private async readAccessStateOf(session: DatabaseSession, projectId: string, endpointId: string) {
    const endpoint = await session.queryFirst<{ role: string; name: string }>(
      `SELECT role, name FROM endpoints WHERE id = ? AND project_id = ?`,
      [endpointId, projectId]
    );
    const grants = await session.query<{ scope: string; permissions: string; revision: number; updated_at: number }>(
      `SELECT scope, permissions, revision, updated_at FROM access_grants
       WHERE project_id = ? AND endpoint_id = ? ORDER BY scope`,
      [projectId, endpointId]
    );
    const revision = grants.reduce((max, r) => Math.max(max, r.revision), 0);
    const binding = await session.queryFirst<{
      cred: number;
      state: string | null;
      consent: string | null;
      enrol: string | null;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM credentials WHERE endpoint_id = ? AND project_id = ? AND revoked = 0) AS cred,
         (SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?) AS state,
         (SELECT consent_status FROM access_bindings WHERE endpoint_id = ? AND project_id = ?) AS consent,
         (SELECT enrol_election FROM access_bindings WHERE endpoint_id = ? AND project_id = ?) AS enrol`,
      [endpointId, projectId, endpointId, projectId, endpointId, projectId, endpointId, projectId]
    );
    const parsedGrants = grants.map((g) => {
      let perms: string[] = [];
      try { perms = JSON.parse(g.permissions); } catch { perms = []; }
      return { scope: g.scope, permissions: perms, revision: g.revision, updatedAt: g.updated_at };
    });
    return {
      endpoint: endpoint ?? null,
      grants: parsedGrants,
      revision,
      bindingStatus: !endpoint ? 'unbound' : (binding?.cred ?? 0) > 0 ? 'bound' : 'credential-missing',
      lifecycleState: binding?.state ?? null,
      stewardConsent: binding?.consent ?? null,
      enrolElection: binding?.enrol ?? null,
    };
  }

  /** Union of active legacy credential scopes for one identity. */
  private async legacyEffectiveScopes(projectId: string, endpointId: string): Promise<string[]> {
    const credRows = await this.db.query<{ scopes: string }>(
      `SELECT scopes FROM credentials WHERE endpoint_id = ? AND project_id = ? AND revoked = 0
       AND (expires_at IS NULL OR expires_at > ?)`,
      [endpointId, projectId, Date.now()]
    );
    const union = new Set<string>();
    for (const row of credRows) {
      try { for (const s of JSON.parse(row.scopes)) if (s === 'read' || s === 'write') union.add(s); } catch { /* unparseable legacy scope payload */ }
    }
    return [...union].sort();
  }

  /**
   * Idempotency: return the prior receipt for (actor, requestId) when the
   * payload is unchanged; typed CONFLICT when the same request_id is reused
   * with a different payload. Returns null when no prior receipt exists.
   */
  private async priorReceipt(actorId: string, requestId: string, payloadHash: string): Promise<{ replayed: boolean; receipt: Record<string, unknown> } | null> {
    const row = await this.db.queryFirst<{ payload_hash: string; receipt: string }>(
      `SELECT payload_hash, receipt FROM access_receipts WHERE actor_id = ? AND request_id = ?`,
      [actorId, requestId]
    );
    if (!row) return null;
    if (row.payload_hash !== payloadHash) {
      throw new SwitchboardError(
        'CONFLICT',
        `request_id '${requestId}' was already used with a different payload; use a fresh request_id`,
      );
    }
    let receipt: Record<string, unknown>;
    try { receipt = JSON.parse(row.receipt); } catch { receipt = { raw: row.receipt }; }
    return { replayed: true, receipt };
  }


  /**
   * Shared mutation core for access_set and access_revoke. Validates the
   * target and actor authority semantics, reconciles desired state, commits
   * atomically with the receipt, then verifies by readback. Returns a
   * truthful receipt; never claims success on a failed commit.
   */
  private async applyAccessChange(
    actor: AuthPrincipal,
    op: 'access_set' | 'access_revoke',
    input: {
      identityId: string;
      grants?: Array<{ scope: string; permissions: string[] }>;
      mode?: 'exact' | 'additive';
      scope?: string;
      requestId: string;
      expectedRevision?: number;
    },
  ): Promise<Record<string, unknown>> {
    if (!input.requestId || typeof input.requestId !== 'string' || input.requestId.length > 128) {
      throw new SwitchboardError('INVALID_INPUT', 'request_id is required (max 128 chars)');
    }
    if (!input.identityId || typeof input.identityId !== 'string') {
      throw new SwitchboardError('INVALID_INPUT', 'identity_id is required');
    }
    const projectId = actor.projectId;

    // Canonical payload hash for idempotency: normalized operation + inputs.
    const canonical = JSON.stringify({
      op,
      identityId: input.identityId,
      grants: input.grants ?? null,
      mode: input.mode ?? null,
      scope: input.scope ?? null,
    });
    const payloadHash = await sha256(canonical);

    const replayed = await this.priorReceipt(actor.endpointId, input.requestId, payloadHash);
    if (replayed) {
      return { ...replayed.receipt, replay: true };
    }

    const state = await this.readAccessState(projectId, input.identityId);

    // Pending binding: unknown identity. Pending is never called working;
    // the receipt is truthful and no grant row is created.
    if (!state.endpoint) {
      return {
        request_id: input.requestId,
        identity_id: input.identityId,
        provider: 'switchboard',
        actor_id: actor.endpointId,
        before: null,
        after: null,
        revision: 0,
        outcome: 'pending_binding',
        effective_verified: false,
        binding_status: 'unbound',
        next_action: 'Provision the identity through supported enrolment or admin registration, then re-apply the grant',
      };
    }

    // Role management is a separate explicit owner action: access management
    // never modifies administrator identities, so the last admin cannot be
    // degraded through ordinary grant changes.
    if (state.endpoint.role === 'admin') {
      return {
        request_id: input.requestId,
        identity_id: input.identityId,
        provider: 'switchboard',
        actor_id: actor.endpointId,
        before: null,
        after: null,
        revision: state.revision,
        outcome: 'denied',
        effective_verified: false,
        binding_status: state.bindingStatus,
        next_action: 'Administrator role management requires an explicit owner action, not access management',
      };
    }

    // Optimistic concurrency (optional): compare against the current revision.
    if (
      typeof input.expectedRevision === 'number' &&
      input.expectedRevision !== state.revision
    ) {
      throw new SwitchboardError(
        'CONFLICT',
        `expected_revision ${input.expectedRevision} does not match current revision ${state.revision}`,
      );
    }

    // Reconcile desired state. Exact mode states the full desired grant set
    // for the identity (empty array revokes all ordinary access); additive
    // merges permissions and can never remove. Scope normalization: for
    // Switchboard the grant scope IS the authorized project id, and the
    // operator may only target its own authorized scope.
    const normalizedGrants = (input.grants ?? []).map((g) => {
      const perms = [...new Set(g.permissions)].sort();
      if (!perms.length || perms.some((p) => p !== 'read' && p !== 'write')) {
        throw new SwitchboardError(
          'INVALID_INPUT',
          'permissions must be a non-empty subset of ["read","write"]',
        );
      }
      if (g.scope !== projectId) {
        throw new SwitchboardError(
          'FORBIDDEN',
          `Grant scope '${g.scope}' is outside the operator's authorized scope '${projectId}'`,
        );
      }
      return { scope: g.scope, permissions: perms };
    });

    const now = Date.now();

    // Reconcile the request against a SUPPLIED snapshot rather than the
    // pre-transaction read. Every CAS retry passes the snapshot it is about to
    // guard, so the grants written and the receipt's before/after can never
    // describe a view older than the one the batch commits against - a retry
    // reusing a stale reconciliation could otherwise overwrite permissions a
    // concurrent additive request had just committed.
    const reconcile = async (
      snapshot: { grants: Array<{ scope: string; permissions: string[] }> },
    ): Promise<Array<{ scope: string; permissions: string[] }>> => {
      let wanted: Array<{ scope: string; permissions: string[] }>;
      if (op === 'access_revoke') {
        // Revoke selected scopes with exact desired remaining set semantics:
        // a scope argument removes that one grant; no scope argument removes
        // ALL ordinary grants for the identity.
        const scopeArg = input.scope ?? null;
        if (scopeArg !== null && scopeArg !== projectId) {
          throw new SwitchboardError(
            'FORBIDDEN',
            `Revoke scope '${scopeArg}' is outside the operator's authorized scope '${projectId}'`,
          );
        }
        wanted = snapshot.grants
          .filter((g) => (scopeArg === null ? true : g.scope === scopeArg))
          .map((g) => ({ scope: g.scope, permissions: [] as string[] }))
          .concat(scopeArg !== null && !snapshot.grants.some((g) => g.scope === scopeArg)
            ? [{ scope: scopeArg, permissions: [] as string[] }]
            : []);
        // ACCESS-001-SWB-R1: a revoke on a legacy identity (no canonical rows
        // yet) or a revoke that empties the grant set must still persist a
        // canonical tombstone, otherwise the absent rows silently fall back to
        // legacy credential scopes and the revoked identity keeps its access.
        if (wanted.length === 0) {
          wanted.push({ scope: projectId, permissions: [] });
        }
        return wanted;
      }
      if ((input.mode ?? 'exact') === 'additive') {
        wanted = snapshot.grants.map((g) => ({ scope: g.scope, permissions: [...g.permissions] }));
        // ACCESS-001-SWB-R1: additive migration of a legacy identity preserves
        // the legacy read/write permissions it already exercises; the merge
        // below can only widen from there, never silently narrow.
        if (wanted.length === 0) {
          const legacy = await this.legacyEffectiveScopes(projectId, input.identityId);
          if (legacy.length) wanted.push({ scope: projectId, permissions: [...legacy] });
        }
        for (const g of normalizedGrants) {
          const existing = wanted.find((d) => d.scope === g.scope);
          if (existing) {
            existing.permissions = [...new Set([...existing.permissions, ...g.permissions])].sort();
          } else {
            wanted.push({ scope: g.scope, permissions: [...g.permissions] });
          }
        }
        return wanted;
      }
      // Exact mode: zero-permission tombstone rows preserve the canonical
      // state for removed scopes, so revocation can never silently fall
      // back to legacy credential scopes.
      wanted = [...normalizedGrants];
      for (const g of snapshot.grants) {
        if (!wanted.some((d) => d.scope === g.scope)) {
          wanted.push({ scope: g.scope, permissions: [] });
        }
      }
      // ACCESS-001-SWB-R1: an exact empty set on a legacy identity must
      // persist a canonical tombstone, or legacy credential scopes survive.
      if (wanted.length === 0) {
        wanted.push({ scope: projectId, permissions: [] });
      }
      return wanted;
    };
    // Commit grants + revision + receipt atomically. On D1 the transaction
    // commits as one batch; a constraint failure maps against committed
    // state exactly like enrolment (a same-payload winner means replay).
    //
    // ACCESS-001-SWB-R1: the mutation is a single INSERT..SELECT..FROM(VALUES)
    // statement, so the per-identity revision is computed BY THE DATABASE at
    // batch execution time (MAX(revision)+1 over the same atomic batch).
    // Concurrent distinct request_ids therefore serialize into distinct
    // revisions instead of each computing the same nextRevision from a
    // pre-read and overwriting each other. When expected_revision is supplied
    // the same guard conditions BOTH the mutation and the receipt, so a stale
    // optimistic check commits nothing at all; the post-commit receipt probe
    // turns that into a typed CONFLICT.
    // Each row upsert computes its revision AT EXECUTION TIME from the
    // committed MAX(revision), so concurrent distinct request_ids serialize
    // into distinct monotonic revisions even inside one transaction.
    const grantSql =
      `INSERT INTO access_grants (project_id, endpoint_id, scope, permissions, revision, updated_at, updated_by)
       VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(revision), 0) FROM access_grants WHERE project_id = ? AND endpoint_id = ?) + 1, ?, ?)
       ON CONFLICT(project_id, endpoint_id, scope)
       DO UPDATE SET permissions = excluded.permissions,
                     revision = (SELECT COALESCE(MAX(revision), 0) FROM access_grants
                                 WHERE project_id = excluded.project_id AND endpoint_id = excluded.endpoint_id) + 1,
                     updated_at = excluded.updated_at, updated_by = excluded.updated_by`;
    const grantParamsFor = (d: { scope: string; permissions: string[] }): unknown[] => [
      projectId, input.identityId, d.scope, JSON.stringify(d.permissions),
      projectId, input.identityId, now, actor.endpointId,
    ];

    // ACCESS-001-SWB-R1: the expected_revision guard is checked FIRST in the
    // transaction (before any grant upsert can bump the revision); the
    // receipt insert itself is then unconditional inside the same tx.
    // ACCESS-001-SWB-D1-FINAL: a transaction is NOT a serialized session on
    // D1. D1TransactionSession.transaction() is fn(this) and query() executes
    // immediately against COMMITTED state while writes queue for one batch, so
    // reading the revision "inside" the transaction proved nothing about the
    // state the batch would commit against, and under concurrent HTTP bearer
    // writes two requests could both pass the guard and both name the same
    // receipt revision. The guard therefore has to live INSIDE the batch: the
    // receipt INSERT runs FIRST and CAS-compares the observed revision against
    // the MAX(revision) seen at batch execution. access_receipts.receipt is
    // NOT NULL, so a mismatch inserts NULL and aborts the whole native batch
    // (D1 aborts the sequence, SQLite rolls back its savepoint) before any
    // grant row can move. A duplicate request_id aborts the same way on the
    // receipt PK, so a lost duplicate writes nothing and replays its receipt.
    const casReceiptSql =
      `INSERT INTO access_receipts (actor_id, request_id, operation, payload_hash, receipt, created_at)
       VALUES (?, ?, ?, ?, CASE
               WHEN (SELECT COALESCE(MAX(revision), 0) FROM access_grants
                      WHERE project_id = ? AND endpoint_id = ?) = ?
               THEN ? ELSE NULL END, ?)`;
    // The two aborts are both constraint failures, so classify before the
    // generic constraint branch: a NOT NULL hit is a lost CAS, not a duplicate.
    const casAbort = (err: unknown): boolean =>
      /NOT NULL constraint failed: access_receipts\.receipt/i.test(
        err instanceof Error ? err.message : String(err));
    const maxAttempts = 4;
    let receipt: Record<string, unknown> | undefined;
    for (let attempt = 1; receipt === undefined; attempt += 1) {
      // Fresh snapshot every attempt: a CAS abort means another writer
      // committed between our read and our batch, and nothing of ours landed,
      // so the only correct move is to recompute from committed state rather
      // than widen the transaction.
      const txState = await this.readAccessState(projectId, input.identityId);
      // A replay of a request that already committed returns its ORIGINAL
      // receipt, even when a later change has since moved the revision:
      // the durable duplicate is the truth, and reporting it as a stale
      // conflict would make an idempotent retry look like a failure. This is
      // checked before the expected_revision rejection, on every attempt.
      const duplicate = await this.priorReceipt(actor.endpointId, input.requestId, payloadHash);
      if (duplicate) return { ...duplicate.receipt, replay: true };
      if (typeof input.expectedRevision === 'number' && txState.revision !== input.expectedRevision) {
        throw new SwitchboardError(
          'CONFLICT',
          `expected_revision ${input.expectedRevision} no longer matches the committed revision`,
        );
      }
      // Desired state is reconciled from THIS snapshot, the same one the CAS
      // below guards, so a retry can never apply permissions derived from a
      // stale view over a concurrent writer's fresh rows.
      const desired = await reconcile(txState);
      // ACCESS-001-SWB-R2 (Latchkey review): the observer role is read-only by
      // definition at provisioning time (assertScopesAllowedForRole). Access
      // management must not be able to authorize writes for an observer
      // identity - role widening stays an explicit owner action. Revoke and
      // read-only narrowing remain allowed; a write grant is denied truthfully.
      if (txState.endpoint?.role === 'observer' &&
          desired.some((d) => d.permissions.includes('write'))) {
        return {
          request_id: input.requestId,
          identity_id: input.identityId,
          provider: 'switchboard',
          actor_id: actor.endpointId,
          before: txState.grants.map((g) => ({ scope: g.scope, permissions: g.permissions })),
          after: null,
          revision: txState.revision,
          outcome: 'denied',
          effective_verified: false,
          binding_status: txState.bindingStatus,
          next_action: 'Observer identities are read-only by role; granting write requires an explicit owner role change',
        };
      }
      const observedRevision = txState.revision;
      const after = desired.map((d) => ({ scope: d.scope, permissions: d.permissions }));
      // The CAS is what makes this exact: the batch only commits if
      // observedRevision was still the committed revision at execution time,
      // and each grant upsert bumps MAX(revision) by exactly one, so the
      // committed revision is observed + rows written. A receipt can never
      // name a revision that never existed.
      const committed: Record<string, unknown> = {
        request_id: input.requestId,
        identity_id: input.identityId,
        provider: 'switchboard',
        actor_id: actor.endpointId,
        before: txState.grants.map((g) => ({ scope: g.scope, permissions: g.permissions })),
        after,
        revision: observedRevision + desired.length,
        outcome: 'applied',
        effective_verified: false, // verified by readback below, before returning
        binding_status: txState.bindingStatus,
      };
      try {
        await this.db.transaction(async (tx) => {
          await tx.execute(casReceiptSql, [
            actor.endpointId, input.requestId, op, payloadHash,
            projectId, input.identityId, observedRevision,
            JSON.stringify(committed), now,
          ]);
          for (const d of desired) await tx.execute(grantSql, grantParamsFor(d));
        });
        receipt = committed;
        break;
      } catch (err) {
        if (casAbort(err)) {
          // LATCHKEY-SWB-LOCAL-ACCEPT: a lost CAS is checked for a committed
          // duplicate BEFORE it is called a stale conflict. If this exact
          // (actor, request_id, payload) already committed - the concurrent
          // twin of an idempotent retry - the durable receipt is the truth and
          // returning it is correct; only a genuinely different request with a
          // stale expectation is a conflict.
          const lostTo = await this.priorReceipt(actor.endpointId, input.requestId, payloadHash);
          if (lostTo) return { ...lostTo.receipt, replay: true };
          // A caller-supplied expectation is a promise about committed state;
          // losing that race is a typed conflict, never a silent retry.
          if (typeof input.expectedRevision === 'number') {
            throw new SwitchboardError(
              'CONFLICT',
              `expected_revision ${input.expectedRevision} no longer matches the committed revision`,
            );
          }
          if (attempt >= maxAttempts) {
            throw new SwitchboardError(
              'CONFLICT',
              `access change did not commit after ${maxAttempts} concurrent attempts; re-read access state and retry with a fresh request_id`,
            );
          }
          continue;
        }
        if (!isConstraintError(err)) throw err;
        // Lost commit race on the receipt PK: the same (actor, request_id) may
        // have committed concurrently. Return the prior receipt only when it
        // exists; otherwise the mutation genuinely failed - never claim applied.
        const prior = await this.priorReceipt(actor.endpointId, input.requestId, payloadHash);
        if (prior) return { ...prior.receipt, replay: true };
        throw err;
      }
    }
    if (receipt === undefined) {
      throw new SwitchboardError('CONFLICT', 'access change did not commit');
    }    // ACCESS-001-SWB-R1: an expected_revision guard that lost a race between
    // our read and our batch commits nothing and writes no receipt — surface
    // that as the typed optimistic-concurrency failure it is.
    if (typeof input.expectedRevision === 'number') {
      const committedReceipt = await this.db.queryFirst<{ receipt: string }>(
        `SELECT receipt FROM access_receipts WHERE actor_id = ? AND request_id = ?`,
        [actor.endpointId, input.requestId]
      );
      if (!committedReceipt) {
        throw new SwitchboardError(
          'CONFLICT',
          `expected_revision ${input.expectedRevision} no longer matches the committed revision; re-read access state and retry with a fresh request_id`,
        );
      }
    }

    // Serving-provider readback: only an applied receipt verified against the
    // state authentication ACTUALLY enforces counts as effective.
    // ACCESS-001-SWB-R1: verification consults the same resolution path as
    // authenticate() (canonical grants, else active unexpired legacy
    // credential scopes), so a receipt can never claim effective_verified
    // while real auth would disagree. A row superseded by a later authorized
    // change (higher revision) still counts as truthfully applied.
    const verified = await this.readAccessState(projectId, input.identityId);
    // ACCESS-001-SWB-R2 (Latchkey review): verification compares against the
    // in-transaction before-snapshot the receipt actually records, not the
    // racy pre-transaction read.
    const receiptBefore = receipt.before as Array<{ scope: string; permissions: string[] }>;
    const expectedAfter = receipt.after as Array<{ scope: string; permissions: string[] }>;
    const rowsOk = expectedAfter.every((d) => {
      const row = verified.grants.find((g) => g.scope === d.scope);
      return !!row && (JSON.stringify(row.permissions) === JSON.stringify(d.permissions) ||
        row.revision > (receipt.revision as number));
    });
    const superseded = verified.revision > (receipt.revision as number);
    const canonicalAfter = await this.resolveEffectiveScopes(projectId, input.identityId);
    const enforcedAfter = canonicalAfter ?? await this.legacyEffectiveScopes(projectId, input.identityId);
    // Diff desired against what the identity exercised before (canonical
    // rows, or the legacy scopes when no canonical rows existed yet) so the
    // auth-consistency check proves added permissions are live and removed
    // permissions are really gone — including the legacy fallback.
    const legacyBefore = receiptBefore.length === 0 ? await this.legacyEffectiveScopes(projectId, input.identityId) : [];
    const beforeMap = new Map(receiptBefore.map((g) => [g.scope, g.permissions] as const));
    if (receiptBefore.length === 0 && legacyBefore.length) beforeMap.set(projectId, legacyBefore);
    const addedPerms = new Set<string>();
    const removedPerms = new Set<string>();
    for (const d of expectedAfter) {
      const priorPerms = beforeMap.get(d.scope) ?? [];
      for (const p of d.permissions) if (!priorPerms.includes(p)) addedPerms.add(p);
      for (const p of priorPerms) if (!d.permissions.includes(p)) removedPerms.add(p);
    }
    const authOk = superseded || (
      [...addedPerms].every((p) => enforcedAfter.includes(p)) &&
      ![...removedPerms].some((p) => enforcedAfter.includes(p))
    );
    const effectiveVerified = rowsOk && authOk;
    receipt.effective_verified = effectiveVerified;
    receipt.revision_observed = verified.revision;
    receipt.outcome = effectiveVerified ? 'applied' : 'unchanged';
    if (!effectiveVerified) {
      receipt.next_action = 'Committed state does not match the requested change; inspect access_get before retrying';
    }
    // Persist the verified outcome on the stored receipt.
    await this.db.execute(
      `UPDATE access_receipts SET receipt = ? WHERE actor_id = ? AND request_id = ?`,
      [JSON.stringify(receipt), actor.endpointId, input.requestId],
    );
    return receipt;
  }

  async accessSet(
    actor: AuthPrincipal,
    input: {
      identityId: string;
      grants: Array<{ scope: string; permissions: string[] }>;
      mode?: 'exact' | 'additive';
      requestId: string;
      expectedRevision?: number;
    },
  ): Promise<Record<string, unknown>> {
    return this.applyAccessChange(actor, 'access_set', input);
  }

  async accessRevoke(
    actor: AuthPrincipal,
    input: { identityId: string; scope?: string; requestId: string; expectedRevision?: number },
  ): Promise<Record<string, unknown>> {
    return this.applyAccessChange(actor, 'access_revoke', input);
  }

  /**
   * ACCESS-001-SWB-R1: validate that an identity is a legal steward/target
   * for owner consent. Admin identities are never eligible.
   */
  async ownerBindingTarget(projectId: string, identityId: string): Promise<void> {
    const target = await this.db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = ? AND project_id = ?`,
      [identityId, projectId]
    );
    if (!target) {
      throw new SwitchboardError('NOT_FOUND', `Identity '${identityId}' not found in project`);
    }
    if (target.role === 'admin') {
      throw new SwitchboardError('FORBIDDEN', 'Steward consent cannot be granted to an administrator identity');
    }
  }

  /**
   * ACCESS-001-SWB-R1: record owner consent through the OWNER-VERIFIED
   * consent surface (the OAuth authorize endpoint, owner passphrase). This
   * is the supported bootstrap path for steward authority when no live
   * admin credential exists: the same owner verification that approves an
   * OAuth binding may grant or withdraw the separate steward management
   * consent. It is deliberately NOT reachable through conversational access
   * operations, never touches credentials, tokens or admin identities, and
   * preserves the admin-credential route in approveStewardConsent.
   */
  async applyOwnerConsent(
    projectId: string,
    identityId: string,
    action: 'grant' | 'withdraw',
    requestId: string,
  ): Promise<Record<string, unknown>> {
    await this.ownerBindingTarget(projectId, identityId);
    if (action === 'grant') {
      await this.db.execute(
        `INSERT INTO access_bindings (project_id, endpoint_id, consent_status, consented_by, request_id, created_at)
        VALUES (?, ?, 'consented', 'owner-consent', ?, ?)
        ON CONFLICT(project_id, endpoint_id)
        DO UPDATE SET consent_status = 'consented', consented_by = 'owner-consent',
                      request_id = excluded.request_id, created_at = excluded.created_at`,
        [projectId, identityId, requestId, Date.now()]
      );
    } else {
      // Withdrawing steward consent clears ONLY the consent columns. Deleting
      // the row would also erase the INDEPENDENT enrolment election stored on
      // it, silently revoking a different owner decision (defect 2's
      // preservation requirement), so the row is kept and downgraded.
      await this.db.execute(
        `UPDATE access_bindings
            SET consent_status = 'none', consented_by = 'owner-withdrawn', request_id = ?
          WHERE project_id = ? AND endpoint_id = ?`,
        [requestId, projectId, identityId]
      );
    }
    return {
      identity_id: identityId,
      consent_status: action === 'grant' ? 'consented' : 'withdrawn',
      consented_by: 'owner-consent',
    };
  }

  /** Authoritative read of one identity's current access state. */
  async accessGet(actor: AuthPrincipal, identityId: string): Promise<Record<string, unknown>> {
    if (!identityId || typeof identityId !== 'string') {
      throw new SwitchboardError('INVALID_INPUT', 'identity_id is required');
    }
    const state = await this.readAccessState(actor.projectId, identityId);
    if (!state.endpoint) {
      throw new SwitchboardError('NOT_FOUND', `Identity '${identityId}' not found in project '${actor.projectId}'`);
    }
    const canonicalScopes = await this.resolveEffectiveScopes(actor.projectId, identityId);
    let effectiveScopes = canonicalScopes;
    let source = canonicalScopes === null ? 'legacy_credential_scopes' : 'canonical_grants';
    if (effectiveScopes === null) {
      // Legacy path: report the union of ACTIVE, UNEXPIRED credential scopes
      // so access_get is truthful before any canonical grant exists.
      // ACCESS-001-SWB-R1: expired credentials no longer count as access.
      effectiveScopes = await this.legacyEffectiveScopes(actor.projectId, identityId);
    }
    // ACCESS-001-SWB-R1: lifecycle parity — a suspended or retired identity
    // has no effective access no matter what its grants or credentials say,
    // matching what authentication actually enforces.
    if (state.lifecycleState === 'suspended' || state.lifecycleState === 'retired') {
      effectiveScopes = [];
      source = `lifecycle_${state.lifecycleState}`;
    }
    return {
      identity_id: identityId,
      provider: 'switchboard',
      project_id: actor.projectId,
      role: state.endpoint.role,
      grants: state.grants.map((g) => ({ scope: g.scope, permissions: g.permissions })),
      revision: state.revision,
      effective_scopes: effectiveScopes,
      source,
      binding_status: state.bindingStatus,
      lifecycle_state: state.lifecycleState,
      steward_consent: state.stewardConsent === 'consented' ? 'consented' : 'none',
      enrol_election: state.enrolElection === 'elected' ? 'elected' : 'none',
    };
  }

  /** Bounded listing; no token material or hashes, ever. */
  async accessList(actor: AuthPrincipal, identityId?: string): Promise<Record<string, unknown>> {
    if (identityId) return { identities: [await this.accessGet(actor, identityId)] };
    const endpoints = await this.db.query<{ id: string; role: string }>(
      `SELECT id, role FROM endpoints WHERE project_id = ? ORDER BY id LIMIT 200`,
      [actor.projectId]
    );
    const identities: Record<string, unknown>[] = [];
    for (const e of endpoints) {
      const state = await this.readAccessState(actor.projectId, e.id);
      const canonicalScopes = await this.resolveEffectiveScopes(actor.projectId, e.id);
      let effectiveScopes = canonicalScopes;
      let source = canonicalScopes === null ? 'legacy_credential_scopes' : 'canonical_grants';
      if (effectiveScopes === null) effectiveScopes = await this.legacyEffectiveScopes(actor.projectId, e.id);
      // ACCESS-001-SWB-R1: lifecycle parity for the list surface too.
      if (state.lifecycleState === 'suspended' || state.lifecycleState === 'retired') {
        effectiveScopes = [];
        source = `lifecycle_${state.lifecycleState}`;
      }
      identities.push({
        identity_id: e.id,
        provider: 'switchboard',
        role: e.role,
        grants: state.grants.map((g) => ({ scope: g.scope, permissions: g.permissions })),
        revision: state.revision,
        effective_scopes: effectiveScopes,
        source,
        binding_status: state.bindingStatus,
        lifecycle_state: state.lifecycleState,
        steward_consent: state.stewardConsent === 'consented' ? 'consented' : 'none',
        enrol_election: state.enrolElection === 'elected' ? 'elected' : 'none',
      });
    }
    return { identities, bounded: endpoints.length >= 200 };
  }
}