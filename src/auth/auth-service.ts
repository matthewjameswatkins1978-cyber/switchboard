import type { DatabaseSession } from '../db/database.js';
import type { AuthPrincipal, EndpointRole } from '../core/types.js';
import { SwitchboardError } from '../core/errors.js';

export async function sha256(text: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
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

    let scopes: string[] = [];
    try {
      scopes = JSON.parse(row.scopes);
    } catch {
      scopes = row.scopes.split(',').map((s) => s.trim()).filter(Boolean);
    }

    return {
      endpointId: row.endpoint_id,
      projectId: row.project_id,
      scopes,
      role: row.role ?? 'agent',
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
    role: EndpointRole = 'agent'
  ): Promise<void> {
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      // Ensure project exists
      await tx.execute(
        `INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?, ?, ?)`,
        [projectId, projectId, now]
      );
      // Insert endpoint
      await tx.execute(
        `INSERT INTO endpoints (id, project_id, name, role, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = excluded.role`,
        [endpointId, projectId, name, role, now]
      );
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
    projectId: string,
    endpointId: string,
    name: string,
    rawToken: string
  ): Promise<{ endpointId: string; projectId: string; role: 'agent'; scopes: string[]; status: 'enrolled' | 'replayed' }> {
    // Pi endpoint namespace (SWB-ENROL-001): the enroller may only mint
    // identities under the reserved 'pi-' prefix in its own project.
    if (!/^pi-[a-zA-Z0-9_\-.:]+$/.test(endpointId)) {
      throw new SwitchboardError(
        'INVALID_INPUT',
        `Endpoint id '${endpointId}' is outside the 'pi-' enrolment namespace`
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
        const outcome = await classify(tx);
        if (outcome === 'replayed') return 'replayed';
        await tx.execute(
          `INSERT INTO endpoints (id, project_id, name, role, created_at)
           VALUES (?, ?, ?, 'agent', ?)`,
          [endpointId, projectId, name, now]
        );
        await tx.execute(
          `INSERT INTO endpoint_status
           (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
           VALUES (?, ?, 'available', 'Enrolled by machine enroller', 1, ?, ?, ?)`,
          [endpointId, projectId, now, now, endpointId]
        );
        await tx.execute(
          `INSERT INTO credentials (token_hash, endpoint_id, project_id, scopes, expires_at, revoked, created_at)
           VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          [tokenHash, endpointId, projectId, JSON.stringify(scopes), now]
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
}
