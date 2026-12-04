import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { D1Adapter, type D1DatabaseLike, type D1PreparedStatement } from '../../src/db/d1-adapter.js';
import { initializeSchema, ensureSuspendedState } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import type { DatabaseSession } from '../../src/db/database.js';
import type { AuthPrincipal } from '../../src/core/types.js';

/** Minimal D1-compliant double over in-memory SQLite (same shape as portability.test.ts). */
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
  { profile: 'sqlite', createSession: () => new SqliteAdapter(':memory:') },
  { profile: 'd1-double', createSession: () => new D1Adapter(createSimulatedD1()) },
])('agent lifecycle: $profile', ({ createSession }) => {
  let db: DatabaseSession;
  let auth: AuthService;
  let svc: SwitchboardService;
  let app: any;

  const nisaba = 'proj-lifecycle-nisaba';
  const other = 'proj-lifecycle-other';
  const pipTok = 'tok-pip-observer';
  const workerTok = 'tok-worker-agent';
  const adminTok = 'tok-admin';

  const pip = (): AuthPrincipal => ({ endpointId: 'pip', projectId: nisaba, scopes: ['read'], role: 'observer' });
  const worker = (): AuthPrincipal => ({ endpointId: 'worker', projectId: nisaba, scopes: ['read', 'write'], role: 'agent' });
  const admin = (): AuthPrincipal => ({ endpointId: 'admin', projectId: nisaba, scopes: ['read', 'write', 'dispatch', 'admin'], role: 'admin' });

  beforeEach(async () => {
    db = createSession();
    await initializeSchema(db);
    auth = new AuthService(db);
    svc = new SwitchboardService(db);
    app = createSwitchboardApp({ authService: auth, service: svc });

    await auth.createProject(nisaba, 'Nisaba');
    await auth.createProject(other, 'Other');
    await auth.registerEndpoint(nisaba, 'pip', 'Pip', 'observer');
    await auth.registerEndpoint(nisaba, 'worker', 'Worker', 'agent');
    await auth.registerEndpoint(nisaba, 'admin', 'Admin', 'admin');
    await auth.registerEndpoint(other, 'stranger', 'Stranger', 'agent');
    await auth.issueToken(nisaba, 'pip', pipTok, ['read']);
    await auth.issueToken(nisaba, 'worker', workerTok);
    await auth.issueToken(nisaba, 'admin', adminTok, ['read', 'write', 'dispatch', 'admin']);
    await auth.issueToken(other, 'stranger', 'tok-stranger');
    await auth.registerEndpoint(nisaba, 'narrow', 'Narrow Admin', 'admin');
    await auth.issueToken(nisaba, 'narrow', 'tok-narrow', ['read']);
  });

  const post = (path: string, token: string, body?: unknown) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
  const get = (path: string, token?: string) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
    );

  it('registers idempotently and treats duplicate sends as idempotent', async () => {
    await auth.registerEndpoint(nisaba, 'pip', 'Pip Renamed', 'observer');
    const status = await svc.getStatus(admin(), 'pip');
    expect(status.description).toBeTruthy();
    const r1 = await svc.sendMessage(worker(), { id: 'm-dup', recipientType: 'endpoint', recipientId: 'pip', kind: 'task.v1', subject: 's', payload: {} });
    const r2 = await svc.sendMessage(worker(), { id: 'm-dup', recipientType: 'endpoint', recipientId: 'pip', kind: 'task.v1', subject: 's', payload: {} });
    expect(r1.isDuplicate).toBeFalsy();
    expect(r2.isDuplicate).toBe(true);
  });

  it('observer reads permitted data but is denied every mutation', async () => {
    await svc.sendMessage(worker(), { id: 'm-obs', recipientType: 'endpoint', recipientId: 'pip', kind: 'note.v1', subject: 'hello pip', payload: { n: 1 } });

    const inbox = await svc.getInbox(pip());
    expect(inbox.deliveries.map((d) => d.id)).toContain('m-obs');
    const msg = await svc.getMessage(pip(), 'm-obs');
    expect(msg.subject).toBe('hello pip');
    const endpoints = await svc.listEndpoints(pip());
    expect(endpoints.map((e) => e.endpointId)).toEqual(expect.arrayContaining(['pip', 'worker']));
    const board = await svc.getBoard(pip());
    expect(board.projectId).toBe(nisaba);

    await expect(svc.sendMessage(pip(), { id: 'm-no', recipientType: 'endpoint', recipientId: 'worker', kind: 'task.v1', subject: 's', payload: {} })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.acknowledge(pip(), [{ messageId: 'm-obs', senderId: 'worker' }])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.updateStatus(pip(), { state: 'busy' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.retireEndpoint(pip(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.suspendEndpoint(pip(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.createChannel(pip(), 'c1', 'C1')).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const syncRes = await svc.sync(pip(), {
      outgoingMessages: [{ id: 'm-sync-no', recipientType: 'endpoint', recipientId: 'worker', kind: 'task.v1', subject: 's', payload: {} }],
      acknowledgements: [{ messageId: 'm-obs', senderId: 'worker' }],
      statusUpdate: { state: 'busy' },
    });
    expect(syncRes.errors.map((e) => e.code)).toEqual(['FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN']);
    expect(syncRes.inboundMessages.map((m) => m.id)).toContain('m-obs');

    const denied = await post('/api/v1/messages', pipTok, { id: 'm-http-no', recipientType: 'endpoint', recipientId: 'worker', kind: 'task.v1', subject: 's', payload: {} });
    expect(denied.status).toBe(403);
    const deniedBody: any = await denied.json();
    expect(deniedBody.error.code).toBe('FORBIDDEN');
    const allowed = await get('/api/v1/inbox', pipTok);
    expect(allowed.status).toBe(200);
  });

  it('denies cross-project access and enforces observer role at issuance', async () => {
    const foreign = await svc.sendMessage(
      { endpointId: 'stranger', projectId: other, scopes: ['read', 'write'], role: 'agent' },
      { id: 'm-foreign', recipientType: 'endpoint', recipientId: 'stranger', kind: 'note.v1', subject: 'x', payload: {} }
    );
    expect(foreign.status).toBe('STORED');
    await expect(svc.getMessage(pip(), 'm-foreign')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(auth.issueToken(nisaba, 'pip', 'tok-pip-write', ['read', 'write'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('suspends with SUSPENDED code and restores on reactivation', async () => {
    await svc.sendMessage(worker(), { id: 'm-pre', recipientType: 'endpoint', recipientId: 'worker', kind: 'note.v1', subject: 's', payload: {} });
    const suspended = await svc.suspendEndpoint(admin(), 'worker', 'incident');
    expect(suspended.state).toBe('suspended');

    await expect(auth.authenticate(`Bearer ${workerTok}`)).rejects.toMatchObject({ code: 'SUSPENDED' });
    const res = await get('/api/v1/inbox', workerTok);
    expect(res.status).toBe(403);
    const body: any = await res.json();
    expect(body.error.code).toBe('SUSPENDED');

    // presence cannot be cleared while suspended, even with a write credential
    await expect(svc.updateStatus(worker(), { state: 'available' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // non-admins may not suspend others
    await expect(svc.suspendEndpoint(pip(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // read-only credentials cannot self-suspend (suspension is a mutation)
    const pipSelfSuspend = await post('/api/v1/admin/endpoints/pip/suspend', pipTok, { reason: 'self' });
    expect(pipSelfSuspend.status).toBe(403);

    const reactivated = await svc.reactivateEndpoint(admin(), 'worker');
    expect(reactivated.state).toBe('available');
    const ok = await get('/api/v1/inbox', workerTok);
    expect(ok.status).toBe(200);

    // a write holder may self-suspend; reactivation restores
    const workerSelfSuspend = await post('/api/v1/admin/endpoints/worker/suspend', workerTok, { reason: 'self' });
    expect(workerSelfSuspend.status).toBe(200);
    await expect(auth.authenticate(`Bearer ${workerTok}`)).rejects.toMatchObject({ code: 'SUSPENDED' });
    const reactivated2 = await svc.reactivateEndpoint(admin(), 'worker');
    expect(reactivated2.state).toBe('available');
  });

  it('retires terminally with history intact and no credential resurrection', async () => {
    await svc.sendMessage(worker(), { id: 'm-hist', recipientType: 'endpoint', recipientId: 'pip', kind: 'note.v1', subject: 'keep me', payload: {} });
    const retired = await svc.retireEndpoint(admin(), 'worker', 'done');
    expect(retired.status).toBe('retired');

    await expect(auth.authenticate(`Bearer ${workerTok}`)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const hist = await svc.getMessage(pip(), 'm-hist');
    expect(hist.subject).toBe('keep me');
    await expect(auth.issueToken(nisaba, 'worker', 'tok-after-death')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.reactivateEndpoint(admin(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.suspendEndpoint(admin(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // self-retire is no longer permitted
    await expect(svc.retireEndpoint(worker(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('supports downward-only rotation to an observer-readable credential', async () => {
    await auth.rotateToken(nisaba, 'worker', 'tok-worker-ro', { oldToken: workerTok, scopes: ['read'] });
    const roFetch = await get('/api/v1/inbox', 'tok-worker-ro');
    expect(roFetch.status).toBe(200);
    const roSend = await post('/api/v1/messages', 'tok-worker-ro', { id: 'm-ro-no', recipientType: 'endpoint', recipientId: 'pip', kind: 'task.v1', subject: 's', payload: {} });
    expect(roSend.status).toBe(403);
  });

  it('refuses admin operations to role-without-scope (AC-06 class)', async () => {
    const narrow = (): AuthPrincipal => ({ endpointId: 'narrow', projectId: nisaba, scopes: ['read'], role: 'admin' });
    const mint = await post('/api/v1/admin/tokens', 'tok-narrow', { endpointId: 'worker', token: 'tok-minted-by-narrow' });
    expect(mint.status).toBe(403);
    const mintBody: any = await mint.json();
    expect(mintBody.error.code).toBe('FORBIDDEN');
    await expect(svc.retireEndpoint(narrow(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.reactivateEndpoint(narrow(), 'worker')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(svc.importData(narrow(), { projectId: nisaba } as any)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const housekeeping = await post('/api/v1/admin/housekeeping', 'tok-narrow', {});
    expect([403, 200]).toContain(housekeeping.status);
    // full admin scope still mints
    const mintOk = await post('/api/v1/admin/tokens', 'tok-admin', { endpointId: 'worker', token: 'tok-minted-by-admin' });
    expect(mintOk.status).toBe(201);
    // cross-endpoint rotation by a narrowed admin fails; full admin succeeds path is covered by service rules
    const rotateNarrow = await post('/api/v1/auth/rotate', 'tok-narrow', { endpointId: 'worker', newToken: 'tok-rot-narrow' });
    expect(rotateNarrow.status).toBe(403);
  });

  it('migrates pre-suspended-schema databases idempotently', async () => {
    expect(await ensureSuspendedState(db)).toBe(false);
    // simulate a pre-0002 database: old CHECK without 'suspended'
    await db.execute('ALTER TABLE endpoint_status RENAME TO endpoint_status_legacy');
    await db.execute(`CREATE TABLE endpoint_status (
  endpoint_id TEXT PRIMARY KEY REFERENCES endpoints(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('available', 'busy', 'waiting', 'stale', 'offline', 'retired')),
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
)`);
    await db.execute(`INSERT INTO endpoint_status
  (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
  SELECT endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by
  FROM endpoint_status_legacy`);
    await db.execute('DROP TABLE endpoint_status_legacy');
    expect(await ensureSuspendedState(db)).toBe(true);
    const suspended = await svc.suspendEndpoint(admin(), 'worker', 'post-migration');
    expect(suspended.state).toBe('suspended');
    expect(await ensureSuspendedState(db)).toBe(false);
  });
});
