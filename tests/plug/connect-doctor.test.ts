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
});
