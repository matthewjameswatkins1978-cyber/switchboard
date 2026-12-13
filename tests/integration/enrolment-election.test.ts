import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';
import { createSimulatedD1 } from '../support/simulated-d1.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import type { DatabaseSession } from '../../src/db/database.js';

/**
 * SWB-ENROL-002: separate owner enrolment election.
 *
 * Lucy's constraint: mundane (non-admin) agent-level enrolment must be
 * available to one machine endpoint whose authority comes from an interval
 * enrolment election performed by the owner — which is only practical if
 * that endpoint can create NEW agent-level identities without the interactive
 * admin credential being present.
 *
 * Invariants proved here against a real persisted database in BOTH storage
 * profiles:
 *  - the election is its own bit, recorded on the owner-consent record but
 *    never as steward consent, and steward consent alone never enrols;
 *  - authority comes from the authenticated principal's own credential, never
 *    from a body-supplied identity;
 *  - the enrollee's credential keeps its issued scopes (no implicit 'enroll');
 *  - existing identities are never touched, admin is never reachable;
 *  - withdrawal takes effect on the next request, and nothing expires with
 *    inactivity or time.
 */
describe.each([
  { profile: 'sqlite', createSession: (): DatabaseSession => new SqliteAdapter(':memory:') },
  { profile: 'd1-double', createSession: (): DatabaseSession => new D1Adapter(createSimulatedD1()) },
])('enrolment election SWB-ENROL-002: $profile', ({ createSession }) => {
  let db: DatabaseSession;
  let auth: AuthService;
  let svc: SwitchboardService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-workshop';
  const adminToken = 'owner-admin-token-0123456789abc';
  const enrolleeToken = 'elected-enroller-token-0123456';
  const plainToken = 'plain-agent-token-0123456789ab';

  beforeEach(async () => {
    db = createSession();
    await initializeSchema(db);
    auth = new AuthService(db);
    svc = new SwitchboardService(db);
    app = createSwitchboardApp({ authService: auth, service: svc });

    await auth.createProject(projectId, 'Workshop');
    await auth.registerEndpoint(projectId, 'admin', 'Owner', 'admin');
    await auth.issueToken(projectId, 'admin', adminToken, ['read', 'write', 'admin']);
    await auth.registerEndpoint(projectId, 'pi-enrollee', 'Elected Machine Enroller', 'agent');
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
    return { status: res.status, body: (await res.json()) as any };
  }

  const elect = (identityId: string, requestId = `req-elect-${identityId}`) =>
    request('POST', '/api/v1/admin/access/enrolment-election', adminToken, {
      identity_id: identityId,
      request_id: requestId,
    });

  const enrolAs = (token: string, id: string, newToken: string) =>
    request('POST', '/api/v1/enrol', token, { id, name: id, token: newToken });

  it('elected endpoint enrols a new agent identity without holding the enroll scope', async () => {
    const res = await elect('pi-enrollee');
    expect(res.status).toBe(200);
    expect(res.body.enrol_election).toBe('elected');
    expect(res.body.steward_consent).toBe('none');
    expect(res.body.elected_by).toBe('admin');

    // The enrollee still holds exactly the scopes it was issued.
    const enrollee = await auth.authenticate(enrolleeToken);
    expect(enrollee.scopes).toEqual(['read', 'write']);

    const newToken = 'new-agent-token-0123456789abc';
    const r = await enrolAs(enrolleeToken, 'pi-new-1', newToken);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      endpointId: 'pi-new-1',
      projectId,
      role: 'agent',
      scopes: ['read', 'write'],
      status: 'enrolled',
    });

    // Durable and immediately usable with no expiry and no admin scope.
    const who = await request('GET', '/api/v1/auth/identity', newToken);
    expect(who.status).toBe(200);
    const principal = await auth.authenticate(newToken);
    expect(principal.scopes).toEqual(['read', 'write']);
    expect((await auth.describeCaller(newToken)).expiresAt).toBeNull();
  });

  it('steward consent alone never yields enrolment authority', async () => {
    const consent = await request('POST', '/api/v1/admin/access/steward-consent', adminToken, {
      identity_id: 'plain-agent',
      request_id: 'req-consent-plain',
    });
    expect(consent.status).toBe(200);
    expect(consent.body.consent_status).toBe('consented');

    const state = await request('POST', '/api/v1/access/get', adminToken, {
      identity_id: 'plain-agent',
    });
    expect(state.status).toBe(200);
    expect(state.body.steward_consent).toBe('consented');
    expect(state.body.enrol_election).toBe('none');

    const denied = await enrolAs(plainToken, 'pi-consent-only', 'consent-only-token-0123456');
    expect(denied.status).toBe(403);
    expect(
      await db.queryFirst<{ id: string }>(`SELECT id FROM endpoints WHERE id = 'pi-consent-only'`)
    ).toBeNull();

    // The two bits stay independent in the other direction too: electing the
    // enroller must not confer or alter steward consent.
    const elected = await elect('pi-enrollee');
    expect(elected.body.steward_consent).toBe('none');
    const enrolleeState = await request('POST', '/api/v1/access/get', adminToken, {
      identity_id: 'pi-enrollee',
    });
    expect(enrolleeState.body.steward_consent).toBe('none');
    expect(enrolleeState.body.enrol_election).toBe('elected');
  });

  it('withdrawal takes effect on the next request and leaves the election cleared', async () => {
    expect((await elect('pi-enrollee')).body.enrol_election).toBe('elected');
    expect((await enrolAs(enrolleeToken, 'pi-new-2', 'new-agent-token-2-0123456789')).status).toBe(201);

    const cleared = await request(
      'DELETE',
      '/api/v1/admin/access/enrolment-election/pi-enrollee',
      adminToken
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.enrol_election).toBe('none');

    const denied = await enrolAs(enrolleeToken, 'pi-new-3', 'new-agent-token-3-0123456789');
    expect(denied.status).toBe(403);
    expect(await db.queryFirst<{ id: string }>(`SELECT id FROM endpoints WHERE id = 'pi-new-3'`)).toBeNull();

    // The identity created while elected is untouched by the withdrawal.
    const survivor = await auth.authenticate('new-agent-token-2-0123456789');
    expect(survivor.endpointId).toBe('pi-new-2');
  });

  it('never touches existing identities and never reaches admin', async () => {
    await auth.registerEndpoint(projectId, 'pi-existing', 'Pre-existing', 'agent');
    await auth.issueToken(projectId, 'pi-existing', 'pre-existing-token-0123456', ['read', 'write']);
    await elect('pi-enrollee');

    // Existing id: permanent conflict, credential untouched.
    const clash = await enrolAs(enrolleeToken, 'pi-existing', 'brand-new-token-0123456789ab');
    expect(clash.status).toBe(409);
    const still = await auth.authenticate('pre-existing-token-0123456');
    expect(still.endpointId).toBe('pi-existing');

    // Scopes are not caller-selectable: an admin-scope grant cannot be
    // requested. SWB-CLOCK-IN-001 generalised the namespace, so an id that
    // merely LOOKS admin-ish may enrol — but the invariant that matters is
    // stronger: enrolment mints ONLY role 'agent' with fixed [read, write].
    // No body field can escalate it, and the real admin identity is
    // untouched.
    const adminAttempt = await request('POST', '/api/v1/enrol', enrolleeToken, {
      id: 'admin-2',
      name: 'Not Allowed',
      token: 'admin-lookalike-token-0123456',
      scopes: ['admin'],
    });
    expect(adminAttempt.status).toBe(201);
    const adminLookalike = await db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = 'admin-2'`
    );
    expect(adminLookalike?.role).toBe('agent');
    const lookalikeScopes = await db.queryFirst<{ scopes: string }>(
      `SELECT scopes FROM credentials WHERE token_hash = (SELECT token_hash FROM credentials WHERE endpoint_id = 'admin-2')`
    );
    expect(JSON.parse(lookalikeScopes!.scopes)).toEqual(['read', 'write']);
    const realAdmin = await db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = 'admin'`
    );
    expect(realAdmin?.role).toBe('admin');

    // Authority never comes from the body: claiming a known elected identity
    // as a field changes nothing.
    const plainClaim = await request('POST', '/api/v1/enrol', plainToken, {
      id: 'pi-claimed',
      name: 'Claimed',
      token: 'claimed-body-token-0123456789',
      endpoint_id: 'pi-enrollee',
      actor: 'pi-enrollee',
    });
    expect(plainClaim.status).toBe(403);
  });

  it('only an admin owner credential may elect, and never an admin identity', async () => {
    const notOwner = await request('POST', '/api/v1/admin/access/enrolment-election', plainToken, {
      identity_id: 'pi-enrollee',
      request_id: 'req-elect-by-agent',
    });
    expect(notOwner.status).toBe(403);

    const electAdmin = await elect('admin');
    expect(electAdmin.status).toBe(403);
    expect(electAdmin.body.error?.code ?? electAdmin.body.code).toBe('FORBIDDEN');

    const unknown = await elect('pi-does-not-exist');
    expect(unknown.status).toBe(404);

    const badRequest = await request('POST', '/api/v1/admin/access/enrolment-election', adminToken, {
      identity_id: 'pi-enrollee',
    });
    expect(badRequest.status).toBe(400);

    // Nothing was elected by any of the rejected attempts.
    expect(
      await db.queryFirst<{ enrol_election: string }>(
        `SELECT enrol_election FROM access_bindings WHERE endpoint_id = 'pi-enrollee'`
      )
    ).toBeNull();
  });

  it('the election is durable, has no expiry column, and survives a new service instance', async () => {
    await elect('pi-enrollee', 'req-elect-durable');

    // Structural: no time-based column exists on the election record, so
    // inactivity cannot silently lapse it.
    const ddl = await db.queryFirst<{ sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE name = 'access_bindings'`
    );
    expect(ddl?.sql ?? '').toMatch(/enrol_election/);
    expect(ddl?.sql ?? '').not.toMatch(/expire|expiry|ttl|idle/i);

    // A fresh service over the same persisted database still accepts the
    // elected endpoint, and a *new* HEAD state does not clear the election.
    app = createSwitchboardApp({ authService: new AuthService(db), service: svc });
    const r = await enrolAs(enrolleeToken, 'pi-after-restart', 'after-restart-token-0123456');
    expect(r.status).toBe(201);
  });
});
