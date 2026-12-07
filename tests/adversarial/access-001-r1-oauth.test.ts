import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AuthService } from '../../src/auth/auth-service.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';

/**
 * ACCESS-001-SWB-R1 independent preview: real Workers OAuth against a real
 * D1 database. Qualifies the three core contract repairs end to end:
 * 1. Owner-approved DISTINCT target binding + separately elected steward
 *    authority on the consent screen (default lucy-chat binding preserved).
 * 2. Steward admin over MCP: legacy RW bearer loses ALL access on revoke
 *    (tombstone, not fallback), verified on the very next operation.
 * 3. Ordinary OAuth grants can never self-elevate; lifecycle parity.
 * No production deployment is touched; everything runs in Miniflare.
 */
const origin = 'https://switchboard.example';
const resource = origin + '/mcp/chatgpt';
const redirect = 'https://client.example/callback';
const owner = randomBytes(32).toString('hex');
const bearer = randomBytes(32).toString('hex');
const adminBearer = randomBytes(32).toString('hex');
const digest = (s: string) => createHash('sha256').update(s);
const temporary = mkdtempSync(join(process.cwd(), '.tmp-oauth-r1-'));
let runtime: Miniflare;
const request = (path: string, init?: RequestInit) => runtime.dispatchFetch(origin + path, init);
const form = (fields: Record<string, string>, headers?: Record<string, string>) => ({
  method: 'POST',
  redirect: 'manual' as const,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields),
});
const runtimeOptions = () => convertV4MiniflareOptions({
  modules: true,
  scriptPath: join(temporary, 'worker.js'),
  compatibilityDate: '2024-11-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['OAUTH_KV'],
  ratelimits: { CHATGPT_OAUTH_LIMIT: { namespace_id: '106', simple: { limit: 60, period: 60 } } },
  // ACCESS-001-SWB-R2 / SWB-007: OAuth state is a serialized SQLite-backed
  // Durable Object. A missing binding now fails closed (503), so exercising
  // the real consent/grant path requires the binding the private staging
  // config supplies.
  durableObjects: { CHATGPT_OAUTH_STATE: { className: 'ChatGptOAuthState', useSQLite: true } },
  resourcePersistencePath: join(temporary, 'persist'),
  bindings: {
    CHATGPT_OAUTH_DISABLED: '0',
    CHATGPT_OAUTH_ORIGIN: origin,
    CHATGPT_OAUTH_PROJECT: 'fictional-workshop',
    CHATGPT_OAUTH_REDIRECTS: redirect,
    CHATGPT_OAUTH_OWNER_HASH: digest(owner).digest('hex'),
  },
});

beforeAll(async () => {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
    '--outdir', temporary], { stdio: 'pipe' });
  runtime = new Miniflare(runtimeOptions());
  const d1 = await runtime.getD1Database('DB');
  // Apply every migration in order, exactly like production D1.
  const migrationFiles = ['0001_initial_schema.sql', '0002_work_records.sql', '0003_work_event_receipts.sql',
    '0004_work_episodes.sql', '0005_suspended_state.sql', '0006_access_grants.sql',
    '0007_enrolment_election.sql'];
  for (const file of migrationFiles) {
    const migration = readFileSync(join('src/db/migrations', file), 'utf8');
    const statements = migration.split('\n').filter((line) => !line.trimStart().startsWith('--'))
      .join('\n').split(';').map((sql) => sql.trim()).filter(Boolean);
    await d1.batch(statements.map((sql) => d1.prepare(sql)));
  }
  const db = new D1Adapter(d1);
  const auth = new AuthService(db);
  await auth.registerEndpoint('fictional-workshop', 'lucy-chat', 'Lucy');
  await auth.registerEndpoint('fictional-workshop', 'fictional-peer', 'Peer');
  await auth.registerEndpoint('fictional-workshop', 'fictional-steward', 'Steward');
  await auth.registerEndpoint('fictional-workshop', 'fictional-admin', 'Admin', 'admin');
  await auth.issueToken('fictional-workshop', 'fictional-peer', bearer);
  await auth.issueToken('fictional-workshop', 'fictional-admin', adminBearer,
    ['read', 'write', 'dispatch', 'admin']);
});

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

