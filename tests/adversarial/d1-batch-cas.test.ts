import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../src/auth/auth-service.js';
import { D1Adapter, type D1DatabaseLike } from '../../src/db/d1-adapter.js';
import type { AuthPrincipal } from '../../src/core/types.js';

/**
 * LATCHKEY-SWB-D1-FINAL: the revision guard has to be inside the batch.
 *
 * This runs the real worker bundle against workerd's D1 binding, which is the
 * only place the defect was observable: D1TransactionSession.transaction() is
 * fn(this) and its query() reads COMMITTED state while writes queue for one
 * batch, so a revision read "inside the transaction" is not serialized against
 * a concurrent request. A SQLite-only test cannot fail this way because that
 * adapter serializes with a mutex over one connection.
 *
 * Assertions are about committed facts (receipt revisions vs rows actually in
 * access_grants), never about which request won a race.
 */

const temporary = mkdtempSync(join(process.cwd(), '.tmp-d1cas-'));
const origin = 'https://switchboard.example';
const project = 'fictional-cas';
const adminToken = randomBytes(32).toString('hex');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const now = Math.floor(Date.now() / 1000);
let runtime: Miniflare;
let d1: Awaited<ReturnType<Miniflare['getD1Database']>>;

const auth = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
const post = (path: string, body: unknown) => runtime.dispatchFetch(origin + path, {
  method: 'POST', headers: auth(adminToken), body: JSON.stringify(body),
});

const MIGRATIONS = [
  '0001_initial_schema.sql',
  '0002_work_records.sql',
  '0003_work_event_receipts.sql',
  '0004_work_episodes.sql',
  '0005_suspended_state.sql',
  '0006_access_grants.sql',
  '0007_enrolment_election.sql',
];

async function applyMigrationsTo(binding: { prepare(sql: string): unknown; batch(statements: unknown[]): Promise<unknown> }): Promise<void> {
  for (const name of MIGRATIONS) {
    // Strip line comments first: splitting on ';' alone breaks on a comment
    // that itself contains a semicolon.
    const sql = readFileSync(join('src/db/migrations', name), 'utf8')
      .split('\n').map((line) => (line.trim().startsWith('--') ? '' : line)).join('\n');
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
    if (statements.length) await binding.batch(statements.map((s) => binding.prepare(s)));
  }
}

async function applyMigrations(): Promise<void> {
  // D1 exec() only takes one statement per line, so the multi-statement
  // initializeSchema helper cannot run here; the migrations are the same DDL.
  await applyMigrationsTo(d1);
}

async function seed(): Promise<void> {
  const statements = [
    `INSERT OR REPLACE INTO projects (id, name, created_at) VALUES ('${project}', 'CAS Runtime', ${now})`,
    `INSERT OR REPLACE INTO endpoints (id, project_id, name, role, created_at) VALUES ('cas-admin', '${project}', 'CAS Admin', 'admin', ${now})`,
    `INSERT OR REPLACE INTO endpoints (id, project_id, name, role, created_at) VALUES ('cas-target', '${project}', 'CAS Target', 'agent', ${now})`,
    `INSERT OR REPLACE INTO credentials (token_hash, endpoint_id, project_id, scopes, revoked, created_at)
       VALUES ('${hash(adminToken)}', 'cas-admin', '${project}', json_array('admin','read','write'), 0, ${now})`,
  ];
  await d1.batch(statements.map((s) => d1.prepare(s)));
}

/** The revision the database really holds for the target identity. */
async function committedRevision(): Promise<number> {
  const row = await d1.prepare(
    `SELECT COALESCE(MAX(revision), 0) AS r FROM access_grants WHERE project_id = ? AND endpoint_id = ?`,
  ).bind(project, 'cas-target').first<{ r: number }>();
  return Number(row?.r ?? 0);
}

