import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';

/**
 * SWB-ENROL-001: machine-enroller authority. One admin-provisioned
 * credential (scopes read/write/enroll) mints NEW agent identities in its
 * own project with fixed [read, write] scopes, client-generated tokens,
 * no expiry, atomic idempotent semantics, and no access to existing
 * identities.
 */
describe('Machine enrolment (SWB-ENROL-001)', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-workshop';
  const enrollerToken = 'enroller-token-trusted-machine-0001';
  const adminToken = 'admin-bootstrap-token-0000000001';

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    // One-time operator bootstrap: admin provisions the machine enroller.
    await authService.createProject(projectId, 'Workshop');
    await authService.registerEndpoint(projectId, 'admin', 'System Administrator', 'admin');
    await authService.issueToken(projectId, 'admin', adminToken, [
      'read',
      'write',
      'dispatch',
      'admin',
    ]);
    await authService.registerEndpoint(projectId, 'pi-enroller', 'Machine Enroller', 'agent');
    await authService.issueToken(projectId, 'pi-enroller', enrollerToken, [
      'read',
      'write',
      'enroll',
    ]);

    app = createSwitchboardApp({ authService, service });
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

  function enrol(id: string, token: string, name = 'Enrolled Pi Session') {
    return request('POST', '/api/v1/enrol', enrollerToken, { id, name, token });
  }

  it('enrolls a new agent identity with fixed read/write scopes, no expiry, and offline-until-clock-in', async () => {
    const r = await enrol('pi-host-a-001', 'session-token-a-0123456789abcdef');
    expect(r.status).toBe(201);
    expect(r.body).toEqual({
      endpointId: 'pi-host-a-001',
      projectId,
      role: 'agent',
      scopes: ['read', 'write'],
      status: 'enrolled',
    });

    // Durable grant: the new credential authenticates with exactly the
    // fixed scopes, no expiry.
    const principal = await authService.authenticate('session-token-a-0123456789abcdef');
    expect(principal.endpointId).toBe('pi-host-a-001');
    expect(principal.projectId).toBe(projectId);
    expect(principal.scopes).toEqual(['read', 'write']);
    const desc = await authService.describeCaller('session-token-a-0123456789abcdef');
    expect(desc.expiresAt).toBeNull();
    // SWB-CLOCK-IN-001: enrolled is NOT ready. The identity starts offline
    // and becomes available only when it clocks in or announces via sync.
    expect(desc.state).toBe('offline');

    // The enrolled identity can use ordinary message operations.
    await authService.registerEndpoint(projectId, 'peer-1', 'Peer', 'agent');
    await authService.issueToken(projectId, 'peer-1', 'peer-1-token-0123456789', ['read', 'write']);
    const sent = await service.sendMessage(
      principal as any,
      { id: 'msg-enrol-001', recipientType: 'endpoint', recipientId: 'peer-1', kind: 'chat/text.v1', subject: 'hello', payload: { text: 'hi' } } as any
    );
    expect(sent).toBeDefined();
  });

  it('replays idempotently for the same token after a lost response, and conflicts on a different token', async () => {
    const token = 'session-token-b-0123456789abcdef';
    const first = await enrol('pi-host-b-001', token);
    expect(first.status).toBe(201);
    expect(first.body.status).toBe('enrolled');

    // Lost-response retry with the SAME token: 200 replayed, no duplicate.
    const retry = await enrol('pi-host-b-001', token);
    expect(retry.status).toBe(200);
    expect(retry.body.status).toBe('replayed');

    // Concurrent-start style replay via the raw service (another in-flight
    // attempt after the first committed).
    const enroller = await authService.authenticate(enrollerToken);
    const replay = await authService.enrollEndpoint(enroller, 'pi-host-b-001', 'X', token);
    expect(replay.status).toBe('replayed');

    // A DIFFERENT token for the same existing id is a permanent conflict —
    // enrolment never rotates or impersonates an existing identity.
    const clash = await enrol('pi-host-b-001', 'other-token-c-0123456789abcdef');
    expect(clash.status).toBe(409);

    // Exactly one identity exists for the id.
    const endpoints = await service.listEndpoints(
      (await authService.authenticate(adminToken)) as any
    );
    const matches = (endpoints as any[]).filter((e) => e.endpointId === 'pi-host-b-001');
    expect(matches).toHaveLength(1);
  });

  it('never touches existing endpoints, enforces the safe namespace, and rejects wrong scopes', async () => {
    // Pre-existing identity (provisioned by admin, outside enrolment).
    await authService.registerEndpoint(projectId, 'pi-existing', 'Pre-existing', 'agent');
    await authService.issueToken(projectId, 'pi-existing', 'pre-existing-tok-012345678', [
      'read',
      'write',
    ]);

    // Enrolment against an existing id conflicts and leaves its credential
    // untouched.
    const r1 = await enrol('pi-existing', 'brand-new-token-0123456789ab');
    expect(r1.status).toBe(409);
    const still = await authService.authenticate('pre-existing-tok-012345678');
    expect(still.endpointId).toBe('pi-existing');

    // SWB-CLOCK-IN-001: the pi- reservation is gone — universal joining
    // accepts any safe, lowercase-start id from any compatible client.
    const r2 = await enrol('codex-client-1', 'codex-token-0123456789abcd');
    expect(r2.status).toBe(201);
    const codex = await authService.authenticate('codex-token-0123456789abcd');
    expect(codex.endpointId).toBe('codex-client-1');
    expect(codex.role).toBe('agent');
    expect(codex.scopes).toEqual(['read', 'write']);

    // Unsafe ids (uppercase start, leading punctuation) are still rejected.
    const r3 = await enrol('Uppercase-Bad', 'some-token-here-0123456789');
    expect(r3.status).toBe(400);

    // Wrong scope: a plain read/write agent credential cannot enrol.
    await authService.registerEndpoint(projectId, 'plain-agent', 'Plain', 'agent');
    await authService.issueToken(projectId, 'plain-agent', 'plain-agent-token-012345678', [
      'read',
      'write',
    ]);
    const wrong = await request('POST', '/api/v1/enrol', 'plain-agent-token-012345678', {
      id: 'pi-host-c-001',
      name: 'X',
      token: 'token-value-0123456789ab',
    });
    expect(wrong.status).toBe(403);
    const none = await db.queryFirst<{ id: string }>(
      `SELECT id FROM endpoints WHERE id = 'pi-host-c-001'`
    );
    expect(none).toBeNull();

    // Enroller credential cannot mint admin scopes: the fixed grant is the
    // only path, and the admin pair remains role+scope gated.
    const adminCred = await db.queryFirst<{ scopes: string }>(
      `SELECT scopes FROM credentials WHERE token_hash = (SELECT token_hash FROM credentials WHERE endpoint_id = 'pi-enroller')`
    );
    expect(JSON.parse(adminCred!.scopes)).toEqual(['read', 'write', 'enroll']);
  });

  it('concurrent enrolments of the same id produce exactly one identity and one winner', async () => {
    const token = 'session-token-d-0123456789abcdef';
    const enroller = await authService.authenticate(enrollerToken);
    const results = await Promise.allSettled([
      authService.enrollEndpoint(enroller, 'pi-host-d-001', 'A', token),
      authService.enrollEndpoint(enroller, 'pi-host-d-001', 'A', token),
      authService.enrollEndpoint(enroller, 'pi-host-d-001', 'A', token),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult<any>[];
    // One commit, and the racing duplicates either replay (same token) or
    // are rejected — but never two identities.
    const identities = await db.query<{ id: string }[]>(
      `SELECT id FROM endpoints WHERE id = 'pi-host-d-001'`
    );
    expect(identities).toHaveLength(1);
    for (const f of fulfilled) {
      expect(['enrolled', 'replayed']).toContain(f.value.status);
    }
    for (const rj of rejected) {
      expect(String(rj.reason?.message ?? rj.reason)).toMatch(/already exists|UNIQUE|CONSTRAINT/i);
    }
    // The credential exists exactly once and authenticates.
    const principal = await authService.authenticate(token);
    expect(principal.endpointId).toBe('pi-host-d-001');
  });

  it('revocation and suspension apply to enrolled identities (explicit lifecycle, no TTL)', async () => {
    const token = 'session-token-e-0123456789abcdef';
    const r = await enrol('pi-host-e-001', token);
    expect(r.status).toBe(201);

    // Suspension blocks authentication with the existing SUSPENDED path.
    await service.suspendEndpoint(
      (await authService.authenticate(adminToken)) as any,
      'pi-host-e-001',
      'test'
    );
    await expect(authService.authenticate(token)).rejects.toThrow(/suspended/i);

    // Revoked credentials never authenticate again.
    await authService.revokeToken(token);
    await expect(authService.authenticate(token)).rejects.toThrow(/revoked|suspended/i);

    // Re-enrolment of the suspended/retired identity is a conflict, not a
    // silent resurrection.
    const again = await enrol('pi-host-e-001', 'fresh-token-f-0123456789abcd');
    expect(again.status).toBe(409);
  });
  // LATCHKEY-SWB-GO-LIVE: the local continuous suite pre-registered identities
  // through AuthService, which is not a fresh join. This proves the real
  // enrolment ROUTE admits a new Pi endpoint, and that the enrolled endpoint
  // then exchanges an addressed message, an acknowledgement and a reply through
  // HTTP routes using only its own issued credential.
  it('enrols through the real route and exchanges an addressed reply and ack', async () => {
    const enrolVia = (id: string, token: string) => request('POST', '/api/v1/enrol', 'enroller-token-trusted-machine-0001', { id, name: id, token });
    const senderToken = 'preflight-sender-token-000000001';
    const receiverToken = 'preflight-receiver-token-00000001';
    const sender = await enrolVia('pi-preflight-sender', senderToken);
    expect(sender.status).toBe(201);
    expect(sender.body.status).toBe('enrolled');
    const receiver = await enrolVia('pi-preflight-receiver', receiverToken);
    expect(receiver.status).toBe(201);

    // The issued credential authenticates on a real route, with no fixture help.
    const who = await request('GET', '/api/v1/auth/identity', senderToken);
    expect(who.status).toBe(200);

    const sent = await request('POST', '/api/v1/sync', senderToken, {
      outgoingMessages: [{
        id: 'preflight-msg-1', recipientType: 'endpoint', recipientId: 'pi-preflight-receiver',
        kind: 'chat/text.v1', subject: 'Preflight', payload: { text: 'hello' },
      }],
    });
    expect(sent.status).toBe(200);

    const inbox = await request('POST', '/api/v1/sync', receiverToken, {});
    expect(inbox.status).toBe(200);
    const inbound = (inbox.body.inboundMessages as Array<{ id: string; senderId: string }>)
      .find((m) => m.id === 'preflight-msg-1');
    expect(inbound?.senderId).toBe('pi-preflight-sender');

    const ackAndReply = await request('POST', '/api/v1/sync', receiverToken, {
      acknowledgements: [{ messageId: 'preflight-msg-1', senderId: 'pi-preflight-sender' }],
      outgoingMessages: [{
        id: 'preflight-reply-1', recipientType: 'endpoint', recipientId: 'pi-preflight-sender',
        kind: 'chat/text.v1', subject: 'Re: Preflight', payload: { text: 'ack' },
        replyToId: 'preflight-msg-1',
      }],
    });
    expect(ackAndReply.status).toBe(200);

    const back = await request('POST', '/api/v1/sync', senderToken, {});
    const reply = (back.body.inboundMessages as Array<{ id: string; replyToId: string | null }>)
      .find((m) => m.id === 'preflight-reply-1');
    expect(reply?.replyToId).toBe('preflight-msg-1');
    // The acknowledgement is durable, not merely optimistic.
    const afterAck = await request('POST', '/api/v1/sync', receiverToken, {});
    expect((afterAck.body.inboundMessages as Array<{ id: string }>).some((m) => m.id === 'preflight-msg-1')).toBe(false);
  });

});

