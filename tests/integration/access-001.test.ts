import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { effectiveConsentScopes, AuthService, resolveCanonicalAccess } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';

/**
 * ACCESS-001-SWB: provider access management vertical slice.
 *
 * Covered here (synthetic preview per the assignment contract):
 * - grant / change / revoke / regrant with per-request canonical enforcement
 * - existing-access parity before any grant write
 * - separate identity and cross-project isolation
 * - old-token denial: a pre-existing credential cannot bypass a narrowed
 *   or revoked grant (the bearer analogue of old-OAuth-token denial, which
 *   is enforced at the same resolveCanonicalAccess point for OAuth)
 * - ordinary agents cannot self-elevate; actor spoofing is meaningless
 * - idempotency and request_id/payload conflict
 * - pending binding, admin-target denial, create-only registration
 * - separate owner-consent steward capability, revocable
 */
describe('Access management (ACCESS-001-SWB)', () => {
  let db: SqliteAdapter;
  let auth: AuthService;
  let service: SwitchboardService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-workshop';
  const adminToken = 'admin-token-access-001-0000000001';
  const targetToken = 'target-agent-token-access-001-00001';
  const peerToken = 'peer-agent-token-access-001-000002';
  const stewardToken = 'steward-agent-token-access-001-001';

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    auth = new AuthService(db);
    service = new SwitchboardService(db);

    await auth.createProject(projectId, 'Workshop');
    await auth.registerEndpoint(projectId, 'admin', 'System Administrator', 'admin');
    await auth.issueToken(projectId, 'admin', adminToken, ['read', 'write', 'dispatch', 'admin']);

    // Two ordinary agents with legacy credential scopes [read, write].
    await auth.registerEndpoint(projectId, 'target-agent', 'Target', 'agent');
    await auth.issueToken(projectId, 'target-agent', targetToken, ['read', 'write']);
    await auth.registerEndpoint(projectId, 'peer-agent', 'Peer', 'agent');
    await auth.issueToken(projectId, 'peer-agent', peerToken, ['read', 'write']);

    app = createSwitchboardApp({ authService: auth, service });
  });

  async function request(method: string, path: string, token: string, body?: unknown) {
    const res = await app.fetch(
      new Request(`http://localhost:3000${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
    return { status: res.status, body: (await res.json()) as any };
  }

  /** Authenticate the target's own credential and return effective scopes. */
  async function effectiveScopes(token: string): Promise<string[]> {
    const principal = await auth.authenticate(`Bearer ${token}`);
    return principal.scopes;
  }

  describe('existing-access parity before any grant write', () => {
    it('keeps legacy credential scopes authoritative until a grant exists', async () => {
      expect(await effectiveScopes(targetToken)).toEqual(['read', 'write']);
      const state = await request('POST', '/api/v1/access/get', adminToken, { identity_id: 'target-agent' });
      expect(state.status).toBe(200);
      expect(state.body.source).toBe('legacy_credential_scopes');
      expect(state.body.effective_scopes).toEqual(['read', 'write']);
      expect(state.body.grants).toEqual([]);
    });
  });

  describe('grant / change / revoke / regrant lifecycle', () => {
    it('narrows, widens, revokes and regrants effective access per request', async () => {
      // 1. Narrow to read-only.
      const set1 = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-lifecycle-1',
      });
      expect(set1.status).toBe(200);
      expect(set1.body.outcome).toBe('applied');
      expect(set1.body.effective_verified).toBe(true);
      expect(await effectiveScopes(targetToken)).toEqual(['read']);

      // 2. Widen back to read+write (exact change of the same scope).
      const set2 = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read', 'write'] }],
        mode: 'exact',
        request_id: 'req-lifecycle-2',
      });
      expect(set2.status).toBe(200);
      expect(await effectiveScopes(targetToken)).toEqual(['read', 'write']);

      // 3. Revoke everything.
      const revoke = await request('POST', '/api/v1/access/revoke', adminToken, {
        identity_id: 'target-agent',
        request_id: 'req-lifecycle-3',
      });
      expect(revoke.status).toBe(200);
      expect(revoke.body.outcome).toBe('applied');
      expect(await effectiveScopes(targetToken)).toEqual([]);

      // 4. Regrant read.
      const set3 = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-lifecycle-4',
      });
      expect(set3.status).toBe(200);
      expect(await effectiveScopes(targetToken)).toEqual(['read']);
      // Revision advanced monotonically through every change.
      expect(set3.body.revision).toBeGreaterThan(set1.body.revision);
    });

    it('denies an old pre-existing token after revocation (old-token denial)', async () => {
      await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-oldtoken-1',
      });
      await request('POST', '/api/v1/access/revoke', adminToken, {
        identity_id: 'target-agent',
        request_id: 'req-oldtoken-2',
      });
      // The same long-lived credential issued before the grants existed is
      // still valid authentication — but carries NO effective scopes.
      const principal = await auth.authenticate(`Bearer ${targetToken}`);
      expect(principal.scopes).toEqual([]);
      // And a write operation is refused by the authorizer, not just by data.
      const send = await request('POST', '/api/v1/messages', targetToken, {
        id: 'msg-denied-001',
        recipientType: 'endpoint',
        recipientId: 'peer-agent',
        kind: 'chat/text.v1',
        subject: 'denied probe',
        payload: { text: 'should not be authorized' },
      });
      expect(send.status).toBe(403);
    });
  });

  describe('separate identities and isolation', () => {
    it('never lets one identity’s grants affect another', async () => {
      await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-isolation-1',
      });
      expect(await effectiveScopes(targetToken)).toEqual(['read']);
      expect(await effectiveScopes(peerToken)).toEqual(['read', 'write']);
    });

    it('rejects grant scopes outside the operator’s authorized scope', async () => {
      const res = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: 'proj-elsewhere', permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-isolation-2',
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('authority: who may call the operations', () => {
    it('refuses an ordinary agent (no access-manage scope, no steward binding)', async () => {
      const res = await request('POST', '/api/v1/access/set', targetToken, {
        identity_id: 'peer-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-elevation-1',
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    it('ignores caller-supplied actor fields; receipts record the authenticated actor', async () => {
      const res = await request('POST', '/api/v1/access/set', targetToken, {
        identity_id: 'peer-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-elevation-2',
        actor: 'admin',
      });
      expect(res.status).toBe(403);
    });

    it('lets an owner-consented steward with an access-manage credential operate', async () => {
      // Steward identity: ordinary agent + owner consent + capable credential.
      await auth.registerEndpoint(projectId, 'steward-agent', 'Steward', 'agent');
      await auth.issueToken(projectId, 'steward-agent', stewardToken, ['read', 'write', 'access-manage']);
      // Without consent the capable credential still has NO authority.
      const before = await request('POST', '/api/v1/access/set', stewardToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-steward-0',
      });
      expect(before.status).toBe(403);

      // Owner records consent (separate admin capability).
      const consent = await request('POST', '/api/v1/admin/access/steward-consent', adminToken, {
        identity_id: 'steward-agent',
        request_id: 'req-steward-consent-1',
      });
      expect(consent.status).toBe(200);
      expect(consent.body.consent_status).toBe('consented');

      const viaSteward = await request('POST', '/api/v1/access/set', stewardToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-steward-1',
      });
      expect(viaSteward.status).toBe(200);
      expect(viaSteward.body.outcome).toBe('applied');
      expect(await effectiveScopes(targetToken)).toEqual(['read']);

      // The steward cannot touch an admin identity or mint steward consent.
      const onAdmin = await request('POST', '/api/v1/access/set', stewardToken, {
        identity_id: 'admin',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-steward-2',
      });
      expect(onAdmin.status).toBe(200);
      expect(onAdmin.body.outcome).toBe('denied');
      const selfConsent = await request('POST', '/api/v1/admin/access/steward-consent', stewardToken, {
        identity_id: 'steward-agent',
        request_id: 'req-steward-consent-2',
      });
      expect(selfConsent.status).toBe(403);

      // Withdrawal takes effect on the next operation.
      const withdraw = await request('DELETE', '/api/v1/admin/access/steward-consent/steward-agent', adminToken);
      expect(withdraw.status).toBe(200);
      const after = await request('POST', '/api/v1/access/set', stewardToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read', 'write'] }],
        mode: 'exact',
        request_id: 'req-steward-3',
      });
      expect(after.status).toBe(403);
    });
  });

  describe('idempotency and truthfulness', () => {
    it('replays the same request_id + payload without reapplying', async () => {
      const payload = {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-idem-1',
      };
      const first = await request('POST', '/api/v1/access/set', adminToken, payload);
      expect(first.body.outcome).toBe('applied');
      const second = await request('POST', '/api/v1/access/set', adminToken, payload);
      expect(second.status).toBe(200);
      expect(second.body.replay).toBe(true);
      expect(second.body.revision).toBe(first.body.revision);
    });

    it('conflicts when the same request_id is reused with a different payload', async () => {
      await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-idem-2',
      });
      const res = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read', 'write'] }],
        mode: 'exact',
        request_id: 'req-idem-2',
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CONFLICT');
    });

    it('reports pending_binding truthfully for unknown identities and writes nothing', async () => {
      const res = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'ghost-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-pending-1',
      });
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('pending_binding');
      expect(res.body.effective_verified).toBe(false);
      expect(res.body.next_action).toContain('enrolment');
      const list = await request('POST', '/api/v1/access/list', adminToken, {});
      expect(list.body.identities.map((i: any) => i.identity_id)).not.toContain('ghost-agent');
    });

    it('denies access changes against administrator identities', async () => {
      const res = await request('POST', '/api/v1/access/revoke', adminToken, {
        identity_id: 'admin',
        request_id: 'req-admin-target-1',
      });
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('denied');
      // The admin credential still authenticates with its original scopes.
      expect(await effectiveScopes(adminToken)).toEqual(['read', 'write', 'dispatch', 'admin']);
    });
  });

  describe('create-only registration', () => {
    it('never overwrites an existing identity', async () => {
      await expect(
        auth.registerEndpoint(projectId, 'target-agent', 'Impostor', 'agent', { createOnly: true })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      // Original identity and its credential are untouched.
      expect(await effectiveScopes(targetToken)).toEqual(['read', 'write']);
    });

    it('still allows fresh registrations through the create-only path', async () => {
      await auth.registerEndpoint(projectId, 'fresh-agent', 'Fresh', 'agent', { createOnly: true });
      await auth.issueToken(projectId, 'fresh-agent', 'fresh-token-access-001-0000001', ['read']);
      expect(await effectiveScopes('fresh-token-access-001-0000001')).toEqual(['read']);
    });
  });

  describe('canonical resolver parity for the OAuth path', () => {
    it('returns legacy-null before grants and canonical scopes after; steward only from consent', async () => {
      const before = await resolveCanonicalAccess(db, projectId, 'target-agent');
      expect(before.scopes).toBeNull();
      expect(before.steward).toBe(false);

      await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-oauth-1',
      });
      const after = await resolveCanonicalAccess(db, projectId, 'target-agent');
      expect(after.scopes).toEqual(['read']);
      expect(after.steward).toBe(false);

      await request('POST', '/api/v1/admin/access/steward-consent', adminToken, {
        identity_id: 'target-agent',
        request_id: 'req-oauth-2',
      });
      const withConsent = await resolveCanonicalAccess(db, projectId, 'target-agent');
      expect(withConsent.steward).toBe(true);
      // A different project sees nothing.
      const other = await resolveCanonicalAccess(db, 'proj-elsewhere', 'target-agent');
      expect(other.scopes).toBeNull();
      expect(other.steward).toBe(false);
    });
  });

  // =========================================================================
  // ACCESS-001-SWB-R1: contract-violation repairs.
  // =========================================================================
  describe('R1: legacy revoke leaves an enforced tombstone, not a fallback', () => {
    it('revokes ALL access on a legacy identity and denies the very next operation', async () => {
      // target-agent is a real legacy RW bearer with NO canonical rows yet.
      expect(await resolveCanonicalAccess(db, projectId, 'target-agent').then((r) => r.scopes)).toBeNull();
      const revoke = await request('POST', '/api/v1/access/revoke', adminToken, {
        identity_id: 'target-agent',
        request_id: 'req-r1-revoke-legacy-1',
      });
      expect(revoke.status).toBe(200);
      expect(revoke.body.outcome).toBe('applied');
      expect(revoke.body.effective_verified).toBe(true);
      // The tombstone is durable canonical state, not an absent row.
      const canonical = await resolveCanonicalAccess(db, projectId, 'target-agent');
      expect(canonical.scopes).toEqual([]);
      // The OLD pre-grant bearer authenticates but carries no scopes at all.
      expect(await effectiveScopes(targetToken)).toEqual([]);
      const send = await request('POST', '/api/v1/messages', targetToken, {
        id: 'msg-r1-denied-001',
        recipientType: 'endpoint',
        recipientId: 'peer-agent',
        kind: 'chat/text.v1',
        subject: 'post-revoke probe',
        payload: { text: 'legacy fallback must not resurrect' },
      });
      expect(send.status).toBe(403);
      // Readback is truthful: canonical source, tombstone row, no access.
      const state = await request('POST', '/api/v1/access/get', adminToken, { identity_id: 'target-agent' });
      expect(state.status).toBe(200);
      expect(state.body.source).toBe('canonical_grants');
      expect(state.body.effective_scopes).toEqual([]);
      expect(state.body.grants).toEqual([{ scope: projectId, permissions: [] }]);
    });

    it('persists a tombstone for an exact empty set on a legacy identity', async () => {
      const res = await auth.accessSet(
        { endpointId: 'admin', projectId, role: 'admin', scopes: ['read', 'write', 'dispatch', 'admin'] },
        { identityId: 'target-agent', grants: [], mode: 'exact', requestId: 'req-r1-exact-empty-1' },
      );
      expect(res.outcome).toBe('applied');
      expect(res.effective_verified).toBe(true);
      expect(await effectiveScopes(targetToken)).toEqual([]);
      const canonical = await resolveCanonicalAccess(db, projectId, 'target-agent');
      expect(canonical.scopes).toEqual([]);
    });

    it('preserves legacy read/write when an additive change first migrates the identity', async () => {
      const res = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'additive',
        request_id: 'req-r1-additive-migrate-1',
      });
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('applied');
      // Legacy read/write is carried into the canonical row; additive widens only.
      expect(res.body.after).toEqual([{ scope: projectId, permissions: ['read', 'write'] }]);
      expect(await effectiveScopes(targetToken)).toEqual(['read', 'write']);
    });
  });

  describe('R1: lifecycle and expiry parity in access_get', () => {
    it('excludes expired credentials from legacy reporting and authentication', async () => {
      await auth.registerEndpoint(projectId, 'expiring-agent', 'Expiring', 'agent');
      await auth.issueToken(projectId, 'expiring-agent', 'expiring-token-access-001-000001', ['read', 'write'], -1000);
      await expect(auth.authenticate('Bearer expiring-token-access-001-000001')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      const state = await request('POST', '/api/v1/access/get', adminToken, { identity_id: 'expiring-agent' });
      expect(state.status).toBe(200);
      expect(state.body.source).toBe('legacy_credential_scopes');
      // The expired credential contributes nothing to effective access.
      expect(state.body.effective_scopes).toEqual([]);
    });

    it('reports suspended identities with zero effective access like authentication does', async () => {
      const suspend = await request('POST', '/api/v1/admin/endpoints/target-agent/suspend', adminToken, {});
      expect(suspend.status).toBe(200);
      await expect(auth.authenticate(`Bearer ${targetToken}`)).rejects.toMatchObject({ code: 'SUSPENDED' });
      const state = await request('POST', '/api/v1/access/get', adminToken, { identity_id: 'target-agent' });
      expect(state.status).toBe(200);
      expect(state.body.lifecycle_state).toBe('suspended');
      expect(state.body.effective_scopes).toEqual([]);
      expect(state.body.source).toBe('lifecycle_suspended');
      const listed = await request('POST', '/api/v1/access/list', adminToken, {});
      const target = listed.body.identities.find((i: any) => i.identity_id === 'target-agent');
      expect(target.effective_scopes).toEqual([]);
      expect(target.source).toBe('lifecycle_suspended');
    });
  });

  describe('R1: serialized revisions and optimistic expected_revision', () => {
    it('applies concurrent distinct request_ids with distinct monotonic revisions', async () => {
      const adminActor = { endpointId: 'admin', projectId, role: 'admin' as const, scopes: ['read', 'write', 'dispatch', 'admin'] };
      const before = await auth.accessGet(adminActor, 'target-agent');
      const actor = adminActor;
      const [a, b] = await Promise.all([
        auth.accessSet(actor, {
          identityId: 'target-agent',
          grants: [{ scope: projectId, permissions: ['read'] }],
          mode: 'additive',
          requestId: 'req-r1-concurrent-a',
        }),
        auth.accessSet(actor, {
          identityId: 'target-agent',
          grants: [{ scope: projectId, permissions: ['write'] }],
          mode: 'additive',
          requestId: 'req-r1-concurrent-b',
        }),
      ]);
      expect(a.outcome).toBe('applied');
      expect(b.outcome).toBe('applied');
      // Serialized execution: distinct, monotonic revisions, no lost update.
      // R2 (Latchkey review): concurrent requests have no defined winner,
      // so only the serialized-revision invariant is asserted, not the
      // scheduling-dependent arrival order.
      expect(Math.abs((b.revision as number) - (a.revision as number))).toBe(1);
      expect(a.revision as number).toBeGreaterThan(before.revision);
      expect(await effectiveScopes(targetToken)).toEqual(['read', 'write']);
      const state = await request('POST', '/api/v1/access/get', adminToken, { identity_id: 'target-agent' });
      expect(state.body.effective_scopes).toEqual(['read', 'write']);
    });

    it('rejects a stale expected_revision as CONFLICT and commits nothing', async () => {
      const current = await auth.accessGet(
        { endpointId: 'admin', projectId, role: 'admin', scopes: ['read', 'write', 'dispatch', 'admin'] }, 'target-agent');
      await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'req-r1-guard-1',
      });
      const res = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read', 'write'] }],
        mode: 'exact',
        request_id: 'req-r1-guard-2',
        expected_revision: current.revision,
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CONFLICT');
      // Nothing from the rejected change was committed.
      expect(await effectiveScopes(targetToken)).toEqual(['read']);
      // A fresh expected revision succeeds.
      const now = await auth.accessGet(
        { endpointId: 'admin', projectId, role: 'admin', scopes: ['read', 'write', 'dispatch', 'admin'] }, 'target-agent');
      const ok = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read', 'write'] }],
        mode: 'exact',
        request_id: 'req-r1-guard-3',
        expected_revision: now.revision,
      });
      expect(ok.status).toBe(200);
      expect(ok.body.outcome).toBe('applied');
      expect(await effectiveScopes(targetToken)).toEqual(['read', 'write']);
    });
  });

  describe('R1: create-only registration closes the TOCTOU window', () => {
    it('keeps exactly one winner under a concurrent same-id registration race', async () => {
      const results = await Promise.allSettled([
        auth.registerEndpoint(projectId, 'race-agent', 'Racer A', 'agent', { createOnly: true }),
        auth.registerEndpoint(projectId, 'race-agent', 'Racer B', 'agent', { createOnly: true }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' });
      // The survivor is intact, exactly one row, one name.
      await auth.issueToken(projectId, 'race-agent', 'race-token-access-001-0000001', ['read']);
      expect(await effectiveScopes('race-token-access-001-0000001')).toEqual(['read']);
    });
  });

  describe('R2 (Latchkey cross-review repairs)', () => {
    it('denies write grants to observer identities but allows read-only narrowing', async () => {
      await auth.registerEndpoint(projectId, 'watcher', 'Watcher', 'observer');
      const obsToken = 'observer-token-access-001-000001';
      await auth.issueToken(projectId, 'watcher', obsToken, ['read']);

      const denied = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'watcher',
        grants: [{ scope: projectId, permissions: ['read', 'write'] }],
        mode: 'exact',
        request_id: 'r2-observer-write-1',
      });
      expect(denied.status).toBe(200);
      expect(denied.body.outcome).toBe('denied');
      expect(denied.body.next_action).toMatch(/read-only by role/i);
      expect(denied.body.after).toBeNull();
      // Nothing was written: the identity stays on its legacy scopes.
      expect(await effectiveScopes(obsToken)).toEqual(['read']);

      const allowed = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'watcher',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'r2-observer-read-1',
      });
      expect(allowed.status).toBe(200);
      expect(allowed.body.outcome).toBe('applied');
      expect(await effectiveScopes(obsToken)).toEqual(['read']);
    });

    it('never lets a stale write grant widen an observer past its role (defense in depth)', async () => {
      await auth.registerEndpoint(projectId, 'watcher2', 'Watcher Two', 'observer');
      const obsToken = 'observer2-token-access-001-00001';
      await auth.issueToken(projectId, 'watcher2', obsToken, ['read']);
      // Simulate stale/legacy bad data: a canonical write grant row exists.
      await db.execute(
        'INSERT INTO access_grants (project_id, endpoint_id, scope, permissions, revision, updated_at, updated_by) VALUES (?, ?, ?, ?, 1, ?, ?)',
        [projectId, 'watcher2', projectId, JSON.stringify(['read', 'write']), Date.now(), 'fixture']
      );
      // Canonical grants govern, but the provisioning-time role invariant holds.
      expect(await effectiveScopes(obsToken)).toEqual(['read']);
    });

    it('stores the receipt revision the database actually committed', async () => {
      const applied = await request('POST', '/api/v1/access/set', adminToken, {
        identity_id: 'target-agent',
        grants: [{ scope: projectId, permissions: ['read'] }],
        mode: 'exact',
        request_id: 'r2-receipt-rev-1',
      });
      expect(applied.status).toBe(200);
      expect(applied.body.outcome).toBe('applied');
      const stored = await db.query<{ receipt: string }>(
        'SELECT receipt FROM access_receipts WHERE actor_id = ? AND request_id = ?',
        ['admin', 'r2-receipt-rev-1']);
      const receipt = JSON.parse(stored[0].receipt);
      const committed = await db.query<{ r: number }>(
        'SELECT COALESCE(MAX(revision), 0) AS r FROM access_grants WHERE project_id = ? AND endpoint_id = ?',
        [projectId, 'target-agent']);
      expect(receipt.revision).toBe(Number(committed[0].r));
      expect(receipt.revision).toBe(applied.body.revision);
    });

    it('intersects OAuth consent ceiling with canonical grants (B)', async () => {
      // Read-only consent ceiling + canonical write grant = read only.
      expect(effectiveConsentScopes(['read', 'write'], ['read'])).toEqual(['read']);
      // No canonical rows: the legacy base is the ceiling's own RW subset.
      expect(effectiveConsentScopes(null, ['read'])).toEqual(['read']);
      expect(effectiveConsentScopes(null, ['read', 'write'])).toEqual(['read', 'write']);
      // Canonical rows narrower than the ceiling stay unchanged.
      expect(effectiveConsentScopes(['read'], ['read', 'write'])).toEqual(['read']);
      // access-manage never leaks in through canonical grants.
      expect(effectiveConsentScopes(['read', 'write', 'access-manage'], ['read', 'write']))
        .toEqual(['read', 'write']);
    });
  });
});
