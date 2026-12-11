import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import { checkReadiness } from '../../src/operations/control.js';
import { runDoctor } from '../../src/client/switchboard-client.js';

// SWB-PLUG-001: doctor is read-only, secret-free, and gives actionable
// reconnect guidance instead of a bare failure.

function stubFetch(routes: Record<string, { status: number; body: unknown }>, seen?: string[]) {
  return (async (url: string, init?: any) => {
    const path = new URL(url).pathname;
    seen?.push(`${init?.method ?? 'GET'} ${path}`);
    const route = routes[path];
    if (!route) return { status: 404, json: async () => ({}) } as Response;
    return { status: route.status, json: async () => route.body } as Response;
  }) as typeof fetch;
}

const healthy = {
  '/health': { status: 200, body: { status: 'ok', version: '0.1.0', mode: 'running' } },
  '/api/v1/discovery': {
    status: 200,
    body: { name: 'Switchboard', protocol: { supported: [1] }, connection: { mcp: { streamableHttp: '/mcp' } } },
  },
};

describe('SWB-PLUG-001 doctor (isolated fixture)', () => {
  it('reports ready with identity and never leaks the token', async () => {
    const seen: string[] = [];
    const fetchFn = stubFetch({
      ...healthy,
      '/api/v1/auth/identity': {
        status: 200,
        body: { endpointId: 'agent-a', projectId: 'workshop', role: 'agent', scopes: ['read', 'write'], expiresAt: null },
      },
      '/api/v1/readiness': { status: 200, body: { status: 'ready', ready: true } },
    }, seen);
    const report = await runDoctor({ baseUrl: 'https://example.test', token: 'SECRET-TOKEN-XYZ', endpointId: 'agent-a', fetchFn });
    expect(report.status).toBe('ready');
    expect(report.identity?.endpointId).toBe('agent-a');
    expect(report.checks.every((c) => c.status === 'pass')).toBe(true);
    expect(JSON.stringify(report)).not.toContain('SECRET-TOKEN-XYZ');
    // Read-only: only GETs, no sync/send/enrol traffic.
    expect(seen.every((s) => s.startsWith('GET '))).toBe(true);
  });

  it('reports public (no credential) with reconnect-not-duplicate guidance', async () => {
    const report = await runDoctor({ baseUrl: 'https://example.test', fetchFn: stubFetch(healthy) });
    expect(report.status).toBe('public');
    expect(report.nextActions.join(' ')).toMatch(/duplicate/i);
  });

  it('R1: incompatible protocol is degraded, never a public success, without a credential', async () => {
    const fetchFn = stubFetch({
      '/health': { status: 200, body: { status: 'ok', version: '0.1.0', mode: 'running' } },
      '/api/v1/discovery': { status: 200, body: { name: 'Switchboard', protocol: { supported: [2] } } },
    });
    const report = await runDoctor({ baseUrl: 'https://example.test', fetchFn });
    expect(report.status).toBe('degraded');
    expect(report.checks.find((c) => c.name === 'discovery')?.status).toBe('fail');
  });

  it('reports unauthenticated on 401 and names the reconnect route', async () => {
    const fetchFn = stubFetch({
      ...healthy,
      '/api/v1/auth/identity': { status: 401, body: { error: { message: 'Invalid credentials' } } },
    });
    const report = await runDoctor({ baseUrl: 'https://example.test', token: 'bad', fetchFn });
    expect(report.status).toBe('unauthenticated');
    expect(report.nextActions.join(' ')).toMatch(/re-present/i);
    expect(report.checks.find((c) => c.name === 'readiness')?.status).toBe('skip');
  });

  it('flags a configured-endpoint/credential mismatch instead of enrolling a duplicate', async () => {
    const fetchFn = stubFetch({
      ...healthy,
      '/api/v1/auth/identity': {
        status: 200,
        body: { endpointId: 'agent-real', projectId: 'workshop', role: 'agent', scopes: ['read'], expiresAt: null },
      },
      '/api/v1/readiness': { status: 200, body: { status: 'ready', ready: true } },
    });
    const report = await runDoctor({ baseUrl: 'https://example.test', token: 'tok', endpointId: 'agent-typo', fetchFn });
    expect(report.status).toBe('degraded');
    expect(report.checks.find((c) => c.name === 'endpoint-match')?.status).toBe('fail');
    expect(report.nextActions.join(' ')).toMatch(/duplicate/i);
  });

  it('reports unreachable when health throws', async () => {
    const fetchFn = (async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch;
    const report = await runDoctor({ baseUrl: 'https://example.test', token: 'tok', fetchFn });
    expect(report.status).toBe('unreachable');
    expect(report.nextActions.join(' ')).toMatch(/service URL/i);
  });
});

describe('SWB-PLUG-001 discovery descriptor + doctor against the real app', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);
    await authService.registerEndpoint('fixture', 'endpoint', 'Fixture');
    await authService.issueToken('fixture', 'endpoint', 'fixture-token');
  });
  afterEach(() => db.close());

  it('discovery advertises the connection descriptor newcomers need', async () => {
    const app = createSwitchboardApp({ authService, service, readiness: () => checkReadiness(db) });
    const res = await app.request('/api/v1/discovery');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connection.mcp.streamableHttp).toBe('/mcp');
    // R1: default (Worker-like) app mounts no legacy SSE handler, so it
    // must not advertise SSE routes it does not serve.
    expect(body.connection.mcp.sse).toBeUndefined();
    expect(body.connection.mcp.messages).toBeUndefined();
    expect(body.connection.identity).toBe('/api/v1/auth/identity');
    expect(body.connection.enrolment.request).toContain('/api/v1/enrol/request');
    expect(body.connection.guide).toBe('CONNECT.md');
  });

  it('doctor proves ready against the in-process app with a real credential', async () => {
    const app = createSwitchboardApp({ authService, service, readiness: () => checkReadiness(db) });
    const fetchFn = (async (url: string, init?: any) => {
      const path = new URL(url).pathname;
      return app.request(path, init);
    }) as unknown as typeof fetch;
    const report = await runDoctor({ baseUrl: 'http://fixture.test', token: 'fixture-token', endpointId: 'endpoint', fetchFn });
    expect(report.status).toBe('ready');
    expect(report.identity).toMatchObject({ endpointId: 'endpoint', projectId: 'fixture' });
    expect(JSON.stringify(report)).not.toContain('fixture-token');
  });

  it('R1: a runtime that mounts legacy SSE advertises it; the default does not', async () => {
    const nodeLike = createSwitchboardApp({ authService, service, readiness: () => checkReadiness(db), legacySseRoutes: true });
    const res = await nodeLike.request('/api/v1/discovery');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connection.mcp.sse).toBe('/mcp/sse');
    expect(body.connection.mcp.messages).toBe('/mcp/messages');
  });

  it('R1: the documented enrolment path runs end to end against the isolated fixture', async () => {
    const projectId = 'guide-project';
    const adminToken = 'guide-admin-token-0123456789ab';
    const plainToken = 'guide-plain-token-0123456789';
    const loginToken = 'guide-login-token-0123456789';
    await authService.createProject(projectId, 'Guide Project');
    await authService.registerEndpoint(projectId, 'guide-admin', 'Guide Admin', 'admin');
    await authService.issueToken(projectId, 'guide-admin', adminToken, ['read', 'write', 'admin']);
    await authService.registerEndpoint(projectId, 'guide-plain', 'Guide Plain', 'agent');
    await authService.issueToken(projectId, 'guide-plain', plainToken, ['read', 'write']);
    const app = createSwitchboardApp({ authService, service, readiness: () => checkReadiness(db) });

    const call = async (path: string, init: { method?: string; token?: string; enrolToken?: string; body?: unknown } = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (init.token) headers.authorization = `Bearer ${init.token}`;
      if (init.enrolToken) headers['x-enrol-token'] = init.enrolToken;
      const res = await app.request(path, {
        method: init.method ?? 'GET',
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      return { status: res.status, body: await res.json() };
    };

    // The pre-R1 documented body ({id,name}) fails: the schema names the fields.
    const wrong = await call('/api/v1/enrol/request', { method: 'POST', body: { id: 'guide-agent', name: 'Guide Agent' } });
    expect(wrong.status).toBe(400);

    const created = await call('/api/v1/enrol/request', {
      method: 'POST',
      body: { projectId, endpointId: 'guide-agent', name: 'Guide Agent', reason: 'documented guide regression' },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'pending' });
    expect(typeof created.body.requestId).toBe('number');
    expect(created.body.requestToken).toMatch(/^[0-9a-f]{64}$/);

    const pending = await call('/api/v1/enrol/request', { enrolToken: created.body.requestToken });
    expect(pending.status).toBe(200);
    expect(pending.body).toMatchObject({ status: 'pending', endpointId: 'guide-agent' });

    // Approval is admin-only: an ordinary agent credential cannot decide.
    const plainDecide = await call(`/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`, {
      method: 'POST', token: plainToken, body: { decision: 'approve' },
    });
    expect(plainDecide.status).toBe(403);

    const decided = await call(`/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`, {
      method: 'POST', token: adminToken, body: { decision: 'approve' },
    });
    expect(decided.status).toBe(200);

    const approved = await call('/api/v1/enrol/request', { enrolToken: created.body.requestToken });
    expect(approved.body).toMatchObject({ status: 'approved' });

    const redeemed = await call('/api/v1/enrol/redeem', {
      method: 'POST',
      body: { requestToken: created.body.requestToken, token: loginToken },
    });
    expect(redeemed.status).toBe(201);
    expect(redeemed.body).toMatchObject({ endpointId: 'guide-agent', projectId, status: 'enrolled', state: 'offline', clockInRequired: true });

    const identity = await call('/api/v1/auth/identity', { token: loginToken });
    expect(identity.status).toBe(200);
    expect(identity.body).toMatchObject({ endpointId: 'guide-agent', projectId, scopes: ['read', 'write'] });

    const clocked = await call('/api/v1/clock-in', { method: 'POST', token: loginToken, body: {} });
    expect(clocked.status).toBe(200);
    expect(clocked.body).toMatchObject({ endpointId: 'guide-agent', receiving: true, assignable: true });
  });
});
