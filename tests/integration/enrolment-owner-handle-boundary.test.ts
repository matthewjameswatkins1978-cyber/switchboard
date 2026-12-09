import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthService } from '../../src/auth/auth-service.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';

/**
 * SWB-ENROL-002-ACCEPTANCE — the two outstanding review corrections, proven on
 * REAL workerd against a REAL local D1 database.
 *
 * Correction 1 (approval-handle boundary). The owner-verified consent screen
 * records steward consent and the separate enrolment election. That surface must
 * validate AND consume the single-use approval handle BEFORE any durable
 * authority changes, so an invalid, expired, differently-bound or replayed
 * handle cannot mutate steward or enrolment authority even when the owner
 * passphrase is correct.
 *
 * Correction 2 (withdrawal from a suspended or retired machine). Withdrawal
 * reduces authority, so it must not be gated on the target being active: a
 * machine that was retired mid-flight can still hold a stale election and the
 * owner must be able to revoke it without an admin credential. Reactivation
 * must restore transport, never authority. Steward withdrawal must likewise
 * leave the INDEPENDENT election bit alone.
 *
 * Correction 3 is the environment itself: every assertion below runs against the
 * real D1 runtime in workerd, not a simulated adapter, because the withdrawal
 * boundary is exactly what a D1 statement-visibility bug would break (see #12).
 */
const origin = 'https://switchboard.example';
const project = 'fictional-workshop';
const redirect = 'https://client.example/callback';
const owner = randomBytes(32).toString('hex');
const ownerHash = createHash('sha256').update(owner).digest('hex');
const enrollerToken = randomBytes(32).toString('hex');
const adminToken = randomBytes(32).toString('hex');
const digest = (s: string) => createHash('sha256').update(s);
// workerd confines module paths to the working directory.
const temporary = mkdtempSync(join(process.cwd(), '.tmp-boundary-'));

let runtime: Miniflare;
let d1: Awaited<ReturnType<Miniflare['getD1Database']>>;
let db: D1Adapter;
let issuer: { authorization_endpoint: string; registration_endpoint: string };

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
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
};

