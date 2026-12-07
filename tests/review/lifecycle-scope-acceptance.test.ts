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
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { D1Adapter, type D1DatabaseLike, type D1PreparedStatement } from '../../src/db/d1-adapter.js';
import type { DatabaseSession } from '../../src/db/database.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import { createSwitchboardMcpServer } from '../../src/mcp/mcp-server.js';
import { EndpointRoleSchema } from '../../src/core/schema.js';
import { OP_SCOPES, SCOPES } from '../../src/core/authorize.js';

/**
 * Storage-profile parity. `d1-double` is the same D1-shaped double the repository uses elsewhere
 * (tests/integration/lifecycle.test.ts): a D1DatabaseLike over in-memory SQLite. It proves the
 * acceptance matrix holds for both adapters — it is NOT workerd/D1 evidence. No miniflare test
 * exists in this repository at this revision.
 */
function createSimulatedD1(): D1DatabaseLike {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const makeStmt = (query: string, boundParams: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T = unknown>(): Promise<T | null> {
      const stmt = rawDb.prepare(query);
      return ((stmt.get(...(boundParams as any[])) ?? null) as T | null);
    },
    async all<T = unknown>(): Promise<{ results?: T[]; success: boolean; meta?: any }> {
      const stmt = rawDb.prepare(query);
      return { results: stmt.all(...(boundParams as any[])) as unknown as T[], success: true, meta: {} };
    },
    async run(): Promise<{ success: boolean; meta?: { changes?: number; last_row_id?: number | bigint } }> {
      const stmt = rawDb.prepare(query);
      const res = stmt.run(...(boundParams as any[]));
      return { success: true, meta: { changes: Number(res.changes), last_row_id: res.lastInsertRowid } };
    },
  });
  return {
    prepare(query: string) {
      return makeStmt(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results: Array<{ results?: T[]; success: boolean; meta?: any }> = [];
      for (const stmt of statements) results.push(await stmt.all<T>());
      return results;
    },
    async exec(query: string) {
      rawDb.exec(query);
      return { count: 1, duration: 1 };
    },
  };
}

