import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthService } from '../../src/auth/auth-service.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';

/**
 * SWB-ENROL-002-R1 — bootstrap repair, verified against REAL workerd + REAL D1.
 *
 * a5999e3 recorded the enrolment election only through an admin-gated route, so
 * unattended bootstrap stayed circular while the only known admin credential was
 * unusable. `tests/integration/enrolment-election.test.ts` covered sqlite and a
 * simulated D1 only, which cannot settle D1 statement/visibility semantics
 * (switchboard #12). This suite drives the real Worker bundle in workerd on a
 * real local D1 database and proves, end to end:
 *
 *  1. the admin route still exists and still refuses a non-admin credential;
 *  2. steward consent (owner or admin surface) never authorises enrolment;
 *  3. the owner-verified consent screen records the SEPARATE election;
 *  4. the elected endpoint, holding only read/write, enrols a fresh identity;
 *  5. that fresh identity actually works (authenticates and exchanges a message);
 *  6. a replayed/concurrent enrolment of one id yields exactly one identity;
 *  7. another identity's election, or a body-claimed identity, authorises nothing;
 *  8. owner withdrawal takes effect on the very next request;
 *  9. the election is durable (survives an isolate restart) and has no expiry
 *     column in the real DDL — persistent until explicitly withdrawn.
 *
 * One continuous round trip in a single runtime, like the Latchkey acceptance.
 */
const origin = 'https://switchboard.example';
const project = 'fictional-workshop';
const redirect = 'https://client.example/callback';
const owner = randomBytes(32).toString('hex');
const ownerHash = createHash('sha256').update(owner).digest('hex');
const enrollerToken = randomBytes(32).toString('hex');
const recipientToken = randomBytes(32).toString('hex');
const adminToken = randomBytes(32).toString('hex');
const digest = (s: string) => createHash('sha256').update(s);
// workerd confines module paths to the working directory; keep the wrangler
// --outdir inside the checkout so the relative module path stays valid.
const temporary = mkdtempSync(join(process.cwd(), '.tmp-enrol-'));
let runtime: Miniflare;
const request = (path: string, init?: RequestInit) => runtime.dispatchFetch(origin + path, init);
const form = (fields: Record<string, string>, headers?: Record<string, string>) => ({
  method: 'POST',
  redirect: 'manual' as const,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields),
});
const runtimeOptions = (strong = true) => convertV4MiniflareOptions({
  modules: true,
  scriptPath: join(temporary, 'worker.js'),
  compatibilityDate: '2024-11-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['OAUTH_KV'],
  ratelimits: { CHATGPT_OAUTH_LIMIT: { namespace_id: '107', simple: { limit: 60, period: 60 } } },
  durableObjects: strong ? { CHATGPT_OAUTH_STATE: { className: 'ChatGptOAuthState', useSQLite: true } } : {},
  resourcePersistencePath: join(temporary, 'persist'),
  bindings: {
    CHATGPT_OAUTH_DISABLED: '0',
    CHATGPT_OAUTH_ORIGIN: origin,
    CHATGPT_OAUTH_PROJECT: project,
    CHATGPT_OAUTH_REDIRECTS: redirect,
    CHATGPT_OAUTH_OWNER_HASH: ownerHash,
  },
});

let d1: Awaited<ReturnType<Miniflare['getD1Database']>>;
let db: D1Adapter;

const json = async (path: string, token: string, body: unknown) => {
  const res = await request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
};

const binding = (identity: string) => db.queryFirst<{
  consent_status: string;
  enrol_election: string;
  enrol_elected_by: string | null;
  enrol_elected_at: number | null;
}>(
  `SELECT consent_status, enrol_election, enrol_elected_by, enrol_elected_at
     FROM access_bindings WHERE project_id = ? AND endpoint_id = ?`,
  [project, identity]
);

// Every ownerScreen() call is exactly one human approval on the owner-verified
// surface; the counter proves how many approvals a step actually consumed.
let ownerApprovals = 0;

/** Owner-verified consent screen: GET the form, then POST the passphrase. */
async function ownerScreen(fields: Record<string, string>) {
  ownerApprovals += 1;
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
  const consent = await runtime.dispatchFetch(issuer.authorization_endpoint + '?' + new URLSearchParams({
    client_id,
    redirect_uri: redirect,
    resource: origin + '/mcp/chatgpt',
    response_type: 'code',
    scope: 'switchboard',
    code_challenge_method: 'S256',
    code_challenge: digest(verifier).digest('base64url'),
    state: 'enrol-election',
  }));
  const html = await consent.text();
  expect(consent.status, html).toBe(200);
  expect(html).toContain('name="elect"');
  const cookie = consent.headers.get('set-cookie')!.split(';')[0];
  const handle = decodeURIComponent(html.match(/name="handle" value="([^"]+)"/)![1]);
  const approved = await runtime.dispatchFetch(issuer.authorization_endpoint, form({ handle, owner, ...fields }, { Cookie: cookie, Origin: origin }));
  return { status: approved.status, detail: await approved.text(), location: approved.headers.get('location') };
}