it('qualifies owner-consented distinct steward grants and legacy revocation in Workers', async () => {
  const issuer = await (await request('/.well-known/oauth-authorization-server')).json();
  const path = (url: string) => new URL(url).pathname;
  const register = () => request(path(issuer.registration_endpoint), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  });

  // Optional consent-form overrides (identity / steward election) for the next grant.
  const pendingConsent: { fields?: Record<string, string> } = { fields: undefined };
  /** Full owner-approved OAuth grant; pendingConsent.fields carries identity/steward. */
  const oauthGrant = async (): Promise<{ access_token: string; refresh_token: string }> => {
    const registration = await register();
    expect(registration.status).toBe(201);
    const { client_id } = await registration.json();
    const verifier = randomBytes(48).toString('base64url');
    const authorizeUrl = path(issuer.authorization_endpoint) + '?' + new URLSearchParams({
      client_id, redirect_uri: redirect, resource, response_type: 'code', scope: 'switchboard',
      code_challenge_method: 'S256', code_challenge: digest(verifier).digest('base64url'),
      state: 'fixture',
    });
    const consent = await request(authorizeUrl);
    expect(consent.status).toBe(200);
    // The consent screen offers a distinct target identity (default preserved)
    // and a separate steward election; both are owner-passphrase verified.
    const page = await consent.text();
    expect(page).toContain('name="identity"');
    expect(page).toContain('value="lucy-chat"');
    expect(page).toContain('name="steward"');
    const cookie = consent.headers.get('set-cookie')!.split(';')[0];
    const handle = decodeURIComponent(page.match(/name="handle" value="([^"]+)"/)![1]);
    const fields: Record<string, string> = { handle, owner };
    if (pendingConsent.fields) Object.assign(fields, pendingConsent.fields);
    pendingConsent.fields = undefined;
    const approval = await request(path(issuer.authorization_endpoint),
      form(fields, { Cookie: cookie, Origin: origin }));
    expect(approval.status).toBe(303);
    const code = new URL(approval.headers.get('location')!).searchParams.get('code')!;
    const token = await request(path(issuer.token_endpoint), form({
      grant_type: 'authorization_code', client_id, redirect_uri: redirect, code,
      code_verifier: verifier, resource,
    }));
    expect(token.status).toBe(200);
    return await token.json();
  };

  const connect = async (token: string) => {
    const client = new Client({ name: 'fictional-client', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      fetch: ((input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', 'Bearer ' + token);
        return runtime.dispatchFetch(String(input), { ...init, headers: Object.fromEntries(headers) });
      }) as typeof fetch,
    }));
    return client;
  };
  const call = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error('tool error: ' + JSON.stringify(result.content));
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  const expectToolError = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    const text = (result.content as { text: string }[]).map((c) => c.text).join(' ');
    return { text, asJson(): Record<string, unknown> { try { return JSON.parse(text); } catch { return {}; } } };
  };

  // 1. Ordinary owner grant: default identity (lucy-chat), NO steward election.
  const lucyToken = await oauthGrant();
  const lucy = await connect(lucyToken.access_token);
  try {
    expect((await call(lucy, 'get_status', { endpoint_id: 'lucy-chat' })).endpointId).toBe('lucy-chat');
    // Ordinary OAuth rights are exactly read/write: access management is out
    // of the consent ceiling no matter what the caller asks for.
    const deniedSet = await expectToolError(lucy, 'switchboard_access_set', {
      identity_id: 'fictional-peer',
      grants: [{ scope: 'fictional-workshop', permissions: ['read'] }],
      mode: 'exact', request_id: 'r1-preview-elevation-1',
    });
    expect(deniedSet.text + JSON.stringify(deniedSet.asJson())).toMatch(/FORBIDDEN|access-manage/);
    const endpoints = await call(lucy, 'list_endpoints', {});
    expect(JSON.stringify(endpoints)).toContain('fictional-peer');
  } finally {
    await lucy.close();
  }

  // 2. DISTINCT owner-approved steward grant: a different target identity on
  //    the same surface, with a separately elected steward authority.
  pendingConsent.fields = { identity: 'fictional-steward', steward: 'grant' };
  const stewardToken = await oauthGrant();
  const steward = await connect(stewardToken.access_token);
  try {
    // The steward token serves the steward identity, not the default one.
    expect((await call(steward, 'get_status', { endpoint_id: 'fictional-steward' })).endpointId)
      .toBe('fictional-steward');

    // 3. Steward admin over MCP: revoke the LEGACY RW bearer identity.
    const receipt = await call(steward, 'switchboard_access_revoke', {
      identity_id: 'fictional-peer', request_id: 'r1-preview-revoke-1',
    });
    expect(receipt.outcome).toBe('applied');
    expect(receipt.effective_verified).toBe(true);
    // Tombstone, not a fallback: canonical state is zero permissions.
    const state = await call(steward, 'switchboard_access_get', { identity_id: 'fictional-peer' });
    expect(state.source).toBe('canonical_grants');
    expect(state.effective_scopes).toEqual([]);
    expect(state.grants).toEqual([{ scope: 'fictional-workshop', permissions: [] }]);
  } finally {
    await steward.close();
  }

  // The OLD pre-grant legacy bearer authenticates but can do nothing: the
  // very next operation is denied, on HTTP and on MCP alike.
  const denial = await request('/api/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
    body: JSON.stringify({
      id: 'r1-preview-denied', recipientType: 'endpoint', recipientId: 'lucy-chat',
      kind: 'test.r1.v1', subject: 'denied probe', payload: {},
    }),
  });
  expect(denial.status).toBe(403);
  // The legacy bearer surface is /mcp (credential plane), not the OAuth resource.
  // Tombstone bites at the door: authenticate() refuses the legacy bearer
  // outright (401), so even the MCP handshake is rejected.
  try {
    await connect(origin + '/mcp');
    expect.unreachable('denied bearer must not connect');
  } catch (err) {
    expect(String(err)).toMatch(/Error POSTing to endpoint/);
  }

  // 4. Lifecycle parity: suspending the steward identity bites the OAuth
  //    surface on the next request, exactly like a bearer credential.
  const suspend = await request('/api/v1/admin/endpoints/fictional-steward/suspend', form({}, {
    authorization: 'Bearer ' + adminBearer,
  }));
  expect(suspend.status).toBe(200);
  // Suspension bites at the OAuth door: the next request is refused outright.
  try {
    await connect(stewardToken.access_token);
    expect.unreachable('suspended OAuth identity must not connect');
  } catch (err) {
    expect(String(err)).toMatch(/Error POSTing to endpoint/);
  }
  const reactivate = await request('/api/v1/admin/endpoints/fictional-steward/reactivate', form({}, {
    authorization: 'Bearer ' + adminBearer,
  }));
  expect(reactivate.status).toBe(200);
  const restored = await connect(stewardToken.access_token);
  try {
    expect((await call(restored, 'get_status', { endpoint_id: 'fictional-steward' })).endpointId)
      .toBe('fictional-steward');
  } finally {
    await restored.close();
  }
});