describe.each([
  { profile: 'node:sqlite', createSession: () => new SqliteAdapter(':memory:') },
  { profile: 'd1-double', createSession: () => new D1Adapter(createSimulatedD1()) },
])('SWB-LIFECYCLE-001 scope enforcement and lifecycle [$profile]', ({ createSession }) => {
  const projectId = 'proj-lc-001';

  const tokenAgent = 'lc-agent-rw-token';
  const tokenReader = 'lc-observer-read-token';
  const tokenAdmin = 'lc-admin-rw-admin-token';
  const tokenAdminReadOnly = 'lc-admin-read-only-token';

  let db: DatabaseSession;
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
    db = createSession();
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
    await authService.registerEndpoint(projectId, 'agent-watch', 'Watcher', 'observer');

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

  // --- MCP parity: the same domain authorizer must gate both transports ------

  const mcpCall = async (token: string, tool: string, args: Record<string, unknown>) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const principal = await authService.authenticate(token);
    const server = createSwitchboardMcpServer(service, principal);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'review-probe', version: '0.0.0' }, { capabilities: {} });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      const result: any = await client.callTool({ name: tool, arguments: args });
      const text = Array.isArray(result.content)
        ? result.content.map((c: any) => c.text ?? '').join('\n')
        : '';
      return { isError: result.isError === true, text, content: result.content };
    } finally {
      await client.close();
      await server.close();
    }
  };

  it('AC-13: MCP send is gated by the same write scope as HTTP', async () => {
    const denied = await mcpCall(tokenReader, 'send_message', {
      id: 'lc-mcp-send-1',
      recipient_type: 'endpoint',
      recipient_id: 'agent-b',
      kind: 'task.dispatch.v1',
      subject: 'MCP scope probe',
      payload: JSON.stringify({ probe: true }),
    });
    expect(denied.isError, 'MCP send must fail with a read-only credential').toBe(true);
    expect(denied.text).toMatch(/FORBIDDEN|write/i);

    const allowed = await mcpCall(tokenAgent, 'send_message', {
      id: 'lc-mcp-send-2',
      recipient_type: 'endpoint',
      recipient_id: 'agent-b',
      kind: 'task.dispatch.v1',
      subject: 'MCP scope probe allowed',
      payload: JSON.stringify({ probe: true }),
    });
    expect(allowed.isError, 'a write credential must still be able to send over MCP').toBe(false);
  });

  it('AC-13b: MCP retire is admin-gated, not merely write-gated', async () => {
    const denied = await mcpCall(tokenAgent, 'retire_endpoint', {
      endpoint_id: 'agent-b',
      reason: 'MCP retire probe',
    });
    expect(denied.isError, 'a non-admin write credential must not retire over MCP').toBe(true);
    expect(denied.text).toMatch(/admin/i);
  });

  // --- Default-deny coverage guard ------------------------------------------

  it('AC-14: every domain operation declares a scope and every declared scope is real', () => {
    const prototype = Object.getOwnPropertyNames(SwitchboardService.prototype);
    const asyncOps = prototype.filter((name) => {
      if (name === 'constructor' || name.startsWith('_')) return false;
      const descriptor = Object.getOwnPropertyDescriptor(SwitchboardService.prototype, name);
      return typeof descriptor?.value === 'function' && descriptor.value.constructor.name === 'AsyncFunction';
    });

    const declared = Object.keys(OP_SCOPES);
    // `processSingleMessage` is TS-private and reachable only through
    // sendMessage() and the write-gated outbound loop in sync() (service.ts:158, 446).
    const INTERNAL_ONLY = ['processSingleMessage'];
    const undeclared = asyncOps.filter((op) => !declared.includes(op) && !INTERNAL_ONLY.includes(op));
    expect(undeclared, 'every domain operation must declare a scope (default-deny)').toEqual([]);

    for (const op of declared) {
      expect(SCOPES as readonly string[], `OP_SCOPES declares an unknown scope for '${op}'`).toContain(
        OP_SCOPES[op]
      );
    }

    // Credential operations are authority-bearing: they must go through the same
    // declaration table rather than ad-hoc role checks in the HTTP layer.
    // `revokeToken` is deliberately absent from this list: at this revision it has no route, no
    // MCP tool and no internal caller (src/auth/auth-service.ts:275, zero call sites), so nothing
    // is reachable through it. The guard below fails if it ever becomes reachable undeclared.
    const credentialOps = ['issueToken', 'rotateToken', 'registerEndpoint', 'housekeeping'];
    const undeclaredCredentials = credentialOps.filter((op) => !declared.includes(op));
    expect(
      undeclaredCredentials,
      'reachable credential operations must declare a required scope in the single authorizer'
    ).toEqual([]);

    const revokeRoutes = (app.routes ?? []).filter((route: { path: string }) =>
      /revoke/i.test(route.path)
    );
    if (revokeRoutes.length > 0) {
      expect(
        declared,
        'revocation became reachable, so it must declare a scope like every other operation'
      ).toContain('revokeToken');
    }

    // Contract: `dispatch` is reserved and deliberately not wired in this slice.
    const dispatchOps = declared.filter((op) => OP_SCOPES[op] === 'dispatch');
    expect(dispatchOps, 'dispatch must stay unwired until a dispatch operation exists').toEqual([]);
  });

  // --- Suspension is enforceable, distinct and non-self-clearable -----------

  it('AC-15: a suspended credential is refused with SUSPENDED and works again after reactivation', async () => {
    const suspended = await call('/api/v1/admin/endpoints/agent-b/suspend', {
      method: 'POST',
      token: tokenAdmin,
      body: { reason: 'lifecycle acceptance' },
    });
    expect(suspended.status).toBe(200);

    const refused = await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' });
    expect(refused.status, 'a suspended credential must not read').toBe(403);
    expect((await refused.json()).error.code).toBe('SUSPENDED');

    const reactivated = await call('/api/v1/admin/endpoints/agent-b/reactivate', {
      method: 'POST',
      token: tokenAdmin,
    });
    expect(reactivated.status).toBe(200);

    const allowed = await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' });
    expect(allowed.status, 'reactivation must restore the same credential').toBe(200);
  });

  it('AC-16: presence cannot clear a suspension, and lifecycle states are not presence states', async () => {
    await call('/api/v1/admin/endpoints/agent-b/suspend', {
      method: 'POST',
      token: tokenAdmin,
      body: { reason: 'lifecycle acceptance' },
    });

    const attempt = await call('/api/v1/status', {
      method: 'PUT',
      token: 'lc-agent-b-rw-token',
      body: { state: 'available', description: 'trying to self-clear' },
    });
    expect(attempt.status, 'a suspended endpoint must not be able to write presence').toBeGreaterThanOrEqual(400);

    const stillSuspended = await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' });
    expect(stillSuspended.status, 'suspension must survive the presence attempt').toBe(403);
    expect((await stillSuspended.json()).error.code).toBe('SUSPENDED');

    const override = await call('/api/v1/status', {
      method: 'PUT',
      token: tokenAdmin,
      body: { state: 'suspended' },
    });
    expect(override.status, 'lifecycle states must not be settable through the presence API').toBeGreaterThanOrEqual(400);
  });

  it('AC-19: revoked, suspended and insufficient-scope failures are distinguishable', async () => {
    const revokedToken = 'lc-agent-b-revoked-token';
    await authService.issueToken(projectId, 'agent-b', revokedToken, ['read', 'write']);
    await authService.revokeToken(revokedToken);

    const revoked = await call('/api/v1/inbox', { token: revokedToken });
    expect(revoked.status, 'revoked is a re-authentication failure').toBe(401);
    expect((await revoked.json()).error.code).toBe('UNAUTHORIZED');

    await call('/api/v1/admin/endpoints/agent-b/suspend', {
      method: 'POST',
      token: tokenAdmin,
      body: { reason: 'lifecycle acceptance' },
    });
    const suspended = await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' });
    expect(suspended.status, 'suspended is a wait-and-retry failure').toBe(403);
    const suspendedBody = await suspended.json();
    expect(suspendedBody.error.code).toBe('SUSPENDED');
    expect(suspendedBody.error.code).not.toBe('UNAUTHORIZED');

    const insufficient = await call('/api/v1/messages', {
      method: 'POST',
      token: tokenReader,
      body: message(),
    });
    expect(insufficient.status, 'insufficient scope is an authority failure').toBe(403);
    const insufficientBody = await insufficient.json();
    expect(insufficientBody.error.code).toBe('FORBIDDEN');
    expect(insufficientBody.error.message).toMatch(/write/i);
  });

  // --- Sync must stay usable for read-only callers --------------------------

  it('AC-18: sync denies outbound writes per item without blocking inbound reads', async () => {
    const sent = await call('/api/v1/messages', { method: 'POST', token: tokenAgent, body: message({ recipientId: 'agent-obs' }) });
    expect(sent.status).toBe(201);

    const res = await call('/api/v1/sync', {
      method: 'POST',
      token: tokenReader,
      body: { outgoingMessages: [message({ id: 'lc-sync-out-1' })] },
    });
    expect(res.status, 'sync itself must remain available to a read-only caller').toBe(200);
    const body = await res.json();
    const error = (body.errors ?? []).find((e: any) => e.id === 'lc-sync-out-1');
    expect(error, 'the outbound item must be refused per item').toBeTruthy();
    expect(error.code).toBe('FORBIDDEN');
    expect(Array.isArray(body.inboundMessages), 'inbound delivery still works').toBe(true);
    expect(body.storedReceipts, 'the denied item must not produce a receipt').toEqual([]);

    const leaked = await db.queryFirst<{ n: number }>(
      `SELECT COUNT(*) AS n FROM messages WHERE id = ?`,
      ['lc-sync-out-1']
    );
    expect(leaked?.n ?? 0, 'a denied outbound item must not be stored').toBe(0);
  });

  // --- Observer is readonly by construction, not by convention --------------

  it('AC-20: an observer credential cannot be issued with write, even when write is requested', async () => {
    let issued = true;
    try {
      await authService.issueToken(projectId, 'agent-watch', 'lc-observer-write-attempt', ['read', 'write']);
    } catch {
      issued = false;
    }

    const res = await call('/api/v1/messages', {
      method: 'POST',
      token: 'lc-observer-write-attempt',
      body: message(),
    });
    if (!issued) {
      expect(res.status, 'a refused observer write token must not authenticate').toBe(401);
      return;
    }

    expect(res.status, 'observer must remain read-only after issuance').toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  // --- Suspension is self-service safe and reactivation is not --------------

  it('AC-21: an endpoint may suspend itself but cannot reactivate itself', async () => {
    const selfSuspend = await call('/api/v1/admin/endpoints/agent-b/suspend', {
      method: 'POST',
      token: 'lc-agent-b-rw-token',
      body: { reason: 'self suspension for maintenance' },
    });
    expect(selfSuspend.status, 'self-suspend must be allowed').toBe(200);

    const blocked = await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' });
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).error.code).toBe('SUSPENDED');

    const selfReactivate = await call('/api/v1/admin/endpoints/agent-b/reactivate', {
      method: 'POST',
      token: 'lc-agent-b-rw-token',
    });
    expect(selfReactivate.status, 'self-reactivation would defeat suspension').toBe(403);

    const adminReactivate = await call('/api/v1/admin/endpoints/agent-b/reactivate', {
      method: 'POST',
      token: tokenAdmin,
    });
    expect(adminReactivate.status).toBe(200);
    expect((await call('/api/v1/inbox', { token: 'lc-agent-b-rw-token' })).status).toBe(200);
  });

  // --- Credential authority: narrowing, escalation, parity, lockout ---------

  it('AC-22: self-service rotation may narrow but never escalate', async () => {
    const narrowed = await call('/api/v1/auth/rotate', {
      method: 'POST',
      token: 'lc-agent-b-rw-token',
      body: { newToken: 'lc-agent-b-narrowed', oldToken: 'lc-agent-b-rw-token', scopes: ['read'] },
    });
    expect(narrowed.status, 'narrowing must be allowed').toBe(200);

    const escalate = await call('/api/v1/auth/rotate', {
      method: 'POST',
      token: 'lc-agent-b-narrowed',
      body: {
        newToken: 'lc-agent-b-escalated',
        oldToken: 'lc-agent-b-narrowed',
        scopes: ['read', 'write'],
      },
    });
    expect(escalate.status, 'escalation through rotation must be refused').toBe(403);
    expect((await escalate.json()).error.message).toMatch(/escalate|scope/i);

    expect(
      (await call('/api/v1/messages', { method: 'POST', token: 'lc-agent-b-narrowed', body: message() }))
        .status,
      'the narrowed credential must really be read-only'
    ).toBe(403);
  });

  it('AC-23: cross-endpoint rotation needs the admin role and the admin scope', async () => {
    const roleOnly = await call('/api/v1/auth/rotate', {
      method: 'POST',
      token: tokenAdminReadOnly,
      body: { endpointId: 'agent-a', newToken: 'lc-hijack-attempt', scopes: ['read', 'write'] },
    });
    expect(roleOnly.status, 'an admin role without the admin scope must not rotate others').toBe(403);

    const withScope = await call('/api/v1/auth/rotate', {
      method: 'POST',
      token: tokenAdmin,
      body: { endpointId: 'agent-a', newToken: 'lc-a-rotated-by-admin' },
    });
    expect(withScope.status, 'admin role + admin scope may rotate another endpoint').toBe(200);

    expect(
      (await call('/api/v1/inbox', { token: 'lc-a-rotated-by-admin' })).status,
      'the administratively rotated credential must be usable'
    ).toBe(200);
  });

  it('AC-24: MCP rotate_credential is self-only and cannot widen scopes', async () => {
    const res = await mcpCall(tokenReader, 'rotate_credential', {
      new_token: 'lc-obs-rotated',
      old_token: tokenReader,
    });
    expect(res.isError, res.text).toBe(false);
    expect(JSON.parse(res.text).endpointId, 'MCP rotation is bound to the calling endpoint').toBe(
      'agent-obs'
    );

    const stillReadOnly = await call('/api/v1/messages', {
      method: 'POST',
      token: 'lc-obs-rotated',
      body: message(),
    });
    expect(stillReadOnly.status, 'MCP rotation must not confer write').toBe(403);
    expect((await call('/api/v1/inbox', { token: 'lc-obs-rotated' })).status).toBe(200);
  });

  it('AC-25: a pre-existing admin credential without the admin scope is refused issuance', async () => {
    const res = await call('/api/v1/admin/tokens', {
      method: 'POST',
      token: tokenAdminReadOnly,
      body: { endpointId: 'agent-b', token: 'lc-minted-by-narrow-admin' },
    });
    expect(res.status, 'no admin scope means no credential issuance').toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');

    expect(
      (await call('/api/v1/inbox', { token: tokenAdminReadOnly })).status,
      'its ordinary read access must still work — this is a narrowing, not a lockout of the role'
    ).toBe(200);
  });

  it('AC-27: every declared operation is enforced, or exempted for a stated reason', async () => {
    const { readFileSync } = await import('node:fs');
    const sources = ['src/core/service.ts', 'src/http/app.ts', 'src/mcp/mcp-server.ts']
      .map((p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8'))
      .join('\n');

    // A declaration with no call site is decoration. These two are legitimately different:
    // `sync` is composite (inbound read via hasScope, per-section write via hasScope) and
    // `revokeToken` is unreachable — declared in an earlier draft, removed again at ed43714,
    // and either way it must not reappear without enforcement (AC-14 fails if it becomes
    // reachable through an HTTP route).
    const EXEMPT: Record<string, string> = {
      sync: 'composite: hasScope(read) for inbound, hasScope(write) per outbound section',
      revokeToken: 'unreachable: no route, no MCP tool, no caller in src/',
      // SWB-ENROL-002: enrolment is deliberately dual-authority — the issued
      // 'enroll' scope (via hasScope inside the gate) OR an owner enrolment
      // election resolved from durable state. It is enforced, just not by a
      // bare requireOp call, so the assertion below pins the real call site.
      enrollAgent:
        'dual authority: AuthService.requireEnrolAuthority(principal) — enroll scope or owner election',
    };

    const unenforced = Object.keys(OP_SCOPES).filter((op) => {
      if (EXEMPT[op]) return false;
      return !new RegExp(`requireOp\\(\\s*principal,\\s*'${op}'`).test(sources);
    });
    expect(unenforced, 'an operation declares a scope but nothing enforces it').toEqual([]);

    // SWB-ENROL-002: because enrolment is exempt from the bare requireOp
    // pattern, the dual-authority gate must remain a real, reachable call site
    // in the enrolment route — an exemption must never become a hole.
    const enrolRoute = sources.slice(sources.indexOf("app.post('/api/v1/enrol'"));
    expect(
      enrolRoute.slice(0, 1200),
      'the enrolment route must authorize through the dual-authority gate'
    ).toMatch(/auth\.requireEnrolAuthority\(principal\)/);

    // The composite gate must stay declared; the reserved one may legitimately be absent.
    expect(OP_SCOPES, "'sync' must stay declared").toHaveProperty('sync');

    // If either exempted operation is declared, it must be because it is genuinely exempt.
    for (const op of Object.keys(EXEMPT)) {
      if (op in OP_SCOPES) {
        expect(EXEMPT[op].length, `${op} is declared, so its exemption needs a reason`).toBeGreaterThan(
          20
        );
      }
    }
  });

  it('AC-26: registration requires the admin authority, not merely an admin role', async () => {
    const roleOnly = await call('/api/v1/admin/endpoints', {
      method: 'POST',
      token: tokenAdminReadOnly,
      body: { id: 'agent-sneaky', name: 'Sneaky', role: 'agent' },
    });
    expect(roleOnly.status, 'role-only admin must not register endpoints').toBe(403);

    const withScope = await call('/api/v1/admin/endpoints', {
      method: 'POST',
      token: tokenAdmin,
      body: { id: 'agent-legit', name: 'Legit', role: 'observer' },
    });
    expect(withScope.status, 'admin role + admin scope may register').toBe(201);
  });
});
