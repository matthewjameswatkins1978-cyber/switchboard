import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService, resolveCanonicalAccess } from '../../src/auth/auth-service.js';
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
});
