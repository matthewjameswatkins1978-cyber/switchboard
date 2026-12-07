import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';
import { createSimulatedD1 } from '../support/simulated-d1.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService, resolveEnrolAuthority } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import type { DatabaseSession } from '../../src/db/database.js';

/**
 * SWB-ENROL-002-R1 (bootstrap repair after Lucy's source review of a5999e3).
 *
 * The election exists so unattended enrolment does not require the interactive
 * admin credential. a5999e3 still gated RECORDING the election on
 * `role === 'admin' && scopes.includes('admin')`, which is circular whenever
 * that credential is unusable. This suite proves the separate election is also
 * recordable through the existing owner-verified approval surface, with the
 * same durable effect and the same separations:
 *
 *  - owner election authorises enrolment; steward consent alone never does;
 *  - recording or withdrawing an election never rewrites consent bookkeeping;
 *  - authority comes from the authenticated credential only, so an election for
 *    another identity, or an identity claimed in the request body, authorises
 *    nothing;
 *  - withdrawal takes effect on the very next request, and nothing expires;
 *  - a fresh service instance still sees the election (durable state, not
 *    in-memory authority).
 *
 * Both storage profiles are exercised against a real persisted database.
 */
describe.each([
  { profile: 'sqlite', createSession: (): DatabaseSession => new SqliteAdapter(':memory:') },
  { profile: 'd1-double', createSession: (): DatabaseSession => new D1Adapter(createSimulatedD1()) },
])('owner-verified enrolment election SWB-ENROL-002-R1: $profile', ({ createSession }) => {
  let db: DatabaseSession;
  let auth: AuthService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-workshop';
  const enrolleeToken = 'owner-elected-enroller-token-0123';
  const plainToken = 'ordinary-agent-token-0123456789';

  beforeEach(async () => {
    db = createSession();
    await initializeSchema(db);
    auth = new AuthService(db);
    app = createSwitchboardApp({ authService: auth, service: new SwitchboardService(db) });

    await auth.createProject(projectId, 'Workshop');
    await auth.registerEndpoint(projectId, 'admin', 'Owner', 'admin');
    await auth.registerEndpoint(projectId, 'pi-enrollee', 'Designated Machine Enroller', 'agent');
    await auth.issueToken(projectId, 'pi-enrollee', enrolleeToken, ['read', 'write']);
    await auth.registerEndpoint(projectId, 'plain-agent', 'Ordinary Agent', 'agent');
    await auth.issueToken(projectId, 'plain-agent', plainToken, ['read', 'write']);
  });

  async function request(method: string, path: string, token: string, body?: unknown) {
    const res = await app.fetch(
      new Request(`http://localhost:3000${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
    const text = await res.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  }

  const enrolAs = (token: string, id: string, newToken: string) =>
    request('POST', '/api/v1/enrol', token, { id, name: id, token: newToken });

  it('records owner election without an admin credential, then the elected endpoint enrols a usable identity', async () => {
    // No admin credential is presented anywhere in this test.
    const elected = await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-1');
    expect(elected).toMatchObject({
      identity_id: 'pi-enrollee',
      enrol_election: 'elected',
      elected_by: 'owner-consent',
      steward_consent: 'none',
      authorised_by: 'owner-verified-consent-screen',
    });

    // The enroller keeps exactly the scopes it was issued: no implicit 'enroll'.
    expect((await auth.authenticate(enrolleeToken)).scopes).toEqual(['read', 'write']);

    const newToken = 'freshly-enrolled-agent-token-01';
    const enrol = await enrolAs(enrolleeToken, 'pi-fresh-agent-1', newToken);
    expect(enrol.status).toBe(201);
    expect(enrol.body).toMatchObject({ status: 'enrolled', endpointId: 'pi-fresh-agent-1' });

    // The fresh identity is genuinely usable: it authenticates, and exchanges a
    // message with an unrelated, unique recipient.
    const principal = await auth.authenticate(newToken);
    expect(principal.endpointId).toBe('pi-fresh-agent-1');
    expect(principal.scopes).toEqual(['read', 'write']);
    const sent = await request('POST', '/api/v1/messages', newToken, {
      id: 'owner-election-proof-msg-1',
      recipientType: 'endpoint',
      recipientId: 'plain-agent',
      kind: 'proof/election.v1',
      subject: 'Elected enroller proof',
      payload: { ok: true },
      priority: 'normal',
    });
    expect(sent.status).toBe(201);
    const inbox = await request('GET', '/api/v1/inbox', plainToken);
    expect(inbox.status).toBe(200);
    expect(JSON.stringify(inbox.body)).toContain('owner-election-proof-msg-1');
  });

  it('steward consent alone is never enrolment authority', async () => {
    await auth.applyOwnerConsent(projectId, 'plain-agent', 'grant', 'owner-consent-req-1');
    const state = await auth.applyOwnerElection(projectId, 'plain-agent', 'withdraw', 'owner-req-noop-1');
    expect(state.steward_consent).toBe('consented');
    expect(state.enrol_election).toBe('none');

    const denied = await enrolAs(plainToken, 'pi-smuggled-agent', 'smuggled-agent-token-012345');
    expect(denied.status).toBe(403);
    const none = await db.queryFirst<{ id: string }>(
      `SELECT id FROM endpoints WHERE id = 'pi-smuggled-agent'`
    );
    expect(none).toBeNull();
  });

  it('election never rewrites steward consent and withdrawal leaves consent intact', async () => {
    await auth.applyOwnerConsent(projectId, 'pi-enrollee', 'grant', 'owner-consent-req-2');
    const before = await db.queryFirst<{ consented_by: string; request_id: string }>(
      `SELECT consented_by, request_id FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, 'pi-enrollee']
    );

    const elected = await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-2');
    expect(elected).toMatchObject({ enrol_election: 'elected', steward_consent: 'consented' });

    const duringElection = await db.queryFirst<{ consent_status: string; consented_by: string; request_id: string }>(
      `SELECT consent_status, consented_by, request_id FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, 'pi-enrollee']
    );
    expect(duringElection).toMatchObject({
      consent_status: 'consented',
      consented_by: before?.consented_by,
      request_id: before?.request_id,
    });

    const withdrawn = await auth.applyOwnerElection(projectId, 'pi-enrollee', 'withdraw', 'owner-req-withdraw-1');
    expect(withdrawn).toMatchObject({ enrol_election: 'none', steward_consent: 'consented' });

    const after = await db.queryFirst<{ consent_status: string }>(
      `SELECT consent_status FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, 'pi-enrollee']
    );
    expect(after?.consent_status).toBe('consented');
  });

  it('withdrawal takes effect on the next request', async () => {
    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-3');
    expect((await enrolAs(enrolleeToken, 'pi-fresh-agent-2', 'fresh-agent-token-2-012345')).status).toBe(201);

    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'withdraw', 'owner-req-withdraw-2');
    const denied = await enrolAs(enrolleeToken, 'pi-fresh-agent-3', 'fresh-agent-token-3-012345');
    expect(denied.status).toBe(403);
  });

  it('refuses admin targets, unknown targets, and credentials that do not hold the election', async () => {
    await expect(auth.applyOwnerElection(projectId, 'admin', 'elect', 'owner-req-bad-1'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(auth.applyOwnerElection(projectId, 'ghost-agent', 'elect', 'owner-req-bad-2'))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });

    // Elect a DIFFERENT identity: the enroller's own credential still holds no
    // authority, and claiming the elected id in the body changes nothing.
    await auth.applyOwnerElection(projectId, 'plain-agent', 'elect', 'owner-req-other');
    const claimed = await request('POST', '/api/v1/enrol', enrolleeToken, {
      id: 'pi-fresh-agent-4',
      name: 'pi-fresh-agent-4',
      token: 'fresh-agent-token-4-012345',
      endpoint_id: 'plain-agent',
      identity_id: 'plain-agent',
    });
    expect(claimed.status).toBe(403);
    expect(await db.queryFirst<{ id: string }>(`SELECT id FROM endpoints WHERE id = 'pi-fresh-agent-4'`)).toBeNull();

    // The genuinely elected identity can enrol — but only NEW ids: an existing
    // identity is a conflict, never a takeover.
    expect((await enrolAs(plainToken, 'pi-fresh-agent-5', 'fresh-agent-token-5-012345')).status).toBe(201);
    expect((await enrolAs(plainToken, 'pi-enrollee', 'attempted-reissue-token-01')).status).toBe(409);
    // ...and its own credential was not reissued by that attempt.
    expect((await auth.authenticate(enrolleeToken)).endpointId).toBe('pi-enrollee');
  });

  it('is idempotent and survives a fresh service instance', async () => {
    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-4');
    const replays = await Promise.all([
      auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-4'),
      auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-5'),
    ]);
    expect(replays.every((r) => r.enrol_election === 'elected')).toBe(true);

    const rows = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, 'pi-enrollee']
    );
    expect(rows[0]?.n).toBe(1);
    expect(await resolveEnrolAuthority(db, projectId, 'pi-enrollee')).toBe('election');

    // New service instance, same durable database: authority is not in memory.
    const restarted = new AuthService(db);
    const restartedApp = createSwitchboardApp({ authService: restarted, service: new SwitchboardService(db) });
    const res = await restartedApp.fetch(
      new Request('http://localhost:3000/api/v1/enrol', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${enrolleeToken}` },
        body: JSON.stringify({ id: 'pi-fresh-agent-6', name: 'pi-fresh-agent-6', token: 'fresh-agent-token-6-012345' }),
      })
    );
    expect(res.status).toBe(201);
  });

  it('withdraws a stale election from a suspended or retired identity, and reactivation never restores it', async () => {
    const setState = (state: string) => db.execute(
      `INSERT INTO endpoint_status
         (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
       VALUES (?, ?, ?, 'acceptance test', 1, ?, ?, 'admin')
       ON CONFLICT(endpoint_id) DO UPDATE SET state = excluded.state`,
      ['pi-enrollee', projectId, state, Date.now(), Date.now()],
    );

    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-susp-1');
    expect(await resolveEnrolAuthority(db, projectId, 'pi-enrollee')).toBe('election');

    await setState('suspended');
    // Granting still requires an active machine: an election is not transferable
    // to a machine that is out of service.
    await expect(auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-susp-2'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Revoking does not: the owner must be able to take stale authority away
    // from a machine that can no longer be reached.
    expect(await auth.applyOwnerElection(projectId, 'pi-enrollee', 'withdraw', 'owner-req-withdraw-susp-1'))
      .toMatchObject({ enrol_election: 'none' });

    // A retired machine can still be cleaned up the same way.
    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-retired-1').catch(() => null);
    await setState('available');
    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-retired-2');
    await setState('retired');
    expect(await auth.applyOwnerElection(projectId, 'pi-enrollee', 'withdraw', 'owner-req-withdraw-retired-1'))
      .toMatchObject({ enrol_election: 'none' });

    // Reactivation restores the machine, never the authority it lost.
    await setState('available');
    expect(await resolveEnrolAuthority(db, projectId, 'pi-enrollee')).toBeNull();
    expect(await auth.authenticate(enrolleeToken)).toMatchObject({ endpointId: 'pi-enrollee' });
    expect((await enrolAs(enrolleeToken, 'pi-reactivated-1', 'reactivated-token-1-0123456789')).status).toBe(403);

    // A typo still cannot look like a successful revocation.
    await expect(auth.applyOwnerElection(projectId, 'ghost-agent', 'withdraw', 'owner-req-withdraw-ghost'))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps the separate election when steward consent is withdrawn on either surface', async () => {
    const row = () => db.queryFirst<{ consent_status: string; enrol_election: string }>(
      `SELECT consent_status, enrol_election FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, 'pi-enrollee'],
    );

    await auth.applyOwnerConsent(projectId, 'pi-enrollee', 'grant', 'owner-consent-pres-1');
    await auth.applyOwnerElection(projectId, 'pi-enrollee', 'elect', 'owner-req-elect-pres-1');
    expect(await row()).toMatchObject({ consent_status: 'consented', enrol_election: 'elected' });

    await auth.applyOwnerConsent(projectId, 'pi-enrollee', 'withdraw', 'owner-consent-withdraw-pres-1');
    expect(await row()).toMatchObject({ consent_status: 'none', enrol_election: 'elected' });
    // The withdrawal removed steward consent only; machine enrolment authority
    // the owner granted as a separate decision still works.
    expect((await enrolAs(enrolleeToken, 'pi-preserved-1', 'preserved-token-1-0123456789')).status).toBe(201);

    const admin = { endpointId: 'admin', projectId, role: 'admin' as const, scopes: ['read', 'write', 'admin'] };
    await auth.approveStewardConsent(admin, { identityId: 'plain-agent', requestId: 'admin-consent-pres-1' });
    await auth.applyOwnerElection(projectId, 'plain-agent', 'elect', 'owner-req-elect-pres-2');
    await auth.clearStewardConsent(admin, 'plain-agent');
    const adminWithdrawn = await db.queryFirst<{ consent_status: string; enrol_election: string }>(
      `SELECT consent_status, enrol_election FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
      [projectId, 'plain-agent'],
    );
    expect(adminWithdrawn).toMatchObject({ consent_status: 'none', enrol_election: 'elected' });
    expect((await enrolAs(plainToken, 'pi-preserved-2', 'preserved-token-2-0123456789')).status).toBe(201);
  });
});