const binding = (identity: string) => db.queryFirst<{
  consent_status: string;
  consented_by: string;
  request_id: string;
  enrol_election: string;
  enrol_elected_by: string | null;
}>(
  `SELECT consent_status, consented_by, request_id, enrol_election, enrol_elected_by
     FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
  [project, identity],
);
const endpointRow = (identity: string) =>
  db.queryFirst<{ id: string }>(`SELECT id FROM endpoints WHERE id = ? AND project_id = ?`, [identity, project]);

/**
 * Split migration SQL into statements, ignoring `--` comments first: 0005 has a
 * semicolon inside a comment, which a naive split turns into a bogus statement.
 */
const statements = (sql: string) => sql
  .split('\n')
  .map(line => { const cut = line.indexOf('--'); return cut >= 0 ? line.slice(0, cut) : line; })
  .join('\n')
  .split(';')
  .map(s => s.trim())
  .filter(Boolean);

/**
 * Begin a real consent transaction: one registered client, one authorization
 * request, one GET of the owner screen. Returns the raw handle and binding
 * cookie so a test can replay, tamper with or expire them.
 */
async function beginConsent() {
  const registered = await runtime.dispatchFetch(issuer.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  });
  const registeredText = await registered.text();
  expect(registered.status, registeredText).toBe(201);
  const { client_id } = JSON.parse(registeredText);
  const verifier = randomBytes(48).toString('base64url');
  const consent = await runtime.dispatchFetch(issuer.authorization_endpoint + '?' + new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    resource: origin + '/mcp/chatgpt',
    response_type: 'code',
    scope: 'switchboard',
    code_challenge_method: 'S256',
    code_challenge: digest(verifier).digest('base64url'),
    state: 'handle-boundary',
  }));
  const html = await consent.text();
  expect(consent.status, html).toBe(200);
  const cookie = consent.headers.get('set-cookie')!.split(';')[0];
  const handle = decodeURIComponent(html.match(/name="handle" value="([^"]+)"/)![1]);
  return { handle, cookie, post: (fields: Record<string, string>, override?: string) =>
    runtime.dispatchFetch(issuer.authorization_endpoint, form({ handle, owner, ...fields },
      { Cookie: override ?? cookie, Origin: origin })) };
}

const ownerScreen = async (fields: Record<string, string>) => {
  const transaction = await beginConsent();
  const res = await transaction.post(fields);
  return { status: res.status, detail: await res.text(), location: res.headers.get('location') };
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
  // 0005 is included because suspension state lives there: the withdrawal
  // boundary cannot be tested against a schema that cannot represent it.
  // 0010 is included because assignability surfaces now read
  // endpoint_status.receiving (SWB-TERRORBATS-ALPHA-002): the withdrawal
  // boundary must hold on the schema the candidate release actually ships.
  for (const file of ['0001_initial_schema.sql', '0005_suspended_state.sql',
    '0006_access_grants.sql', '0007_enrolment_election.sql', '0010_presence_receiving.sql']) {
    const sql = readFileSync(join('src/db/migrations', file), 'utf8');
    await d1.batch(statements(sql).map(s => d1.prepare(s)));
  }
  db = new D1Adapter(d1);
  const auth = new AuthService(db);
  await auth.createProject(project, 'Fictional Workshop');
  await auth.registerEndpoint(project, 'pi-enrollee', 'Designated Machine Enroller');
  await auth.issueToken(project, 'pi-enrollee', enrollerToken, ['read', 'write']);
  for (const id of ['fictional-host', 'fictional-recipient', 'fictional-second', 'fictional-third']) {
    await auth.registerEndpoint(project, id, id);
  }
  await auth.registerEndpoint(project, 'fictional-admin', 'Admin', 'admin');
  await auth.issueToken(project, 'fictional-admin', adminToken, ['read', 'write', 'admin']);
  issuer = JSON.parse(await (await request('/.well-known/oauth-authorization-server')).text());
});

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

it('never changes authority for an invalid, differently-bound or replayed approval handle', async () => {
  // "Expired" and "replayed" are the same server-side condition: the handle's
  // server-side transaction no longer exists. The transaction TTL is not
  // simulated here; consumption is exercised directly, which is the harder
  // case because it also proves single use.
  //
  // ---- 1. invalid handle: no transaction was ever begun in this browser.
  const invalid = await runtime.dispatchFetch(issuer.authorization_endpoint, form(
    { handle: 'never-issued-handle-0123456789', owner, identity: 'fictional-recipient', elect: 'elect', steward: 'grant' },
    { Cookie: '__Host-swb-consent-transaction-deadbeefdeadbeef=deadbeefdeadbeefdeadbeefdeadbeef',
      Origin: origin },
  ));
  expect(invalid.status).toBe(400);
  expect(await binding('fictional-recipient')).toBeNull();

  // ---- 2. differently bound: a real transaction, but not this browser's.
  const otherBrowser = await beginConsent();
  const foreign = await otherBrowser.post(
    { identity: 'fictional-third', elect: 'elect' },
    '__Host-swb-consent-transaction-feedfacefeedface=feedfacefeedfacefeedfacefeedface',
  );
  expect(foreign.status).toBe(400);
  expect(await binding('fictional-third')).toBeNull();

  // ---- 3. a legitimate single use records BOTH owner decisions.
  const transaction = await beginConsent();
  expect((await transaction.post({ identity: 'pi-enrollee', elect: 'elect', steward: 'grant' })).status).toBe(303);
  const settled = await db.queryFirst<Record<string, unknown>>(
    `SELECT * FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`, [project, 'pi-enrollee']);
  expect(settled).toMatchObject({ consent_status: 'consented', enrol_election: 'elected' });

  // ---- 4. replay the SAME consumed handle, retargeted at another identity and
  // flipping both decisions. This is the regression: it must be refused AND
  // leave no trace of either decision.
  const tampered = await transaction.post({ identity: 'fictional-host', elect: 'elect', steward: 'grant' });
  expect(tampered.status).toBe(400);
  expect(await tampered.text()).toContain('Invalid or expired authorization request');
  expect(await binding('fictional-host')).toBeNull();

  // ---- 5. replaying it again, aimed at the original identity with withdrawal
  // decisions, is refused too and leaves the recorded row byte-identical.
  const replayedAgain = await transaction.post({ identity: 'pi-enrollee', elect: 'withdraw', steward: 'withdraw' });
  expect(replayedAgain.status).toBe(400);
  expect(await db.queryFirst<Record<string, unknown>>(
    `SELECT * FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`, [project, 'pi-enrollee'])).toEqual(settled);
});
it('lets the owner withdraw enrolment from a suspended machine, and never restores it on reactivation', async () => {
  // An election recorded while the machine is active.
  expect((await ownerScreen({ identity: 'pi-enrollee', elect: 'elect' })).status).toBe(303);
  expect(await binding('pi-enrollee')).toMatchObject({ enrol_election: 'elected' });

  // The machine is suspended by its admin (transport plane).
  const suspended = await json('/api/v1/admin/endpoints/pi-enrollee/suspend', adminToken, { reason: 'retired mid-flight' });
  expect(suspended.status).toBe(200);
  expect(suspended.body).toMatchObject({ state: 'suspended' });

  // While suspended it cannot enrol at all, and the stale election cannot be
  // extended to it either: electing still requires an active machine.
  const suspendedEnrol = await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-while-suspended', name: 'pi-while-suspended', token: randomBytes(24).toString('hex') });
  expect(suspendedEnrol.status).toBe(403);
  expect(suspendedEnrol.body).toMatchObject({ error: { code: 'SUSPENDED' } });
  const reElectSuspended = await ownerScreen({ identity: 'pi-enrollee', elect: 'elect' });
  expect(reElectSuspended.status).toBe(403);
  expect(await binding('pi-enrollee')).toMatchObject({ enrol_election: 'elected' });

  // The owner withdraws the stale election WITHOUT an admin credential, which
  // is the whole point: revocation must not depend on the machine being alive.
  const withdrawn = await ownerScreen({ identity: 'pi-enrollee', elect: 'withdraw' });
  expect(withdrawn.status).toBe(303);
  expect(await binding('pi-enrollee')).toMatchObject({ enrol_election: 'none', enrol_elected_by: null });

  // Reactivation restores transport, never authority.
  const reactivated = await json('/api/v1/admin/endpoints/pi-enrollee/reactivate', adminToken, {});
  expect(reactivated.status).toBe(200);
  expect(reactivated.body).toMatchObject({ state: 'available' });

  const identity = await request('/api/v1/auth/identity', { headers: { Authorization: 'Bearer ' + enrollerToken } });
  expect(identity.status).toBe(200); // the credential genuinely works again
  const afterReactivation = await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-after-reactivation', name: 'pi-after-reactivation', token: randomBytes(24).toString('hex') });
  expect(afterReactivation.status).toBe(403); // ...and it holds no enrolment authority
  expect(afterReactivation.body).not.toMatchObject({ error: { code: 'SUSPENDED' } });
  expect(await endpointRow('pi-after-reactivation')).toBeNull();
  expect(await binding('pi-enrollee')).toMatchObject({ enrol_election: 'none' });
});

it('withdraws enrolment authority from a RETIRED identity on the real D1 runtime', async () => {
  expect((await ownerScreen({ identity: 'pi-enrollee', elect: 'elect' })).status).toBe(303);
  const retired = await json('/api/v1/admin/endpoints/pi-enrollee/retire', adminToken, { reason: 'provider retired' });
  expect(retired.status).toBe(200);
  expect(retired.body).toMatchObject({ status: 'retired' });

  // A retired identity is terminal for transport, but its election row is still
  // durable authority and must be revocable by the owner.
  const withdrawn = await ownerScreen({ identity: 'pi-enrollee', elect: 'withdraw' });
  expect(withdrawn.status).toBe(303);
  expect(await binding('pi-enrollee')).toMatchObject({ enrol_election: 'none' });
  expect(await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-retired-enrol', name: 'pi-retired-enrol', token: randomBytes(24).toString('hex') })).toMatchObject({ status: 401 });
});

it('keeps the separate election when steward consent is withdrawn, from either surface', async () => {
  // Owner surface: grant steward consent, elect, then withdraw steward consent.
  expect((await ownerScreen({ identity: 'fictional-host', steward: 'grant', elect: 'elect' })).status).toBe(303);
  expect(await binding('fictional-host')).toMatchObject({ consent_status: 'consented', enrol_election: 'elected' });

  expect((await ownerScreen({ identity: 'fictional-host', steward: 'withdraw' })).status).toBe(303);
  const afterOwnerWithdrawal = await binding('fictional-host');
  expect(afterOwnerWithdrawal).toMatchObject({ consent_status: 'none', enrol_election: 'elected' });
  // The two decisions are independent: steward authority is gone, the machine
  // enroller authority the owner granted separately is untouched.
  const stillElected = await db.queryFirst<{ scope: string }>(
    `SELECT scope FROM access_grants WHERE project_id = ? AND endpoint_id = ?`, [project, 'fictional-host']);
  expect(stillElected).toBeNull();

  // Admin surface: same preservation rule for the admin steward route.
  expect((await json('/api/v1/admin/access/steward-consent', adminToken,
    { identity_id: 'fictional-host', request_id: 'admin-consent-1' })).status).toBe(200);
  expect(await binding('fictional-host')).toMatchObject({ consent_status: 'consented', enrol_election: 'elected' });
  expect((await request('/api/v1/admin/access/steward-consent/fictional-host',
    { method: 'DELETE', headers: { Authorization: 'Bearer ' + adminToken } })).status).toBe(200);
  expect(await binding('fictional-host')).toMatchObject({ consent_status: 'none', enrol_election: 'elected' });
});