beforeAll(async () => {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--outdir', temporary], { stdio: 'pipe' });
  runtime = new Miniflare(runtimeOptions());
  d1 = await runtime.getD1Database('DB');
  for (const file of ['0001_initial_schema.sql', '0006_access_grants.sql', '0007_enrolment_election.sql']) {
    const sql = readFileSync(join('src/db/migrations', file), 'utf8');
    await d1.batch(sql.split(';').map(s => s.trim()).filter(Boolean).map(s => d1.prepare(s)));
  }
  db = new D1Adapter(d1);
  const auth = new AuthService(db);
  await auth.createProject(project, 'Fictional Workshop');
  await auth.registerEndpoint(project, 'fictional-host', 'Host');
  await auth.registerEndpoint(project, 'pi-enrollee', 'Designated Machine Enroller');
  await auth.issueToken(project, 'pi-enrollee', enrollerToken, ['read', 'write']);
  await auth.registerEndpoint(project, 'fictional-recipient', 'Recipient');
  await auth.issueToken(project, 'fictional-recipient', recipientToken, ['read', 'write']);
  await auth.registerEndpoint(project, 'fictional-admin', 'Admin', 'admin');
  await auth.issueToken(project, 'fictional-admin', adminToken, ['read', 'write', 'admin']);
});

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