/** The revision a stored receipt claims, read from the durable record. */
async function receiptRevision(requestId: string): Promise<number> {
  const row = await d1.prepare(
    `SELECT receipt FROM access_receipts WHERE actor_id = ? AND request_id = ?`,
  ).bind('cas-admin', requestId).first<{ receipt: string }>();
  if (!row) throw new Error(`no receipt committed for ${requestId}`);
  return Number((JSON.parse(row.receipt) as { revision: number }).revision);
}

async function grantRows(): Promise<Array<{ scope: string; revision: number }>> {
  const res = await d1.prepare(
    `SELECT scope, revision FROM access_grants WHERE project_id = ? AND endpoint_id = ? ORDER BY scope`,
  ).bind(project, 'cas-target').all<{ scope: string; revision: number }>();
  return res.results ?? [];
}

beforeAll(async () => {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--outdir', temporary], { stdio: 'pipe' });
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: join(temporary, 'worker.js'),
    compatibilityDate: '2024-11-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    resourcePersistencePath: join(temporary, 'persist'),
    bindings: { SWITCHBOARD_PROJECT: project },
  }));
  d1 = await runtime.getD1Database('DB');
  await applyMigrations();
  await seed();
}, 120_000);

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

describe('D1 batch CAS for access-management revisions', () => {
  it('commits overlapping distinct requests at exact, distinct, monotonic revisions', async () => {
    // Fire genuinely overlapping distinct admin mutations. Either both commit
    // (serialized by the CAS retry) or one loses the CAS and retries; both are
    // correct. What must hold is that no receipt names a revision that never
    // existed, and no two receipts share one.
    const [a, b] = await Promise.all([
      post('/api/v1/access/set', {
        request_id: 'cas-concurrent-a', identity_id: 'cas-target',
        grants: [{ scope: project, permissions: ['read'] }],
      }),
      post('/api/v1/access/set', {
        request_id: 'cas-concurrent-b', identity_id: 'cas-target',
        grants: [{ scope: project, permissions: ['read', 'write'] }],
      }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const ra = await receiptRevision('cas-concurrent-a');
    const rb = await receiptRevision('cas-concurrent-b');
    // Distinct: a shared revision would mean one request's receipt described
    // another request's commit.
    expect(ra).not.toBe(rb);
    // Monotonic by exactly one: each upsert bumps the identity maximum once.
    expect(Math.abs(rb - ra)).toBe(1);
    // Exact: every claimed revision exists as a committed row revision, and
    // the highest claimed revision is what the table actually holds.
    const rows = await grantRows();
    const committed = await committedRevision();
    expect(Math.max(ra, rb)).toBe(committed);
    expect(rows.some((r) => r.revision === Math.max(ra, rb))).toBe(true);
    expect(rows.every((r) => r.revision <= committed)).toBe(true);
  }, 60_000);

  it('rejects a stale expected_revision without mutating anything', async () => {
    const before = await committedRevision();
    const rowsBefore = JSON.stringify(await grantRows());
    // One behind the committed revision: a stale optimistic expectation.
    const stale = await post('/api/v1/access/set', {
      request_id: 'cas-stale-1', identity_id: 'cas-target',
      expected_revision: before - 1,
      grants: [{ scope: project, permissions: ['read', 'write'] }],
    });
    expect(stale.status).toBe(409);
    // Nothing moved: no grant row changed and no new revision was minted.
    expect(await committedRevision()).toBe(before);
    expect(JSON.stringify(await grantRows())).toBe(rowsBefore);
    const row = await d1.prepare(
      `SELECT receipt FROM access_receipts WHERE actor_id = ? AND request_id = ?`,
    ).bind('cas-admin', 'cas-stale-1').first<{ receipt: string }>();
    expect(row).toBeNull();
  }, 60_000);

  it('accepts a current expected_revision and commits exactly that successor', async () => {
    const before = await committedRevision();
    const ok = await post('/api/v1/access/set', {
      request_id: 'cas-guarded-1', identity_id: 'cas-target',
      expected_revision: before,
      grants: [{ scope: project, permissions: ['read'] }],
    });
    expect(ok.status).toBe(200);
    const claimed = await receiptRevision('cas-guarded-1');
    expect(claimed).toBe(before + 1);
    expect(await committedRevision()).toBe(before + 1);
  }, 60_000);

  it('replays the original receipt after a later change instead of minting a revision', async () => {
    const original = await receiptRevision('cas-guarded-1');
    const after = await committedRevision();
    // A later, different change moves the identity on.
    const later = await post('/api/v1/access/set', {
      request_id: 'cas-later-1', identity_id: 'cas-target',
      grants: [{ scope: project, permissions: ['read', 'write'] }],
    });
    expect(later.status).toBe(200);
    expect(await committedRevision()).toBeGreaterThan(after);

    // Replaying the historical request must return its original receipt
    // verbatim - same revision - and must not mint another one.
    const replay = await post('/api/v1/access/set', {
      request_id: 'cas-guarded-1', identity_id: 'cas-target',
      expected_revision: original - 1,
      grants: [{ scope: project, permissions: ['read'] }],
    });
    expect(replay.status).toBe(200);
    const body = await replay.json() as { revision: number; replay?: boolean };
    expect(body.revision).toBe(original);
    expect(await receiptRevision('cas-guarded-1')).toBe(original);
  }, 60_000);
});
/**
 * Forced-overlap proof.
 *
 * Miniflare serializes naturally, so the HTTP test above cannot make two
 * requests hold the same snapshot - it passes against the pre-fix code too and
 * therefore proves nothing about the guard. This block forces the exact defect
 * instead: a one-shot barrier holds both requests' batches until BOTH have
 * read their revision, then releases them into real D1. Both requests
 * genuinely observed the same revision and both try to commit.
 *
 * With the guard inside the batch, the loser's CAS writes NULL into
 * access_receipts.receipt, the NOT NULL constraint aborts its whole batch, and
 * the service re-reads and retries with a fresh snapshot. Without that guard
 * both batches commit and each receipt names the same revision - which is what
 * the pre-fix code did.
 */
function oneShotBarrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const met = new Promise<void>((resolve) => { release = resolve; });
  let done = false;
  return async () => {
    if (done) return;
    arrived += 1;
    if (arrived >= parties) { done = true; release(); }
    await met;
  };
}

async function forcedOverlapRun(): Promise<{
  receipts: Array<Record<string, unknown>>;
  rows: Array<{ scope: string; revision: number }>;
  committed: number;
}> {
  // A separate project inside the already-migrated binding: a distinct
  // identity and revision space, so the HTTP block's rows cannot mask a stale
  // snapshot, without paying for a second workerd runtime.
  {
    const real = d1 as unknown as D1DatabaseLike;
    const gate = oneShotBarrier(2);
    // Only batch() is gated: query() must stay immediate, because an immediate
    // read outside the batch is precisely the defect being reproduced.
    const gated: D1DatabaseLike = {
      prepare: (query: string) => real.prepare(query),
      batch: async (statements) => { await gate(); return real.batch(statements); },
      exec: (sql: string) => real.exec(sql),
    };

    const bootstrap = new AuthService(new D1Adapter(real));
    await bootstrap.createProject('forced-proj', 'Forced');
    await bootstrap.registerEndpoint('forced-proj', 'forced-admin', 'Forced Admin', 'admin');
    await bootstrap.registerEndpoint('forced-proj', 'forced-target', 'Forced Target', 'agent');
    await bootstrap.issueToken('forced-proj', 'forced-admin', 'forced-admin-token', ['read', 'write', 'admin']);

    const actor: AuthPrincipal = {
      endpointId: 'forced-admin',
      projectId: 'forced-proj',
      scopes: ['read', 'write', 'admin'],
      role: 'admin',
    } as AuthPrincipal;

    // Two distinct service instances over the same real binding: the shape of
    // two concurrent administrative HTTP requests.
    const first = new AuthService(new D1Adapter(gated));
    const second = new AuthService(new D1Adapter(gated));
    const receipts = await Promise.all([
      first.accessSet(actor, {
        requestId: 'forced-a', identityId: 'forced-target', mode: 'exact',
        grants: [{ scope: 'forced-proj', permissions: ['read'] }],
      }),
      second.accessSet(actor, {
        requestId: 'forced-b', identityId: 'forced-target', mode: 'exact',
        grants: [{ scope: 'forced-proj', permissions: ['read', 'write'] }],
      }),
    ]);

    const probe = new D1Adapter(real);
    const rows = await probe.query<{ scope: string; revision: number }>(
      `SELECT scope, revision FROM access_grants WHERE project_id = ? AND endpoint_id = ?`,
      ['forced-proj', 'forced-target'],
    );
    const committedRow = await probe.queryFirst<{ r: number }>(
      `SELECT COALESCE(MAX(revision), 0) AS r FROM access_grants WHERE project_id = ? AND endpoint_id = ?`,
      ['forced-proj', 'forced-target'],
    );
    // Receipts as committed, not as returned: the durable record is the claim.
    const stored = await probe.query<{ receipt: string }>(
      `SELECT receipt FROM access_receipts WHERE actor_id = ? ORDER BY request_id`,
      ['forced-admin'],
    );
    return {
      receipts: stored.map((s) => JSON.parse(s.receipt) as Record<string, unknown>),
      rows,
      committed: Number(committedRow?.r ?? 0),
    };
  }
}

describe('D1 forced overlap (the defect this assignment is about)', () => {
  it('makes the losing request abort and retry so each receipt names a real revision', async () => {
    const { receipts, rows, committed } = await forcedOverlapRun();
    expect(receipts).toHaveLength(2);
    const revisions = receipts.map((r) => Number(r.revision)).sort((x, y) => x - y);
    // Distinct: a shared revision means one receipt described another's commit.
    expect(revisions[0]).not.toBe(revisions[1]);
    expect(revisions[1] - revisions[0]).toBe(1);
    // Exact: the highest claimed revision is what the table really holds, so
    // no receipt can name a revision that never committed.
    expect(revisions[1]).toBe(committed);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].revision)).toBe(committed);
    // Positive proof the loser retried rather than silently overwriting.
    expect(receipts.some((r) => r.outcome === 'applied')).toBe(true);
  }, 120_000);
});

