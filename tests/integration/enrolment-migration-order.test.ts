import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';

/**
 * SWB-ENROL-002-FINAL-OWNER-APPROVAL — migration-first deployment compatibility.
 *
 * The election adds four columns to access_bindings (0007). Production D1
 * already holds access bindings, credentials, grants and consent, so the
 * interesting question is not "does 0007 work on an empty database" but:
 *
 *   A. does 0007 preserve a POPULATED pre-0007 database byte for byte, and
 *      does it add only the election columns (no expiry, no TTL)?
 *   B. what actually happens to a running Worker if someone deploys before
 *      migrating, and does the documented order (migrate, then serve) work
 *      against that same populated database?
 *   C. is applying 0007 twice safe, or must the operator let the migration
 *      ledger track it?
 *
 * Everything below runs on real workerd against a real local D1 database with
 * data that predates the migration. No simulated D1 anywhere in this file.
 */
const origin = 'https://switchboard.example';
const project = 'fictional-workshop';
const redirect = 'https://client.example/callback';
const owner = randomBytes(32).toString('hex');
const ownerHash = createHash('sha256').update(owner).digest('hex');
const seatedToken = randomBytes(32).toString('hex');
const seededAt = 1700000000000;
// workerd confines module paths to the working directory.
const temporary = mkdtempSync(join(process.cwd(), '.tmp-order-'));

type D1 = Awaited<ReturnType<Miniflare['getD1Database']>>;
let runtime: Miniflare;
let d1: D1;

const request = (path: string, init?: RequestInit) => runtime.dispatchFetch(origin + path, init);
const form = (fields: Record<string, string>, headers?: Record<string, string>) => ({
  method: 'POST',
  redirect: 'manual' as const,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields),
});
const json = async (path: string, token: string, body: unknown) => {
  const res = await request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* keep raw text */ }
  return { status: res.status, body: parsed as any, text };
};

const migration = (file: string) => readFileSync(join('src/db/migrations', file), 'utf8');
const applySql = async (sql: string) => {
  const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
  await d1.batch(statements.map(s => d1.prepare(s)));
};

const bindingRow = (endpoint: string) => d1.prepare(
  `SELECT * FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`
).bind(project, endpoint).first<Record<string, unknown>>();

/** The owner-verified consent screen: GET the form, then POST the passphrase. */
async function ownerScreen(fields: Record<string, string>) {
  const issuer = JSON.parse(await (await request('/.well-known/oauth-authorization-server')).text()) as {
    authorization_endpoint: string;
    registration_endpoint: string;
  };
  const registered = await runtime.dispatchFetch(issuer.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  });
  const registeredText = await registered.text();
  expect(registered.status, registeredText).toBe(201);
  const { client_id } = JSON.parse(registeredText);
  const verifier = randomBytes(48).toString('base64url');
  const query = new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    resource: origin + '/mcp/chatgpt',
    response_type: 'code',
    scope: 'switchboard',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: 'migration-order',
  });
  const consent = await runtime.dispatchFetch(issuer.authorization_endpoint + '?' + query);
  const html = await consent.text();
  expect(consent.status, html).toBe(200);
  const cookie = consent.headers.get('set-cookie')!.split(';')[0];
  const handle = decodeURIComponent(html.match(/name="handle" value="([^"]+)"/)![1]);
  const approved = await runtime.dispatchFetch(
    issuer.authorization_endpoint,
    form({ handle, owner, ...fields }, { Cookie: cookie, Origin: origin }),
  );
  return { status: approved.status, detail: await approved.text() };
}

