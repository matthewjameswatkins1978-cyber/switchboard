import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';

// SWB-AUTH-FINISH-001: self-identity, authoritative expiry, overlapping
// issuance, duplicate-issuance prevention. Fictional fixture tokens only.
describe('Auth finish: identity, expiry, overlapping issuance', () => {
  let authService: AuthService;
  let app: any;

  const project = 'workshop';
  const adminTok = 'fx-admin-bootstrap-token';
  const durableTok = 'fx-agent-durable-token';
  const expiringTok = 'fx-agent-expiring-token';
  const expiredTok = 'fx-agent-expired-token';
  const revokedTok = 'fx-agent-revoked-token';

  const authz = (t: string) => ({ Authorization: `Bearer ${t}` });
  const get = (path: string, token?: string) =>
    app.fetch(
      new Request(`http://localhost${path}`, token ? { headers: authz(token) } : {})
    );

  beforeEach(async () => {
    const db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    const service = new SwitchboardService(db);

    await authService.registerEndpoint(project, 'admin', 'Admin', 'admin');
    await authService.registerEndpoint(project, 'agent-a', 'Agent A', 'agent');
    await authService.issueToken(project, 'admin', adminTok, ['read', 'write', 'admin']);
    await authService.issueToken(project, 'agent-a', durableTok); // no expiry
    await authService.issueToken(project, 'agent-a', expiringTok, ['read', 'write'], 3600000);
    await authService.issueToken(project, 'agent-a', expiredTok, ['read'], -3600000);
    await authService.issueToken(project, 'agent-a', revokedTok);
    await authService.revokeToken(revokedTok);

    app = createSwitchboardApp({ authService, service });
  });

  it('identity proves caller binding and authoritative expiry', async () => {
    const res = await get('/api/v1/auth/identity', durableTok);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.endpointId).toBe('agent-a');
    expect(body.projectId).toBe(project);
    expect(body.role).toBe('agent');
    expect(body.scopes).toEqual(['read', 'write']);
    expect(body.expiresAt).toBeNull(); // durable, non-expiring
    expect(typeof body.createdAt).toBe('number');
  });

  it('identity reports exact expiry for expiring credentials', async () => {
    const res = await get('/api/v1/auth/identity', expiringTok);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.expiresAt).toBe('number');
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + 3600000);
  });

  it('identity emits no token material or hashes', async () => {
    const res = await get('/api/v1/auth/identity', durableTok);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(
      ['createdAt', 'endpointId', 'expiresAt', 'projectId', 'role', 'scopes', 'state'].sort()
    );
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(durableTok);
    expect(raw).not.toContain('token_hash');
  });

  it('identity fails closed: anonymous, unknown, revoked, expired', async () => {
    expect((await get('/api/v1/auth/identity')).status).toBe(401);
    const bad = await get('/api/v1/auth/identity', 'fx-no-such-token');
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as any).error.message).toContain('Invalid credentials');
    const rev = await get('/api/v1/auth/identity', revokedTok);
    expect(rev.status).toBe(401);
    expect(((await rev.json()) as any).error.message).toContain('revoked');
    const exp = await get('/api/v1/auth/identity', expiredTok);
    expect(exp.status).toBe(401);
    expect(((await exp.json()) as any).error.message).toContain('expired');
  });

  it('overlapping issuance: second generation stays valid alongside the first', async () => {
    const second = 'fx-agent-second-generation';
    const issue = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: second }),
      })
    );
    expect(issue.status).toBe(201);
    // Both generations authenticate: additive, no revocation of the first.
    expect((await get('/api/v1/auth/identity', durableTok)).status).toBe(200);
    expect((await get('/api/v1/auth/identity', second)).status).toBe(200);
  });

  it('duplicate issuance to a different endpoint is rejected', async () => {
    await authService.registerEndpoint(project, 'agent-b', 'Agent B', 'agent');
    const dup = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-b', token: durableTok }),
      })
    );
    expect(dup.status).toBe(409);
  });

  it('revoked tokens can never be reissued', async () => {
    const re = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: revokedTok }),
      })
    );
    expect(re.status).toBe(409);
  });

  it('issuance is admin-only', async () => {
    const anon = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: 'fx-should-not-exist' }),
      })
    );
    expect(anon.status).toBe(401);
    const nonAdmin = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(durableTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: 'fx-should-not-exist-2' }),
      })
    );
    expect(nonAdmin.status).toBe(403);
    // Neither attempt provisioned anything.
    expect((await get('/api/v1/auth/identity', 'fx-should-not-exist')).status).toBe(401);
    expect((await get('/api/v1/auth/identity', 'fx-should-not-exist-2')).status).toBe(401);
  });

  it('rotation with grace keeps the old generation valid during overlap', async () => {
    const fresh = 'fx-agent-fresh-generation';
    const rotate = await app.fetch(
      new Request('http://localhost/api/v1/auth/rotate', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpointId: 'agent-a',
          newToken: fresh,
          oldToken: durableTok,
          gracePeriodMs: 3600000,
        }),
      })
    );
    expect(rotate.status).toBeLessThan(300);
    expect((await get('/api/v1/auth/identity', durableTok)).status).toBe(200);
    expect((await get('/api/v1/auth/identity', fresh)).status).toBe(200);
  });

  it('identical repeat issuance is idempotent', async () => {
    const again = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: durableTok }),
      })
    );
    expect(again.status).toBe(201);
    expect((await get('/api/v1/auth/identity', durableTok)).status).toBe(200);
  });

  it('repeat with different parameters is rejected, not silently mutated', async () => {
    const changed = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: durableTok, scopes: ['read'] }),
      })
    );
    expect(changed.status).toBe(409);
    // Original parameters intact.
    const id = await get('/api/v1/auth/identity', durableTok);
    expect(((await id.json()) as any).scopes).toEqual(['read', 'write']);
  });

  it('expired credentials can never be reactivated by reissue', async () => {
    const burned = 'fx-agent-burned-token';
    await authService.issueToken(project, 'agent-a', burned, ['read', 'write'], -1000);
    const retry = await app.fetch(
      new Request('http://localhost/api/v1/admin/tokens', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', token: burned }),
      })
    );
    expect(retry.status).toBe(409);
    expect((await get('/api/v1/auth/identity', burned)).status).toBe(401);
  });

  it('self-service rotation requires naming the presented credential', async () => {
    const noOld = await app.fetch(
      new Request('http://localhost/api/v1/auth/rotate', {
        method: 'POST',
        headers: { ...authz(durableTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ newToken: 'fx-agent-no-old' }),
      })
    );
    expect(noOld.status).toBe(400);
    expect((await get('/api/v1/auth/identity', 'fx-agent-no-old')).status).toBe(401);
  });

  it('self-service rotation cannot touch a sibling generation', async () => {
    const sibling = 'fx-agent-sibling-generation';
    await authService.issueToken(project, 'agent-a', sibling);
    const cross = await app.fetch(
      new Request('http://localhost/api/v1/auth/rotate', {
        method: 'POST',
        headers: { ...authz(sibling), 'Content-Type': 'application/json' },
        body: JSON.stringify({ newToken: 'fx-agent-cross', oldToken: durableTok }),
      })
    );
    expect(cross.status).toBe(403);
    expect((await get('/api/v1/auth/identity', durableTok)).status).toBe(200);
  });

  it('self-service rotation cannot escalate scopes and inherits by default', async () => {
    await authService.registerEndpoint(project, 'agent-ro', 'Read Only', 'agent');
    const roTok = 'fx-agent-read-only-token';
    await authService.issueToken(project, 'agent-ro', roTok, ['read']);
    const esc = await app.fetch(
      new Request('http://localhost/api/v1/auth/rotate', {
        method: 'POST',
        headers: { ...authz(roTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ newToken: 'fx-agent-escalated', oldToken: roTok, scopes: ['read', 'write'] }),
      })
    );
    expect(esc.status).toBe(403);
    const inherit = await app.fetch(
      new Request('http://localhost/api/v1/auth/rotate', {
        method: 'POST',
        headers: { ...authz(roTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ newToken: 'fx-agent-inherited', oldToken: roTok, gracePeriodMs: 3600000 }),
      })
    );
    expect(inherit.status).toBeLessThan(300);
    const id = await get('/api/v1/auth/identity', 'fx-agent-inherited');
    expect(id.status).toBe(200);
    expect(((await id.json()) as any).scopes).toEqual(['read']);
  });

  it('admin rotation without oldToken remains available', async () => {
    const rotate = await app.fetch(
      new Request('http://localhost/api/v1/auth/rotate', {
        method: 'POST',
        headers: { ...authz(adminTok), 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpointId: 'agent-a', newToken: 'fx-agent-admin-rotated' }),
      })
    );
    expect(rotate.status).toBeLessThan(300);
    expect((await get('/api/v1/auth/identity', 'fx-agent-admin-rotated')).status).toBe(200);
  });
});