type PairRequest = {
  requestId: string;
  mode?: 'exact' | 'additive';
  grants: Array<{ scope: string; permissions: string[] }>;
  expected?: number;
};

/**
 * Forced-overlap pair with caller-chosen semantics, used for the two cases
 * LATCHKEY-SWB-LOCAL-ACCEPT named: concurrent ADDITIVE grants must union
 * (a retry must not overwrite a winner's fresh rows with a stale
 * reconciliation), and an identical duplicate request must replay its
 * original receipt rather than be rejected as a stale conflict.
 */
async function forcedPair(projectId: string, a: PairRequest, b: PairRequest): Promise<{
  responses: Array<Record<string, unknown>>;
  stored: Array<Record<string, unknown>>;
  rows: Array<{ scope: string; permissions: string; revision: number }>;
  committed: number;
}> {
  const real = d1 as unknown as D1DatabaseLike;
  const bootstrap = new AuthService(new D1Adapter(real));
  await bootstrap.createProject(projectId, projectId);
  // Endpoint ids are globally unique, so they must be project-scoped or the
  // second forced project's registration collides with the first and the
  // target silently reads as an unbound identity.
  const adminId = projectId + '-admin';
  const targetId = projectId + '-target';
  await bootstrap.registerEndpoint(projectId, adminId, 'Forced Admin', 'admin');
  await bootstrap.registerEndpoint(projectId, targetId, 'Forced Target', 'agent');
  const actor: AuthPrincipal = {
    endpointId: adminId, projectId, scopes: ['read', 'write', 'admin'], role: 'admin',
  } as AuthPrincipal;

  const gate = oneShotBarrier(2);
  const gated: D1DatabaseLike = {
    prepare: (query: string) => real.prepare(query),
    batch: async (statements) => { await gate(); return real.batch(statements); },
    exec: (sql: string) => real.exec(sql),
  };
  const call = (req: PairRequest) => new AuthService(new D1Adapter(gated)).accessSet(actor, {
    requestId: req.requestId,
    identityId: targetId,
    mode: req.mode ?? 'exact',
    grants: req.grants,
    ...(req.expected === undefined ? {} : { expectedRevision: req.expected }),
  });
  const responses = await Promise.all([call(a), call(b)]);

  const probe = new D1Adapter(real);
  const rows = await probe.query<{ scope: string; permissions: string; revision: number }>(
    `SELECT scope, permissions, revision FROM access_grants WHERE project_id = ? AND endpoint_id = ? ORDER BY scope`,
    [projectId, targetId],
  );
  const maxRow = await probe.queryFirst<{ r: number }>(
    `SELECT COALESCE(MAX(revision), 0) AS r FROM access_grants WHERE project_id = ? AND endpoint_id = ?`,
    [projectId, targetId],
  );
  // Scope to this pair's request ids: fp-admin is reused across forced
  // projects, so an actor-only filter would fold in earlier runs' receipts.
  const stored = await probe.query<{ receipt: string }>(
    `SELECT receipt FROM access_receipts WHERE actor_id = ? AND request_id IN (?, ?) ORDER BY request_id`,
    [adminId, a.requestId, b.requestId],
  );
  return {
    responses,
    stored: stored.map((s) => JSON.parse(s.receipt) as Record<string, unknown>),
    rows,
    committed: Number(maxRow?.r ?? 0),
  };
}

