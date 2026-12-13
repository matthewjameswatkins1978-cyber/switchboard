import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';

/**
 * SWB-CLOCK-IN-001: universal agent self-enrolment with owner approval, and
 * explicit clock-in/clock-out presence.
 *
 * Invariants under test:
 *  - Any compatible client can request a slot by name from any namespace
 *    (the pi- reservation is gone); unsafe ids are still rejected.
 *  - A pending request carries zero access; the request token is the only
 *    secret the agent ever holds, stored server-side only as a hash.
 *  - The owner approves or denies BY NAME and never handles a secret;
 *    decisions are final and never expire.
 *  - Redemption is single-use, atomic, and starts the identity OFFLINE:
 *    enrolled is NOT ready. It never overwrites an existing identity.
 *  - Clock-in establishes real availability (receiving + assignable);
 *    clock-out withdraws ONLY availability — credentials, grants, mailbox
 *    contents and durable work are preserved. No arbitrary expiries.
 *  - Suspended/retired identities cannot clock in (lifecycle guard holds).
 */
describe('Universal enrolment + clock-in/out (SWB-CLOCK-IN-001)', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-workshop';
  const adminToken = 'admin-bootstrap-token-0000000001';
  const plainToken = 'plain-agent-token-00000000001';

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    await authService.createProject(projectId, 'Workshop');
    await authService.registerEndpoint(projectId, 'admin', 'System Administrator', 'admin');
    await authService.issueToken(projectId, 'admin', adminToken, [
      'read',
      'write',
      'dispatch',
      'admin',
    ]);
    await authService.registerEndpoint(projectId, 'plain-agent', 'Plain Agent', 'agent');
    await authService.issueToken(projectId, 'plain-agent', plainToken, ['read', 'write']);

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
      new Request(`http://localhost:3000${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
    return { status: res.status, body: (await res.json()) as any };
  }

  async function requestEnrol(endpointId: string, name = 'New Agent', reason?: string) {
    return request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId,
      name,
      reason,
    });
  }

  async function poll(requestToken: string) {
    return request('GET', '/api/v1/enrol/request', null, undefined, {
      'x-enrol-token': requestToken,
    });
  }

  async function approve(requestId: number) {
    return request(
      'POST',
      `/api/v1/admin/enrolment-requests/${requestId}/decide`,
      adminToken,
      { decision: 'approve' }
    );
  }

  async function redeem(endpointId: string, requestToken: string, token: string, name?: string) {
    return request('POST', '/api/v1/enrol/redeem', null, {
      requestToken,
      token,
      name,
    });
  }

  /** Full happy path: request → approve → redeem → clock-in. */
  async function joinAs(endpointId: string, loginToken: string) {
    const created = await requestEnrol(endpointId);
    expect(created.status).toBe(201);
    const approved = await approve(created.body.requestId);
    expect(approved.status).toBe(200);
    const redeemed = await redeem(endpointId, created.body.requestToken, loginToken);
    expect(redeemed.status).toBe(201);
    return redeemed;
  }

  it('requires election, preserves receipts and respects withdrawal and project boundaries', async () => {
    const owner = await authService.authenticate(adminToken);
    const identityId = 'plain-agent';
    const { body } = await requestEnrol('review-target');
    const id = body.requestId;
    const actor = { ...await authService.authenticate(plainToken), scopes: ['access-manage'], steward: true };
    await authService.approveStewardConsent(owner, { identityId, requestId: 'approve-reviewer' });
    await expect(authService.listEnrolmentRequests(actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authService.decideEnrolmentRequest(await authService.authenticate(plainToken), id, 'approve'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await authService.electEnrolment(owner, { identityId, requestId: 'elect-reviewer' });
    const path = '/api/v1/admin/enrolment-requests';
    expect((await request('GET', path + '?status=pending', plainToken)).body.requests[0].id).toBe(id);
    expect((await request('POST', path + '/' + id + '/decide', plainToken, { decision: 'approve' })).status).toBe(200);
    await expect(authService.decideEnrolmentRequest({ ...owner, projectId: 'other' }, id, 'approve'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(authService.decideEnrolmentRequest({ ...owner, endpointId: 'review-target' }, id, 'approve'))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    const receipt = await authService.decideEnrolmentRequest(actor, id, 'approve');
    expect(receipt).toMatchObject({ id, status: 'approved', decidedBy: identityId, permissions: ['read', 'write'] });
    expect(await new AuthService(db).decideEnrolmentRequest(actor, id, 'approve')).toEqual(receipt);
    await expect(authService.decideEnrolmentRequest(actor, id, 'deny')).rejects.toMatchObject({ code: 'CONFLICT' });
    await authService.clearEnrolmentElection(owner, identityId);
    await expect(authService.listEnrolmentRequests(actor)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  describe('enrolment request flow', () => {
    it('any compatible client joins from any namespace; unsafe ids are rejected', async () => {
      // Non-Pi clients can finally pick their own stable name.
      const codex = await requestEnrol('codex-cli-1', 'Codex CLI', 'joining the workshop');
      expect(codex.status).toBe(201);
      expect(codex.body.requestToken).toMatch(/^[0-9a-f]{64}$/);

      const chatgpt = await requestEnrol('chatgpt-lucy-2', 'ChatGPT Lucy');
      expect(chatgpt.status).toBe(201);

      // Unsafe ids still fail closed.
      expect((await requestEnrol('Uppercase-Bad')).status).toBe(400);
      expect((await requestEnrol('-leading-punct')).status).toBe(400);
      expect((await requestEnrol('has space')).status).toBe(400);

      // Unknown project: a named request cannot cross projects.
      expect(
        await request('POST', '/api/v1/enrol/request', null, {
          projectId: 'proj-nowhere',
          endpointId: 'codex-elsewhere',
          name: 'X',
        })
      ).toMatchObject({ status: 404 });

      // A pending request created no identity and no credential.
      const endpoint = await db.queryFirst(`SELECT id FROM endpoints WHERE id = 'codex-cli-1'`);
      expect(endpoint).toBeNull();
    });

    it('pending requests carry zero access and the token is only stored hashed', async () => {
      const created = await requestEnrol('pending-agent-1');
      const stored = await db.queryFirst<{ request_token_hash: string; status: string }>(
        `SELECT request_token_hash, status FROM enrolment_requests WHERE endpoint_id = 'pending-agent-1'`
      );
      expect(stored?.status).toBe('pending');
      // Only the SHA-256 of the token is at rest.
      expect(stored?.request_token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(stored?.request_token_hash).not.toBe(created.body.requestToken);
    });

    it('re-requesting supersedes an abandoned pending request; cap is bounded (ALPHA-002 retarget)', async () => {
      // Retargeted by SWB-TERRORBATS-ALPHA-002: a duplicate pending request is
      // no longer refused (that stranded agents who lost their request token);
      // it supersedes the abandoned pending row. Invariant preserved: exactly
      // one pending row per endpoint, decided requests stay final, cap bounded.
      const first = await requestEnrol('dup-agent');
      expect(first.status).toBe(201);
      const second = await requestEnrol('dup-agent');
      expect(second.status).toBe(201);
      // Exactly one pending row, owned by the new token.
      const rows = await db.query<{ id: number; status: string }>(
        `SELECT id, status FROM enrolment_requests WHERE endpoint_id = 'dup-agent'`
      );
      expect(rows.filter((r) => r.status === 'pending')).toHaveLength(1);
      // The superseded token is dead: polling it fails closed.
      const dead = await poll(first.body.requestToken);
      expect(dead.status).toBe(404);
      // And the live token still polls as pending.
      expect((await poll(second.body.requestToken)).status).toBe(200);

      // Fill the pending cap; the next one is refused, decided ones don't count.
      const cap = (AuthService as any).MAX_PENDING_ENROLMENT_REQUESTS_PER_PROJECT as number;
      for (let i = 0; i < cap - 1; i++) {
        expect((await requestEnrol(`cap-agent-${i}`)).status).toBe(201);
      }
      const over = await requestEnrol('cap-agent-over');
      expect(over.status).toBe(429);

      // Denying one frees a slot.
      const list = await request('GET', '/api/v1/admin/enrolment-requests', adminToken);
      const oldest = list.body.requests[list.body.requests.length - 1];
      await request('POST', `/api/v1/admin/enrolment-requests/${oldest.id}/decide`, adminToken, {
        decision: 'deny',
      });
      expect((await requestEnrol('cap-agent-after-deny')).status).toBe(201);
    });

    it('poll reports decision state and never re-reveals or revives secrets', async () => {
      const created = await requestEnrol('poll-agent-1');
      const pending = await poll(created.body.requestToken);
      expect(pending.status).toBe(200);
      expect(pending.body).toMatchObject({ status: 'pending', endpointId: 'poll-agent-1' });
      expect(pending.body.capability).toBeUndefined();

      await approve(created.body.requestId);
      const approvedPoll = await poll(created.body.requestToken);
      expect(approvedPoll.body.status).toBe('approved');

      // Wrong token: indistinguishable NOT_FOUND, no enumeration oracle.
      const unknown = await poll('f'.repeat(64));
      expect(unknown.status).toBe(404);
    });

    it('owner decides by name, never sees a secret; decisions are final', async () => {
      const created = await requestEnrol('decided-agent-1');
      const list = await request('GET', '/api/v1/admin/enrolment-requests', adminToken);
      expect(list.status).toBe(200);
      const row = list.body.requests.find((r: any) => r.id === created.body.requestId);
      expect(row).toMatchObject({
        endpointId: 'decided-agent-1',
        name: 'New Agent',
        status: 'pending',
      });
      // The list never exposes token or capability material.
      expect(JSON.stringify(list.body)).not.toContain(created.body.requestToken);

      const plain = await request('GET', '/api/v1/admin/enrolment-requests', plainToken);
      expect(plain.status).toBe(403);
      const plainDecide = await request(
        'POST',
        `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
        plainToken,
        { decision: 'approve' }
      );
      expect(plainDecide.status).toBe(403);

      expect((await approve(created.body.requestId)).status).toBe(200);
      // Final: re-decide is a typed conflict, not a silent flip.
      const again = await request(
        'POST',
        `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
        adminToken,
        { decision: 'deny' }
      );
      expect(again.status).toBe(409);

      // Denied requests are recorded with who decided, and never redeemable.
      const denied = await requestEnrol('decided-agent-2');
      await request('POST', `/api/v1/admin/enrolment-requests/${denied.body.requestId}/decide`, adminToken, {
        decision: 'deny',
      });
      const deniedRow = (
        await request('GET', '/api/v1/admin/enrolment-requests', adminToken)
      ).body.requests.find((r: any) => r.id === denied.body.requestId);
      expect(deniedRow).toMatchObject({ status: 'denied', decidedBy: 'admin' });
      const deniedRedeem = await redeem(
        'decided-agent-2',
        denied.body.requestToken,
        'denied-agent-token-01234567'
      );
      expect(deniedRedeem.status).toBe(403);
    });
  });

  describe('redemption', () => {
    it('redeems once, atomically, and starts OFFLINE (enrolled is NOT ready)', async () => {
      const created = await requestEnrol('redeem-agent-1', 'Redeem Agent');
      await approve(created.body.requestId);

      const r = await redeem('redeem-agent-1', created.body.requestToken, 'redeem-token-0123456789');
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({
        endpointId: 'redeem-agent-1',
        projectId,
        status: 'enrolled',
        state: 'offline',
        clockInRequired: true,
      });

      // The client-generated token authenticates with fixed [read, write].
      const principal = await authService.authenticate('redeem-token-0123456789');
      expect(principal.endpointId).toBe('redeem-agent-1');
      expect(principal.role).toBe('agent');
      expect(principal.scopes).toEqual(['read', 'write']);
      const desc = await authService.describeCaller('redeem-token-0123456789');
      expect(desc.expiresAt).toBeNull(); // no arbitrary expiry on durable grants
      expect(desc.state).toBe('offline');

      // And it is NOT assignable on the board yet.
      const board = await service.getBoard((await authService.authenticate(adminToken)) as any);
      const record = board.endpoints.find((e) => e.endpointId === 'redeem-agent-1');
      expect(record?.assignable).toBe(false);
    });

    it('is single-use and never overwrites an existing identity or bound token', async () => {
      const created = await requestEnrol('redeem-agent-2');
      await approve(created.body.requestId);
      const loginToken = 'redeem-token-b-012345678901';

      expect(
        (await redeem('redeem-agent-2', created.body.requestToken, loginToken)).status
      ).toBe(201);
      // Second redemption of the same approved request fails closed...
      const second = await redeem('redeem-agent-2', created.body.requestToken, 'other-0123456789012');
      expect(second.status).toBe(403);
      // ...and created no second credential.
      const creds = await db.query(
        `SELECT endpoint_id FROM credentials WHERE token_hash IN
         (SELECT token_hash FROM credentials WHERE endpoint_id = 'redeem-agent-2')`
      );
      expect(creds).toHaveLength(1);

      // Existing identity: enrolment never overwrites, request stays intact.
      await authService.registerEndpoint(projectId, 'existing-agent', 'Existing', 'agent');
      const clash = await requestEnrol('existing-agent');
      await approve(clash.body.requestId);
      expect(
        (await redeem('existing-agent', clash.body.requestToken, 'clash-0123456789abcd')).status
      ).toBe(409);

      // A token already bound to another endpoint cannot be hijacked.
      const tokenClash = await requestEnrol('redeem-agent-3');
      await approve(tokenClash.body.requestId);
      expect(
        (
          await redeem(
            'redeem-agent-3',
            tokenClash.body.requestToken,
            'redeem-token-b-012345678901'
          )
        ).status
      ).toBe(409);
      // The failed redemption consumed nothing: the request is still approved
      // and redeemable with a fresh token.
      const stillOk = await redeem('redeem-agent-3', tokenClash.body.requestToken, 'fresh-0123456789012');
      expect(stillOk.status).toBe(201);
    });
  });

  describe('clock-in / clock-out', () => {
    it('clock-in makes the identity receiving and assignable; board reflects it', async () => {
      const loginToken = 'clockin-token-0123456789ab';
      await joinAs('clockin-agent-1', loginToken);

      const boardBefore = await service.getBoard(
        (await authService.authenticate(adminToken)) as any
      );
      const before = boardBefore.endpoints.find((e) => e.endpointId === 'clockin-agent-1');
      expect(before).toMatchObject({ role: 'agent', state: 'offline', assignable: false });

      const res = await request('POST', '/api/v1/clock-in', loginToken, {});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        endpointId: 'clockin-agent-1',
        projectId,
        state: 'available',
        receiving: true,
        assignable: true,
      });

      const boardAfter = await service.getBoard(
        (await authService.authenticate(adminToken)) as any
      );
      const after = boardAfter.endpoints.find((e) => e.endpointId === 'clockin-agent-1');
      expect(after).toMatchObject({ role: 'agent', state: 'available', assignable: true });

      // Non-agent roles never become assignable.
      await authService.registerEndpoint(projectId, 'admin-2', 'Second Admin', 'admin');
      await authService.issueToken(projectId, 'admin-2', 'admin2-token-012345678901', [
        'read',
        'write',
        'admin',
      ]);
      const adminIn = await request('POST', '/api/v1/clock-in', 'admin2-token-012345678901', {});
      expect(adminIn.body.assignable).toBe(false);
    });

    it('clock-out preserves credentials, grants and mailbox; reports unacked deliveries', async () => {
      const loginToken = 'clockout-token-0123456789a';
      await joinAs('clockout-agent-1', loginToken);
      await request('POST', '/api/v1/clock-in', loginToken, {});

      // Someone sends the agent a message before it clocks out.
      await authService.registerEndpoint(projectId, 'sender-1', 'Sender', 'agent');
      await authService.issueToken(projectId, 'sender-1', 'sender1-token-0123456789', [
        'read',
        'write',
      ]);
      const sender = await authService.authenticate('sender1-token-0123456789');
      await service.sendMessage(sender as any, {
        id: 'msg-clockout-1',
        recipientType: 'endpoint',
        recipientId: 'clockout-agent-1',
        kind: 'chat/text.v1',
        subject: 'while you were away',
        payload: { text: 'ping' },
      } as any);

      const out = await request('POST', '/api/v1/clock-out', loginToken, { note: 'end of shift' });
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({
        endpointId: 'clockout-agent-1',
        state: 'offline',
        unackedDeliveries: 1,
      });

      // Credentials and durable work preserved: the same token still
      // authenticates and the mailbox is intact for the next clock-in.
      const principal = await authService.authenticate(loginToken);
      expect(principal.endpointId).toBe('clockout-agent-1');
      expect(principal.scopes).toEqual(['read', 'write']);
      const board = await service.getBoard((await authService.authenticate(adminToken)) as any);
      const record = board.endpoints.find((e) => e.endpointId === 'clockout-agent-1');
      expect(record?.state).toBe('offline');
      expect(record?.assignable).toBe(false);
      // Unacked deliveries survive the clock-out.
      const unacked = await db.queryFirst<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM message_deliveries
         WHERE project_id = ? AND recipient_id = 'clockout-agent-1' AND status != 'ACKNOWLEDGED'`,
        [projectId]
      );
      expect(unacked?.cnt).toBe(1);

      // And it can clock back in — no expiry, no re-enrolment needed.
      const backIn = await request('POST', '/api/v1/clock-in', loginToken, {});
      expect(backIn.body.state).toBe('available');
    });

    // ALPHA-003: the whole native loop combined — clock-in, real work,
    // reconnecting clock-in, sync piggybacked presence, clock-out and
    // return — proving work state survives every transition end-to-end and
    // the board reflects the truth at each stage.
    it('active work survives clock-in reconnect, sync presence, clock-out and return', async () => {
      const loginToken = 'combined-token-0123456789';
      await joinAs('combined-agent-1', loginToken);

      const admin = (await authService.authenticate(adminToken)) as any;
      const boardEp = async () => {
        const board = await service.getBoard(admin);
        return board.endpoints.find((e) => e.endpointId === 'combined-agent-1');
      };

      // 1. Fresh clock-in from offline.
      const cin1 = await request('POST', '/api/v1/clock-in', loginToken, {});
      expect(cin1.status).toBe(200);
      expect(cin1.body).toMatchObject({ state: 'available', receiving: true, assignable: true });

      // 2. Pick up real work: presence goes busy.
      const busy = await request('PUT', '/api/v1/status', loginToken, {
        state: 'busy',
        description: 'Executing assigned job',
      });
      expect(busy.status).toBe(200);
      expect((await boardEp())?.assignable).toBe(false);

      // 3. Reconnecting clock-in (restart mid-job) preserves the work.
      const cin2 = await request('POST', '/api/v1/clock-in', loginToken, {});
      expect(cin2.status).toBe(200);
      expect(cin2.body).toMatchObject({ state: 'busy', assignable: false });
      expect((await boardEp())?.state).toBe('busy');

      // 4. Sync piggybacked presence refresh keeps the work and freshness.
      const sync = await request('POST', '/api/v1/sync', loginToken, {
        statusUpdate: { state: 'busy', description: 'Executing assigned job' },
      });
      expect(sync.status).toBe(200);
      const afterSync = await boardEp();
      expect(afterSync?.state).toBe('busy');
      expect(afterSync?.receiving).toBe(true);

      // 5. Clock-out withdraws availability only.
      const out = await request('POST', '/api/v1/clock-out', loginToken, { note: 'pausing' });
      expect(out.status).toBe(200);
      expect(out.body).toMatchObject({ state: 'offline', unackedDeliveries: 0 });

      // 6. Return: fresh clock-in is available and assignable again.
      const cin3 = await request('POST', '/api/v1/clock-in', loginToken, {});
      expect(cin3.status).toBe(200);
      expect(cin3.body).toMatchObject({ state: 'available', receiving: true, assignable: true });
      const finalEp = await boardEp();
      expect(finalEp).toMatchObject({ state: 'available', receiving: true, assignable: true });
    });

    it('suspended identities cannot clock in; lifecycle guard holds', async () => {
      const loginToken = 'suspended-token-012345678';
      await joinAs('suspended-agent-1', loginToken);
      await request('POST', '/api/v1/admin/endpoints/suspended-agent-1/suspend', adminToken, {});

      const res = await request('POST', '/api/v1/clock-in', loginToken, {});
      expect(res.status).toBe(403);
      const board = await service.getBoard((await authService.authenticate(adminToken)) as any);
      const record = board.endpoints.find((e) => e.endpointId === 'suspended-agent-1');
      expect(record?.state).toBe('suspended');
      expect(record?.assignable).toBe(false);
    });

    it('unauthenticated and unenrolled calls fail closed', async () => {
      expect((await request('POST', '/api/v1/clock-in', null, {})).status).toBe(401);
      expect((await request('POST', '/api/v1/clock-out', null, {})).status).toBe(401);
      // A well-formed token for an unknown endpoint cannot clock in.
      expect((await request('POST', '/api/v1/clock-in', 'ghost-0123456789abcdef', {})).status).toBe(
        401
      );
    });
  });
});
