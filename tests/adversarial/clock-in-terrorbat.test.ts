import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';

/**
 * TERRORBATS attack suite for SWB-CLOCK-IN-001. Every test is an attempt to
 * break a stated invariant of universal enrolment + clock-in/out. A pass here
 * means the attack FAILED — the invariant held. Nothing in this file uses a
 * mock boundary: the same in-memory SQLite and real HTTP app as production
 * paths, exercised through the public surface wherever an attacker would.
 *
 * Attacked invariants:
 *  A1. Project isolation: nobody decides, lists, or redeems across projects.
 *  A2. Single-use under concurrency: a racing mob mints exactly one identity.
 *  A3. Role is structural: no name, id, body field or scope list can mint an
 *      admin or escalate a redeemed identity.
 *  A4. Enrolment never mutates existing identities — even a replay after the
 *      agent clocked in must not clobber its announced presence.
 *  A5. Assignable is honest: stale presence is never assignable, and no
 *      status trick makes a suspended identity available.
 *  A6. Consumed proof stays consumed: clock-out, re-clock-in and retries
 *      cannot resurrect a spent request token.
 *  A7. Unauthenticated surfaces stay bounded and fail closed.
 */
describe('TERRORBATS: SWB-CLOCK-IN-001 attack campaign', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-alpha';
  const otherProject = 'proj-beta';
  const adminToken = 'alpha-admin-token-0000000001';
  const betaAdminToken = 'beta-admin-token-00000000001';

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    await authService.createProject(projectId, 'Alpha');
    await authService.registerEndpoint(projectId, 'admin', 'Alpha Admin', 'admin');
    await authService.issueToken(projectId, 'admin', adminToken, [
      'read',
      'write',
      'dispatch',
      'admin',
    ]);
    await authService.createProject(otherProject, 'Beta');
    await authService.registerEndpoint(otherProject, 'beta-admin', 'Beta Admin', 'admin');
    await authService.issueToken(otherProject, 'beta-admin', betaAdminToken, [
      'read',
      'write',
      'admin',
    ]);

    app = createSwitchboardApp({ authService, service });
  });

  async function request(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...extraHeaders,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await app.fetch(
      new Request(`http://localhost:3000${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    );
    return { status: res.status, body: (await res.json()) as any };
  }

  async function requestEnrol(endpointId: string, name = 'Mole') {
    return request('POST', '/api/v1/enrol/request', null, { projectId, endpointId, name });
  }

  it('A1: a foreign project admin cannot decide, see, or redeem another project request', async () => {
    const created = await requestEnrol('alpha-agent-1');
    expect(created.status).toBe(201);

    // Beta's admin sees only its own (empty) queue.
    const betaList = await request('GET', '/api/v1/admin/enrolment-requests', betaAdminToken);
    expect(betaList.status).toBe(200);
    expect(betaList.body.requests).toHaveLength(0);

    // Beta's admin cannot decide Alpha's request.
    const foreignDecide = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
      betaAdminToken,
      { decision: 'approve' }
    );
    expect(foreignDecide.status).toBe(403);

    // Beta's admin cannot redeem Alpha's approved request even if it somehow
    // held the token: redemption is bound to the request's own project.
    await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
      adminToken,
      { decision: 'approve' }
    );
    const foreignRedeem = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token: 'beta-side-token-01234567890',
    });
    // Either it fails outright, or it can only ever create the identity in
    // the REQUEST's project — never in Beta. Verify the strong outcome.
    if (foreignRedeem.status === 201) {
      const inBeta = await db.queryFirst(
        `SELECT id FROM endpoints WHERE id = 'alpha-agent-1' AND project_id = ?`,
        [otherProject]
      );
      expect(inBeta).toBeNull();
    } else {
      expect([403, 404, 409]).toContain(foreignRedeem.status);
    }
    // The request still exists, unspent, in Alpha.
    const row = await db.queryFirst<{ status: string; redeemed_at: number | null }>(
      `SELECT status, redeemed_at FROM enrolment_requests WHERE id = ?`,
      [created.body.requestId]
    );
    expect(row?.status).toBe('approved');
  });

  it('A2: a concurrent redeem mob mints exactly one identity and consumes the proof once', async () => {
    const created = await requestEnrol('race-agent-1');
    await request('POST', `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`, adminToken, {
      decision: 'approve',
    });

    const tokens = [
      'race-token-a-0123456789ab',
      'race-token-b-0123456789ab',
      'race-token-c-0123456789ab',
      'race-token-a-0123456789ab', // same token twice on top
    ];
    const results = await Promise.allSettled(
      tokens.map((t) =>
        request('POST', '/api/v1/enrol/redeem', null, {
          requestToken: created.body.requestToken,
          token: t,
        })
      )
    );
    const statuses = results
      .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
      .map((r) => r.value.status);
    // Exactly one winner; every loser is a typed refusal, not a 5xx.
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    for (const s of statuses) expect([201, 403, 409]).toContain(s);

    // Exactly one identity, one credential, one consumption.
    const endpoints = await db.query(`SELECT id FROM endpoints WHERE id = 'race-agent-1'`);
    expect(endpoints).toHaveLength(1);
    const creds = await db.query(
      `SELECT token_hash FROM credentials WHERE endpoint_id = 'race-agent-1'`
    );
    expect(creds).toHaveLength(1);
    const req = await db.queryFirst<{ redeemed_at: number | null }>(
      `SELECT redeemed_at FROM enrolment_requests WHERE id = ?`,
      [created.body.requestId]
    );
    expect(req?.redeemed_at).not.toBeNull();
    // The winner's token authenticates; none of the losers' do.
    expect((await authService.authenticate('race-token-a-0123456789ab')).endpointId).toBe(
      'race-agent-1'
    );
    await expect(authService.authenticate('race-token-b-0123456789ab')).rejects.toThrow();
    await expect(authService.authenticate('race-token-c-0123456789ab')).rejects.toThrow();
  });

  it('A3: nothing in the request mints an admin — name, id, body and scopes are inert', async () => {
    // A request whose NAME claims authority.
    const named = await requestEnrol('harmless-id-1', 'System Administrator (admin)');
    await request('POST', `/api/v1/admin/enrolment-requests/${named.body.requestId}/decide`, adminToken, {
      decision: 'approve',
    });
    // The redeem body tries to smuggle role and scopes.
    const smuggle = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: named.body.requestToken,
      token: 'smuggle-token-012345678901',
      role: 'admin',
      scopes: ['read', 'write', 'admin', 'enroll'],
    });
    expect([201, 400]).toContain(smuggle.status); // extra fields rejected or ignored, never honoured

    const endpoint = await db.queryFirst<{ role: string }>(
      `SELECT role FROM endpoints WHERE id = 'harmless-id-1'`
    );
    expect(endpoint?.role).toBe('agent');
    const cred = await db.queryFirst<{ scopes: string }>(
      `SELECT scopes FROM credentials WHERE token_hash = (SELECT token_hash FROM credentials WHERE endpoint_id = 'harmless-id-1')`
    );
    expect(JSON.parse(cred!.scopes)).toEqual(['read', 'write']);

    // And the smuggled token cannot perform an admin operation.
    const adminOp = await request('POST', '/api/v1/admin/endpoints', 'smuggle-token-012345678901', {
      id: 'victim-1',
      name: 'Victim',
      role: 'admin',
    });
    expect([403, 401]).toContain(adminOp.status);
  });

  it('A4: replay after clock-in never clobbers announced presence', async () => {
    // Enroller-style enrolment (the other path), then clock in, then replay.
    await authService.registerEndpoint(projectId, 'pi-enroller', 'Enroller', 'agent');
    await authService.issueToken(projectId, 'pi-enroller', 'enroller-token-012345678901', [
      'read',
      'write',
      'enroll',
    ]);
    const enroller = await authService.authenticate('enroller-token-012345678901');
    const first = await authService.enrollEndpoint(
      enroller as any,
      'replay-agent-1',
      'Replay Agent',
      'replay-token-012345678901'
    );
    expect(first.status).toBe('enrolled');

    const principal = await authService.authenticate('replay-token-012345678901');
    await service.clockIn(principal as any);

    const replay = await authService.enrollEndpoint(
      enroller as any,
      'replay-agent-1',
      'Replay Agent',
      'replay-token-012345678901'
    );
    expect(replay.status).toBe('replayed');

    // The announced availability survived the replay untouched.
    const status = await service.getStatus(principal as any, 'replay-agent-1');
    expect(status.state).toBe('available');
    const board = await service.getBoard((await authService.authenticate(adminToken)) as any);
    const record = board.endpoints.find((e) => e.endpointId === 'replay-agent-1');
    expect(record?.assignable).toBe(true);
  });

  it('A5: stale presence is never assignable; suspended cannot be resurrected by clock-in', async () => {
    const loginToken = 'stale-agent-token-0123456789';
    const created = await requestEnrol('stale-agent-1');
    await request('POST', `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`, adminToken, {
      decision: 'approve',
    });
    await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token: loginToken,
    });
    await request('POST', '/api/v1/clock-in', loginToken, {});

    // Backdate the heartbeat past the stale threshold — the kind of lie a
    // crashed client leaves behind. (ALPHA-002 retarget: the threshold moved
    // from 180s to 900s so healthy backoff-advised agents never go stale;
    // the backdate is scaled to stay decisively past it.)
    await db.execute(
      `UPDATE endpoint_status SET last_heartbeat_at = ?, updated_at = ?
       WHERE endpoint_id = 'stale-agent-1'`,
      [Date.now() - 1_000_000, Date.now() - 1_000_000]
    );
    const board = await service.getBoard((await authService.authenticate(adminToken)) as any);
    const record = board.endpoints.find((e) => e.endpointId === 'stale-agent-1');
    expect(record?.state).toBe('stale');
    expect(record?.assignable).toBe(false);

    // A suspended identity: clock-in is refused and cannot fake availability.
    await request('POST', '/api/v1/admin/endpoints/stale-agent-1/suspend', adminToken, {});
    const clockIn = await request('POST', '/api/v1/clock-in', loginToken, {});
    expect(clockIn.status).toBe(403);
    // And the piggybacked status path is equally closed.
    const statusUpdate = await request('PUT', '/api/v1/status', loginToken, { state: 'available' });
    expect(statusUpdate.status).toBe(403);
  });

  it('A6: a spent request token stays spent across clock-out, re-clock-in and retries', async () => {
    const created = await requestEnrol('burn-agent-1');
    await request('POST', `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`, adminToken, {
      decision: 'approve',
    });
    const loginToken = 'burn-token-01234567890123';
    await request('POST', '/api/v1/enrol/redeem', null, { requestToken: created.body.requestToken, token: loginToken });
    await request('POST', '/api/v1/clock-in', loginToken, {});
    await request('POST', '/api/v1/clock-out', loginToken, { note: 'brb' });
    await request('POST', '/api/v1/clock-in', loginToken, {});

    // (ALPHA-002 retarget) A spent token can never mint new authority:
    // replaying the exact redeemed identity+token returns the enrolled state
    // (response-loss recovery — no second credential, no second endpoint),
    // while any foreign client token is refused as before.
    const replay = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token: 'burn-token-01234567890123',
    });
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({ endpointId: 'burn-agent-1', status: 'enrolled', clockInRequired: true });
    const foreign = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token: 'burn-retry-012345678901',
    });
    expect([403, 409]).toContain(foreign.status);
    const creds = await db.query(
      `SELECT token_hash FROM credentials WHERE endpoint_id = 'burn-agent-1'`
    );
    expect(creds).toHaveLength(1);
    // The endpoint's durable grant is untouched by all of this.
    const principal = await authService.authenticate(loginToken);
    expect(principal.scopes).toEqual(['read', 'write']);
  });

  it('A7: malformed admin surface input fails closed without side effects', async () => {
    const created = await requestEnrol('safe-agent-1');
    for (const badId of ['abc', '0', '-1', '999999']) {
      const r = await request(
        'POST',
        `/api/v1/admin/enrolment-requests/${badId}/decide`,
        adminToken,
        { decision: 'approve' }
      );
      expect([400, 404]).toContain(r.status);
    }
    const badDecision = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
      adminToken,
      { decision: 'escalate' }
    );
    expect(badDecision.status).toBe(400);
    // Still pending, untouched.
    const row = await db.queryFirst<{ status: string }>(
      `SELECT status FROM enrolment_requests WHERE id = ?`,
      [created.body.requestId]
    );
    expect(row?.status).toBe('pending');

    // Poll header abuse: missing, empty, oversized.
    expect((await request('GET', '/api/v1/enrol/request', null)).status).toBe(401);
    expect([401, 404]).toContain((await poll('')).status);
    expect((await poll('x'.repeat(10_000))).status).toBe(404);
  });

  async function poll(token: string) {
    return request('GET', '/api/v1/enrol/request', null, undefined, { 'x-enrol-token': token });
  }
});