describe('D1 forced overlap: additive union and duplicate replay', () => {
  it('unions concurrent additive grants instead of overwriting with a stale reconciliation', async () => {
    const { stored, rows, committed } = await forcedPair('forced-union',
      { requestId: 'union-a', mode: 'additive', grants: [{ scope: 'forced-union', permissions: ['read'] }] },
      { requestId: 'union-b', mode: 'additive', grants: [{ scope: 'forced-union', permissions: ['write'] }] },
    );
    // Both effects must survive: a retry that reused a pre-loop reconciliation
    // would apply ['write'] over the winner's ['read'] and silently drop it.
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].permissions)).toEqual(['read', 'write']);
    // Two distinct requests, two revisions, and the newest row is the committed one.
    expect(stored).toHaveLength(2);
    const revisions = stored.map((r) => Number(r.revision)).sort((x, y) => x - y);
    expect(revisions[1] - revisions[0]).toBe(1);
    expect(revisions[1]).toBe(committed);
    expect(Number(rows[0].revision)).toBe(committed);
  }, 120_000);

  it('replays an identical duplicate instead of reporting a stale conflict', async () => {
    // Identical request_id and payload with an explicit expectation: whoever
    // loses the race must return the winner's committed receipt, because a
    // durable duplicate is the truth and making it look like a conflict would
    // turn a safe retry into an apparent failure.
    const { responses, stored, committed } = await forcedPair('forced-dup',
      { requestId: 'dup-same', grants: [{ scope: 'forced-dup', permissions: ['read'] }], expected: 0 },
      { requestId: 'dup-same', grants: [{ scope: 'forced-dup', permissions: ['read'] }], expected: 0 },
    );
    expect(responses).toHaveLength(2);
    // One receipt only: the duplicate never minted a second revision.
    expect(stored).toHaveLength(1);
    expect(committed).toBe(1);
    const revisions = stored.map((r) => Number(r.revision));
    expect(revisions).toEqual([1]);
    for (const response of responses) {
      expect(Number(response.revision)).toBe(1);
    }
    expect(responses.some((r) => r.replay === true)).toBe(true);
  }, 120_000);
});