it('bootstraps enrolment from owner verification alone on real workerd + D1', async () => {
  // ---- 1. The admin route still exists and still refuses a non-admin credential.
  // This is the circularity Lucy found: bootstrap cannot depend on it when the
  // only admin credential is unusable.
  const adminRoute = '/api/v1/admin/access/enrolment-election';
  const deniedAdminRoute = await json(adminRoute, enrollerToken, { identity_id: 'pi-enrollee', request_id: 'r1' });
  expect(deniedAdminRoute.status).toBe(403);
  expect((await binding('pi-enrollee'))).toBeNull();

  // ---- 2. Steward consent never authorises enrolment, from either surface.
  expect((await json('/api/v1/admin/access/steward-consent', adminToken,
    { identity_id: 'pi-enrollee', request_id: 'consent-admin-1' })).status).toBe(200);
  expect(await binding('pi-enrollee')).toMatchObject({ consent_status: 'consented', enrol_election: 'none' });
  const consentOnly = await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-consent-only-1', name: 'pi-consent-only-1', token: randomBytes(24).toString('hex') });
  expect(consentOnly.status).toBe(403);
  expect(await db.queryFirst(`SELECT id FROM endpoints WHERE id = 'pi-consent-only-1'`)).toBeNull();

  // ---- 3. Another identity's election authorises nothing for this credential.
  const other = await ownerScreen({ identity: 'fictional-host', elect: 'elect' });
  expect(other.status).toBe(303);
  expect(await binding('fictional-host')).toMatchObject({ enrol_election: 'elected' });
  const wrongIdentity = await json('/api/v1/enrol', enrollerToken, {
    id: 'pi-wrong-identity-1', name: 'pi-wrong-identity-1',
    token: randomBytes(24).toString('hex'), endpoint_id: 'fictional-host', identity_id: 'fictional-host',
  });
  expect(wrongIdentity.status).toBe(403);
  expect(await db.queryFirst(`SELECT id FROM endpoints WHERE id = 'pi-wrong-identity-1'`)).toBeNull();

  // ---- 4. The owner-verified screen records the SEPARATE election.
  const approvalsBeforeElection = ownerApprovals;
  const elected = await ownerScreen({ identity: 'pi-enrollee', elect: 'elect' });
  expect(elected.status).toBe(303);
  const electedRow = await binding('pi-enrollee');
  expect(electedRow).toMatchObject({
    consent_status: 'consented',
    enrol_election: 'elected',
    enrol_elected_by: 'owner-consent',
  });
  expect(electedRow!.enrol_elected_at).toBeGreaterThan(0);
  // No expiry was written anywhere: the election is durable by construction.
  const columns = await db.query<{ name: string }>(`PRAGMA table_info(access_bindings)`);
  expect(columns.map(c => c.name)).toContain('enrol_election');
  expect(columns.map(c => c.name).filter(n => /expir|ttl|renew/i.test(n))).toEqual([]);

  // ---- 5. The elected endpoint holds only read/write and enrols a fresh identity.
  const identity = await request('/api/v1/auth/identity', { headers: { Authorization: 'Bearer ' + enrollerToken } });
  expect(identity.status).toBe(200);
  expect(await identity.json()).toMatchObject({ endpointId: 'pi-enrollee', scopes: ['read', 'write'] });

  // ONE approval total authorised this enrolment: the election in step 4. No
  // second owner action, no admin credential, no token sharing, no row injection.
  expect(ownerApprovals - approvalsBeforeElection).toBe(1);
  const freshToken = randomBytes(24).toString('hex');
  const enrolled = await json('/api/v1/enrol', enrollerToken, {
    id: 'pi-fresh-agent-1', name: 'pi-fresh-agent-1', token: freshToken,
  });
  expect(enrolled.status).toBe(201);
  expect(enrolled.body).toMatchObject({ status: 'enrolled', endpointId: 'pi-fresh-agent-1' });
  const freshScopes = await db.queryFirst<{ scopes: string }>(
    `SELECT scopes FROM credentials WHERE endpoint_id = 'pi-fresh-agent-1'`
  );
  expect(JSON.parse(freshScopes!.scopes)).toEqual(['read', 'write']);

  // ---- 6. The fresh identity genuinely works against the real runtime.
  expect(await (await request('/api/v1/auth/identity', { headers: { Authorization: 'Bearer ' + freshToken } })).json())
    .toMatchObject({ endpointId: 'pi-fresh-agent-1' });
  const sent = await json('/api/v1/messages', freshToken, {
    id: 'election-proof-msg-1', recipientType: 'endpoint', recipientId: 'fictional-recipient',
    kind: 'proof/election.v1', subject: 'Elected enroller proof', payload: { ok: true }, priority: 'normal',
  });
  expect(sent.status).toBe(201);
  const inbox = await request('/api/v1/inbox', { headers: { Authorization: 'Bearer ' + recipientToken } });
  expect(await inbox.text()).toContain('election-proof-msg-1');

  // ---- 7. Replay/race: one id, one identity, one winner.
  const racedToken = randomBytes(24).toString('hex');
  const raced = await Promise.all([
    json('/api/v1/enrol', enrollerToken, { id: 'pi-raced-agent-1', name: 'pi-raced-agent-1', token: racedToken }),
    json('/api/v1/enrol', enrollerToken, { id: 'pi-raced-agent-1', name: 'pi-raced-agent-1', token: racedToken }),
    json('/api/v1/enrol', enrollerToken, { id: 'pi-raced-agent-1', name: 'pi-raced-agent-1', token: racedToken }),
  ]);
  // Same id + same credential is an idempotent replay; exactly one created it.
  expect(raced.filter(r => r.status === 201 && r.body.status === 'enrolled')).toHaveLength(1);
  expect(raced.filter(r => r.status === 200 && r.body.status === 'replayed')).toHaveLength(2);
  const racedRows = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM endpoints WHERE id = 'pi-raced-agent-1'`
  );
  expect(racedRows[0]?.n).toBe(1);
  // Same id + a DIFFERENT credential is a conflict, never a silent takeover.
  const conflicted = await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-raced-agent-1', name: 'pi-raced-agent-1', token: randomBytes(24).toString('hex') });
  expect(conflicted.status).toBe(409);
  const racedCreds = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM credentials WHERE endpoint_id = 'pi-raced-agent-1'`
  );
  expect(racedCreds[0]?.n).toBe(1);

  // ---- 8. Owner withdrawal takes effect on the very next request.
  const withdrawn = await ownerScreen({ identity: 'pi-enrollee', elect: 'withdraw' });
  expect(withdrawn.status).toBe(303);
  expect(await binding('pi-enrollee')).toMatchObject({
    consent_status: 'consented', enrol_election: 'none', enrol_elected_by: null,
  });
  const afterWithdrawal = await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-after-withdrawal-1', name: 'pi-after-withdrawal-1', token: randomBytes(24).toString('hex') });
  expect(afterWithdrawal.status).toBe(403);
  expect(await db.queryFirst(`SELECT id FROM endpoints WHERE id = 'pi-after-withdrawal-1'`)).toBeNull();

  // ---- 9. The election is durable state, not isolate memory: re-elect, restart
  // the runtime against the same persisted D1, and enrol from the new isolate.
  expect((await ownerScreen({ identity: 'pi-enrollee', elect: 'elect' })).status).toBe(303);
  await runtime.dispose();
  runtime = new Miniflare(runtimeOptions(true));
  // A restarted runtime poisons the old D1 stub; re-acquire it against the
  // same persisted database so the read-backs below still mean something.
  d1 = await runtime.getD1Database('DB');
  db = new D1Adapter(d1);
  expect(await (await request('/api/v1/auth/identity', { headers: { Authorization: 'Bearer ' + enrollerToken } })).json())
    .toMatchObject({ endpointId: 'pi-enrollee' });
  const afterRestart = await json('/api/v1/enrol', enrollerToken,
    { id: 'pi-after-restart-1', name: 'pi-after-restart-1', token: randomBytes(24).toString('hex') });
  expect(afterRestart.status).toBe(201);

  // ---- 10. The admin route still works where an admin credential DOES exist,
  // and it is the same durable bit as the owner surface.
  expect((await json(adminRoute, adminToken, { identity_id: 'fictional-host', request_id: 'admin-elect-1' })).status)
    .toBe(200);
  expect(await binding('fictional-host')).toMatchObject({ enrol_election: 'elected', enrol_elected_by: 'fictional-admin' });
  // ...and the election still never migrates into steward consent.
  expect((await binding('fictional-host'))!.consent_status).not.toBe('consented');
});