/** A binding written by the PRE-0007 build: six columns, no election. */
const seedPreMigration = async () => {
  await d1.batch([
    d1.prepare(`INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)`)
      .bind(project, 'Fictional Workshop', seededAt),
    d1.prepare(`INSERT INTO endpoints (id, project_id, name, role, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind('seated-machine', project, 'Designated Machine Enroller', 'agent', seededAt),
    d1.prepare(`INSERT INTO credentials (token_hash, endpoint_id, project_id, scopes, expires_at, revoked, created_at)
                VALUES (?, ?, ?, ?, NULL, 0, ?)`)
      .bind(createHash('sha256').update(seatedToken).digest('hex'), 'seated-machine', project, '["read","write"]', seededAt),
    d1.prepare(`INSERT INTO access_bindings (project_id, endpoint_id, consent_status, consented_by, request_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(project, 'seated-machine', 'consented', 'owner-verified-consent-screen', 'consent-before-0007', seededAt),
    d1.prepare(`INSERT INTO access_grants (project_id, endpoint_id, scope, permissions, revision, updated_at, updated_by)
                VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(project, 'seated-machine', project, '["read","write"]', 1, seededAt, 'owner-verified-consent-screen'),
  ]);
};

beforeAll(async () => {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--outdir', temporary], { stdio: 'pipe' });
  runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: join(temporary, 'worker.js'),
    compatibilityDate: '2024-11-01',
    compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'],
    kvNamespaces: ['OAUTH_KV'],
    ratelimits: { CHATGPT_OAUTH_LIMIT: { namespace_id: '107', simple: { limit: 60, period: 60 } } },
    durableObjects: { CHATGPT_OAUTH_STATE: { className: 'ChatGptOAuthState', useSQLite: true } },
    resourcePersistencePath: join(temporary, 'persist'),
    bindings: {
      CHATGPT_OAUTH_DISABLED: '0',
      CHATGPT_OAUTH_ORIGIN: origin,
      CHATGPT_OAUTH_PROJECT: project,
      CHATGPT_OAUTH_REDIRECTS: redirect,
      CHATGPT_OAUTH_OWNER_HASH: ownerHash,
    },
  }));
  d1 = await runtime.getD1Database('DB');
  // Exactly the migrations an existing deployment would already have applied.
  await applySql(migration('0001_initial_schema.sql'));
  await applySql(migration('0006_access_grants.sql'));
  await seedPreMigration();
});

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

it('deploys safely after migration and preserves a populated pre-0007 database', async () => {
  // ---- 1. A Worker deployed BEFORE the migration keeps serving existing
  // authenticated traffic, but the new enrolment route fails with a raw D1
  // fault. That is the operator-facing reason the order is migration first.
  const preIdentity = await request('/api/v1/auth/identity', { headers: { Authorization: 'Bearer ' + seatedToken } });
  expect(preIdentity.status).toBe(200);
  expect(await preIdentity.json()).toMatchObject({ endpointId: 'seated-machine', scopes: ['read', 'write'] });

  const preMigrationEnrol = await json('/api/v1/enrol', seatedToken,
    { id: 'pi-too-early', name: 'pi-too-early', token: randomBytes(24).toString('hex') });
  expect(preMigrationEnrol.status).toBe(500);
  expect(preMigrationEnrol.text.toLowerCase()).toContain('no such column');

  // ---- 2. Snapshot the populated pre-0007 row, then migrate additively.
  const before = await bindingRow('seated-machine');
  expect(before).not.toBeNull();
  expect(Object.keys(before!).sort()).toEqual(
    ['consent_status', 'consented_by', 'created_at', 'endpoint_id', 'project_id', 'request_id'],
  );

  await applySql(migration('0007_enrolment_election.sql'));

  const after = await bindingRow('seated-machine');
  // Every pre-0007 column survives byte for byte: no rewrite, no backfill of
  // consent bookkeeping, no default masquerading as authority.
  for (const key of Object.keys(before!)) expect(after![key]).toEqual(before![key]);
  // The four new columns are additive and unambiguous in the resting state.
  expect(after).toMatchObject({ enrol_election: 'none', enrol_elected_at: null, enrol_elected_by: null, enrol_request_id: null });

  // ---- 3. Nothing in the real DDL can expire an election.
  const columns = await d1.prepare(`PRAGMA table_info(access_bindings)`).all<{ name: string }>();
  const names = (columns.results ?? []).map(c => c.name);
  expect(names).toEqual(expect.arrayContaining(['enrol_election', 'enrol_elected_at', 'enrol_elected_by', 'enrol_request_id']));
  expect(names.filter(n => /expir|ttl|valid_until|inactive|renew/i.test(n))).toEqual([]);

  // ---- 4. The same running Worker now answers the enrolment route with a
  // typed denial instead of a SQL fault, with no restart and no redeploy.
  expect((await json('/api/v1/enrol', seatedToken,
    { id: 'pi-too-early', name: 'pi-too-early', token: randomBytes(24).toString('hex') })).status).toBe(403);

  // ---- 5. Re-applying 0007 is refused by SQLite, so the operator must let the
  // migration ledger track it rather than re-running the SQL by hand.
  await expect(applySql(migration('0007_enrolment_election.sql'))).rejects.toThrow(/duplicate column/i);
  expect((await bindingRow('seated-machine'))!.consent_status).toBe('consented');

  // ---- 6. The owner-verified path works against this pre-populated database:
  // one approval, then the elected machine enrols a fresh identity.
  expect((await ownerScreen({ identity: 'seated-machine', elect: 'elect' })).status).toBe(303);
  expect(await bindingRow('seated-machine')).toMatchObject({
    consent_status: 'consented',
    consented_by: before!.consented_by,
    request_id: before!.request_id,
    created_at: before!.created_at,
    enrol_election: 'elected',
    enrol_elected_by: 'owner-consent',
  });

  const enrolledToken = randomBytes(32).toString('hex');
  const enrolled = await json('/api/v1/enrol', seatedToken,
    { id: 'pi-post-migration-1', name: 'pi-post-migration-1', token: enrolledToken });
  expect(enrolled.status).toBe(201);
  expect(enrolled.body).toMatchObject({ status: 'enrolled', endpointId: 'pi-post-migration-1', scopes: ['read', 'write'] });

  // Possession, not assertion: the new identity authenticates with its own
  // credential on the migrated database.
  const identity = await request('/api/v1/auth/identity', { headers: { Authorization: 'Bearer ' + enrolledToken } });
  expect(identity.status).toBe(200);
  expect(await identity.json()).toMatchObject({ endpointId: 'pi-post-migration-1', scopes: ['read', 'write'] });

  // ---- 7. Withdrawal on the migrated database clears exactly the election and
  // leaves consent bookkeeping untouched.
  expect((await ownerScreen({ identity: 'seated-machine', elect: 'withdraw' })).status).toBe(303);
  expect(await bindingRow('seated-machine')).toMatchObject({
    consent_status: 'consented',
    consented_by: before!.consented_by,
    request_id: before!.request_id,
    created_at: before!.created_at,
    enrol_election: 'none',
    enrol_elected_at: null,
    enrol_elected_by: null,
    enrol_request_id: null,
  });
  const afterWithdrawal = await json('/api/v1/enrol', seatedToken,
    { id: 'pi-post-migration-2', name: 'pi-post-migration-2', token: randomBytes(32).toString('hex') });
  expect(afterWithdrawal.status).toBe(403);
});
