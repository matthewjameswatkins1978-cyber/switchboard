/**
 * SWB-LIFECYCLE-001 — independent reviewer acceptance tests (scope enforcement / lifecycle).
 *
 * Owner: Pi #2 reviewer branch `review/swb-lifecycle-001`. Tests only: this file never modifies
 * implementation. Base revision: a9fb6d472682219b7ddffe9c600c244b68d655d8.
 *
 * Contract under test (confirmed by lead, seq 8):
 *  - scopes read|write|dispatch|admin; roles agent|service|human|admin|observer(new)
 *  - observer = read only; send/ack/status-update/channel-mutate require `write`
 *  - admin operations require admin role AND `admin` scope
 *  - one domain-layer authorizer consumed by both HTTP and MCP
 *  - retired is terminal, admin-only retire (no self-retire), issuance refuses retired/suspended
 *  - downward-only credential narrowing on rotate (the engine already accepts it; only *effective*
 *    privilege reduction depends on the write gate, so AC-09 fails on the second assertion on base)
 *
 * Expected status on the BASE revision (evidence baseline, before the lead's implementation):
 *  - RED:   AC-00, AC-01, AC-02, AC-03, AC-06, AC-08, AC-09, AC-10, AC-12
 *  - GREEN: AC-04, AC-05, AC-07, AC-11, AC-17 (these guard against over-restriction/regression)
 * A red test here is a real, verified gap, not a broken test: it drives the implementation.
 *
 * Deferred (see docs/review/SWB-LIFECYCLE-001-threat-model.md §5): suspend/reactivate end-to-end,
 * distinct SUSPENDED code, route/MCP scope-declaration coverage guard, D1-profile re-run — the lead
 * has not published those route names/codes yet, and this reviewer will not invent a contract.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import { EndpointRoleSchema } from '../../src/core/schema.js';

describe('SWB-LIFECYCLE-001 scope enforcement and lifecycle', () => {
  const projectId = 'proj-lc-001';

  const tokenAgent = 'lc-agent-rw-token';
  const tokenReader = 'lc-observer-read-token';
  const tokenAdmin = 'lc-admin-rw-admin-token';
  const tokenAdminReadOnly = 'lc-admin-read-only-token';

  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  let app: any;

  type CallOptions = { method?: string; token?: string; body?: unknown };
  const call = async (path: string, options: CallOptions = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    return app.fetch(
      new Request(`http://localhost${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      })
    );
  };

  const message = (overrides: Record<string, unknown> = {}) => ({
    id: `lc-msg-${Math.random().toString(36).slice(2, 10)}`,
    recipientType: 'endpoint',
    recipientId: 'agent-b',
    kind: 'task.dispatch.v1',
    subject: 'Lifecycle acceptance probe',
    payload: { probe: true },
    ...overrides,
  });

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    await authService.createProject(projectId, 'Lifecycle Review Project');
    await authService.registerEndpoint(projectId, 'agent-a', 'Agent A', 'agent');
    await authService.registerEndpoint(projectId, 'agent-b', 'Agent B', 'agent');
    // Read-only participant, registered as `agent` on base because `observer` does not exist yet.
    await authService.registerEndpoint(projectId, 'agent-obs', 'Observer', 'agent');
    await authService.registerEndpoint(projectId, 'agent-admin', 'Admin', 'admin');
    await authService.registerEndpoint(projectId, 'agent-admin-ro', 'Admin Read Only', 'admin');

    await authService.issueToken(projectId, 'agent-a', tokenAgent, ['read', 'write']);
    await authService.issueToken(projectId, 'agent-b', 'lc-agent-b-rw-token', ['read', 'write']);
    await authService.issueToken(projectId, 'agent-obs', tokenReader, ['read']);
    await authService.issueToken(projectId, 'agent-admin', tokenAdmin, ['read', 'write', 'admin']);
    await authService.issueToken(projectId, 'agent-admin-ro', tokenAdminReadOnly, ['read']);

    app = createSwitchboardApp({ authService, service, rateLimitMaxPerMinute: 1000 });
  });

  // --- Role vocabulary -------------------------------------------------------

  it('AC-00: role vocabulary admits `observer`', () => {
    expect(EndpointRoleSchema.safeParse('observer').success).toBe(true);
  });

  // --- Write gate: send / ack / status / channel mutation --------------------

  it('AC-01: a read-scoped credential cannot send', async () => {
    const res = await call('/api/v1/messages', { method: 'POST', token: tokenReader, body: message() });
    expect(res.status, 'read-scoped send must be refused').toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toMatch(/write/i);
  });

  it('AC-02: a read-scoped credential cannot acknowledge', async () => {
    const sent = await call('/api/v1/messages', {
      method: 'POST',
      token: tokenAgent,
      body: message({ recipientId: 'agent-obs' }),
    });
    expect(sent.status).toBe(201);
    const receipt = await sent.json();

    const res = await call('/api/v1/acknowledgements', {
      method: 'POST',
      token: tokenReader,
      body: { messageId: receipt.messageId, senderId: receipt.senderId },
    });
    expect(res.status, 'read-scoped ack must be refused').toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  it('AC-03: a read-scoped credential cannot update presence', async () => {
    const res = await call('/api/v1/status', {
      method: 'PUT',
      token: tokenReader,
      body: { state: 'busy', description: 'attempted write' },
    });
    expect(res.status, 'read-scoped status update must be refused').toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  it('AC-08: a read-scoped credential cannot create or mutate a channel', async () => {
    const created = await call('/api/v1/channels', {
      method: 'POST',
      token: tokenAgent,
      body: { id: 'lc-ch-1', name: 'Lifecycle Channel', members: ['agent-a'] },
    });
    expect(created.status).toBe(201);

    const create = await call('/api/v1/channels', {
      method: 'POST',
      token: tokenReader,
      body: { id: 'lc-ch-rogue', name: 'Rogue', members: ['agent-obs'] },
    });
    expect(create.status, 'read-scoped channel creation must be refused').toBe(403);

    const addMember = await call('/api/v1/channels/lc-ch-1/members', {
      method: 'POST',
      token: tokenReader,
      body: { endpointId: 'agent-b' },
    });
    expect(addMember.status, 'read-scoped membership mutation must be refused').toBe(403);
  });

  // --- Read gate must not over-restrict -------------------------------------

  it('AC-04: a read-scoped credential can read its inbox', async () => {
    const res = await call('/api/v1/inbox', { token: tokenReader });
    expect(res.status).toBe(200);
  });

  it('AC-05: a read-scoped credential can read a message addressed to it', async () => {
    const sent = await call('/api/v1/messages', {
      method: 'POST',
      token: tokenAgent,
      body: message({ recipientId: 'agent-obs' }),
    });
    const receipt = await sent.json();

    const res = await call(`/api/v1/messages/${receipt.messageId}?senderId=agent-a`, {
      token: tokenReader,
    });
    expect(res.status).toBe(200);
  });

  // --- Admin operations need admin role AND admin scope ----------------------

  it('AC-06: an admin role holding only read scope cannot mint credentials', async () => {
    const res = await call('/api/v1/admin/tokens', {
      method: 'POST',
      token: tokenAdminReadOnly,
      body: { endpointId: 'agent-b', token: 'lc-minted-by-readonly-admin' },
    });
    expect(res.status, 'admin writes require the admin scope, not only the admin role').toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  it('AC-07: a write-scoped non-admin still cannot retire endpoints', async () => {
    const res = await call('/api/v1/admin/endpoints/agent-b/retire', {
      method: 'POST',
      token: tokenAgent,
      body: { reason: 'unauthorised retire probe' },
    });
    expect(res.status).toBe(403);
  });

  // --- Credential narrowing --------------------------------------------------

  it('AC-09: self-service rotation may narrow scopes downward', async () => {
    const narrowed = 'lc-agent-narrowed-token';
    const res = await call('/api/v1/auth/rotate', {
      method: 'POST',
      token: tokenAgent,
      body: { newToken: narrowed, oldToken: tokenAgent, scopes: ['read'] },
    });
    expect(res.status, 'downward-only narrowing must succeed for incident response').toBe(200);

    const sendWithNarrowed = await call('/api/v1/messages', {
      method: 'POST',
      token: narrowed,
      body: message(),
    });
    expect(sendWithNarrowed.status, 'the narrowed credential must have lost write').toBe(403);
  });

  // --- Retired is terminal ---------------------------------------------------

  it('AC-10: credential issuance refuses a retired endpoint', async () => {
    const retired = await call('/api/v1/admin/endpoints/agent-b/retire', {
      method: 'POST',
      token: tokenAdmin,
      body: { reason: 'lifecycle acceptance' },
    });
    expect(retired.status).toBe(200);

    const res = await call('/api/v1/admin/tokens', {
      method: 'POST',
      token: tokenAdmin,
      body: { endpointId: 'agent-b', token: 'lc-resurrect-retired' },
    });
    expect(res.status, 'issuing to a retired endpoint must be refused').toBeGreaterThanOrEqual(400);
    expect((await res.json()).error.message).toMatch(/retired/i);
  });

  it('AC-11: a retired endpoint credential is rejected', async () => {
    await call('/api/v1/admin/endpoints/agent-b/retire', {
      method: 'POST',
      token: tokenAdmin,
      body: { reason: 'lifecycle acceptance' },
    });
    const res = await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' });
    expect(res.status).toBe(401);
  });

  it('AC-12: an endpoint cannot retire itself', async () => {
    const res = await call('/api/v1/admin/endpoints/agent-a/retire', {
      method: 'POST',
      token: tokenAgent,
      body: { reason: 'self-retire probe' },
    });
    expect(res.status, 'permanent self-retirement must require an admin').toBe(403);
  });

  // --- Retirement must not silently lose coordination state ------------------

  it('AC-17: retirement preserves message history and never leaves silent in-flight deliveries', async () => {
    const sent = await call('/api/v1/messages', { method: 'POST', token: tokenAgent, body: message() });
    const receipt = await sent.json();

    await call('/api/v1/admin/endpoints/agent-b/retire', {
      method: 'POST',
      token: tokenAdmin,
      body: { reason: 'drain-then-retire acceptance' },
    });

    const history = await call(`/api/v1/messages/${receipt.messageId}?senderId=agent-a`, {
      token: tokenAgent,
    });
    expect(history.status, 'retirement must not erase message history').toBe(200);

    const pending = await db.queryFirst<{ n: number }>(
      `SELECT COUNT(*) AS n FROM message_deliveries
        WHERE recipient_id = ? AND project_id = ? AND status = 'STORED'`,
      ['agent-b', projectId]
    );
    expect(pending?.n ?? 0, 'no delivery may remain silently in flight after retirement').toBe(0);
  });

  // --- Deferred until the lead publishes these shapes ------------------------

  describe.skip('deferred: suspension / reactivation / coverage guard', () => {
    it.todo('AC-13: MCP send/ack/retire obey the same domain authorizer as HTTP');
    it.todo('AC-14: every HTTP route and MCP tool declares a required scope (default-deny)');
    it.todo('AC-15: a suspended credential is refused with a distinct SUSPENDED code');
    it.todo('AC-16: presence API cannot overwrite a suspended/retired lifecycle state');
    it.todo('AC-19: revoked/expired (401), suspended (403 SUSPENDED), insufficient scope (403 FORBIDDEN+scope) are distinguishable');
  });
});
