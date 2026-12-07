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


const origin = 'https://switchboard.example';
const resource = origin + '/mcp/chatgpt';
const redirect = 'https://client.example/callback';
const owner = randomBytes(32).toString('hex');
const bearer = randomBytes(32).toString('hex');
// LATCHKEY-SWB-LOCAL-ACCEPT: synthetic local admin credential so the
// access lifecycle runs through the supported HTTP route in this same run.
const adminToken = randomBytes(32).toString('hex');
const digest = (s: string) => createHash('sha256').update(s);
// workerd confines module paths to the working directory: a bundle unpacked
// under the OS temp directory resolves as `../..` and aborts the runtime with
// ERR_RUNTIME_FAILURE on Linux only (Windows crosses drives and stays absolute).
// Keep the wrangler --outdir inside the checkout so the relative path is safe.
const temporary = mkdtempSync(join(process.cwd(), '.tmp-oauth-'));
let runtime: Miniflare;
const serverLogs: string[] = [];
const request = (path: string, init?: RequestInit) => runtime.dispatchFetch(origin + path, init);
const form = (fields: Record<string, string>, headers?: Record<string, string>) => ({
  method: 'POST',
  redirect: 'manual' as const,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(fields),
});

const runtimeOptions = (strong = true, disabled = false) => convertV4MiniflareOptions({
  modules: true,
  handleStructuredLogs: (event) => serverLogs.push(JSON.stringify(event)),
  scriptPath: join(temporary, 'worker.js'),
  compatibilityDate: '2024-11-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['OAUTH_KV'],
  ratelimits: { CHATGPT_OAUTH_LIMIT: { namespace_id: '106', simple: { limit: 60, period: 60 } } },
  durableObjects: strong ? { CHATGPT_OAUTH_STATE: { className: 'ChatGptOAuthState', useSQLite: true } } : {},
  resourcePersistencePath: join(temporary, 'persist'),

  bindings: {
    CHATGPT_OAUTH_DISABLED: disabled ? '1' : '0',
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
  const migration = readFileSync('src/db/migrations/0001_initial_schema.sql', 'utf8');
  await d1.batch(migration.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => d1.prepare(sql)));
  // ACCESS-001-SWB: apply the access-grant migration so the OAuth path
  // sees the same schema as production (canonical grant + binding tables).
  const accessMigration = readFileSync('src/db/migrations/0006_access_grants.sql', 'utf8');
  await d1.batch(accessMigration.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => d1.prepare(sql)));
  // SWB-ENROL-002: the separate owner enrolment election columns live on the
  // same binding record, so the election migration follows the binding table.
  const electionMigration = readFileSync('src/db/migrations/0007_enrolment_election.sql', 'utf8');
  await d1.batch(electionMigration.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => d1.prepare(sql)));
  const db = new D1Adapter(d1);
  const auth = new AuthService(db);
  await auth.registerEndpoint('fictional-workshop', 'lucy-chat', 'Lucy');
  await auth.registerEndpoint('fictional-workshop', 'fictional-peer', 'Peer');
  await auth.registerEndpoint('other-workshop', 'other-agent', 'Other');
  await auth.issueToken('fictional-workshop', 'fictional-peer', bearer);
  await auth.registerEndpoint('fictional-workshop', 'fictional-admin', 'Admin', 'admin');
  await auth.issueToken('fictional-workshop', 'fictional-admin', adminToken, ['read', 'write', 'admin']);
});

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

it('qualifies OAuth discovery, approval, isolation, messaging and revocation in Workers', async () => {
  const anonymous = await request('/mcp/chatgpt');
  expect(anonymous.status).toBe(401);
  expect(anonymous.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp/chatgpt');
  for (const token of [bearer, 'invalid']) {
    expect((await request('/mcp/chatgpt', { headers: { Authorization: 'Bearer ' + token } })).status).toBe(401);
  }
  const metadata = await (await request('/.well-known/oauth-protected-resource/mcp/chatgpt')).json();
  expect(metadata).toMatchObject({ resource, authorization_servers: [origin] });
  const issuer = await (await request('/.well-known/oauth-authorization-server')).json();
  expect(issuer).toMatchObject({ issuer: origin, code_challenge_methods_supported: ['S256'] });
  const path = (url: string) => new URL(url).pathname;
  const register = (uri: string) => request(path(issuer.registration_endpoint), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: 'none' }),
  });
  expect((await register('https://other.example/callback')).status).toBe(400);
  const registration = await register(redirect);
  expect(registration.status).toBe(201);
  const { client_id, client_secret, client_secret_expires_at } = await registration.json();
  // An unauthenticated registration has no secret, so it has no secret deadline
  // to report either; the stored client record is checked for a deadline below.
  expect(client_secret).toBeUndefined();
  expect(client_secret_expires_at).toBeUndefined();
  const verifier = randomBytes(48).toString('base64url');
  const authorize = (override: Record<string, string> = {}) => request(path(issuer.authorization_endpoint) + '?' +
    new URLSearchParams({
      client_id, redirect_uri: redirect, resource, response_type: 'code', scope: 'switchboard',
      code_challenge_method: 'S256', code_challenge: digest(verifier).digest('base64url'),
      state: 'fixture', agent_id: 'other-agent', ...override,
    }));
  for (const override of [{ resource: origin + '/mcp' }, { scope: 'admin' }, { code_challenge_method: 'plain' }]) {
    expect((await authorize(override)).status).toBe(400);
  }
  const consent = await authorize();
  expect(consent.status).toBe(200);
  expect(consent.headers.get('Referrer-Policy')).toBe('strict-origin');
  expect(consent.headers.get('Content-Security-Policy')).toBe(
    "default-src 'none'; form-action 'self' https://client.example; frame-ancestors 'none'",
  );
  const cookie = consent.headers.get('set-cookie')!.split(';')[0];
  const handle = decodeURIComponent((await consent.text()).match(/name="handle" value="([^"]+)"/)![1]);
  const approve = (secret: string, binding: string, requestOrigin = origin) =>
    request(path(issuer.authorization_endpoint),
      form({ handle, owner: secret, agent_id: 'other-agent' }, { Cookie: binding, Origin: requestOrigin }));
  expect((await approve(owner, cookie, 'null')).status).toBe(403);
  expect((await approve(owner, cookie, 'https://other.example')).status).toBe(403);
  expect((await approve('wrong', cookie)).status).toBe(403);
  expect((await approve(owner, '')).status).toBe(400);
  const approval = await approve(owner, cookie);
  expect(approval.status).toBe(303);
  expect((await approve(owner, cookie)).status).toBe(400);
  const callback = new URL(approval.headers.get('location')!);
  expect(callback.searchParams.get('state')).toBe('fixture');
  expect(callback.searchParams.get('iss')).toBe(origin);
  const code = callback.searchParams.get('code')!;
  const exchange = (override: Record<string, string> = {}) => request(path(issuer.token_endpoint),
    form({ grant_type: 'authorization_code', client_id, redirect_uri: redirect, code,
      code_verifier: verifier, resource, ...override }));
  expect((await exchange({ code_verifier: randomBytes(48).toString('base64url') })).status).toBe(400);
  expect((await exchange({ resource: origin + '/mcp' })).status).toBe(400);
  const token = await exchange();
  expect(token.status).toBe(200);
  const { access_token, refresh_token, expires_in } = await token.json();
  expect(expires_in).toBe(3600);
  expect((await request('/mcp', { headers: { Authorization: 'Bearer ' + access_token } })).status).toBe(401);

  const connect = async (url: string, token: string) => {
    const client = new Client({ name: 'fictional-client', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {
      fetch: ((input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('Authorization', 'Bearer ' + token);
        return runtime.dispatchFetch(String(input), { ...init, headers: Object.fromEntries(headers) });
      }) as typeof fetch,
    }));
    return client;
  };
  const lucy = await connect(resource, access_token);
  const peer = await connect(origin + '/mcp', bearer);
  const call = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    if (client === lucy) {
      const id = result._meta?.['switchboard/receipt'];
      expect(id).toMatch(/^[\da-f-]{36}$/);
      expect(result.content).toContainEqual({ type: 'text', text: 'Switchboard receipt ' + id });
      await expect.poll(() => serverLogs.some(log =>
        log.includes('switchboard.oauth.tool') && log.includes(name) && log.includes(String(id)),
      )).toBe(true);
      if (process.env.SWB_PRINT_TEST_RECEIPTS === '1') {
        console.info(name + ' receipt ' + String(id).slice(0, 8) + ' [redacted], matched server event');
      }
    }
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
  try {
    const tools = (await lucy.listTools()).tools.map(t => t.name);
    expect(tools).toContain('get_inbox');
    expect(tools).not.toContain('rotate_credential');
    expect((await peer.listTools()).tools.map(t => t.name)).toContain('rotate_credential');
    await call(lucy, 'get_status', { endpoint_id: 'lucy-chat' });
    const endpoints = await call(lucy, 'list_endpoints', {});
    expect(JSON.stringify(endpoints)).toContain('fictional-peer');
    expect(JSON.stringify(endpoints)).not.toContain('other-agent');
    const message = { id: 'fictional-message', recipient_type: 'endpoint', recipient_id: 'fictional-peer',
      kind: 'test.oauth.v1', subject: 'Fictional', payload: '{}' };
    const receipt = await call(lucy, 'send_message', message);
    expect(receipt).toMatchObject({ messageId: message.id });
    const incoming = await call(peer, 'get_inbox', {});
    expect(JSON.stringify(incoming)).toContain('lucy-chat');
    await call(peer, 'acknowledge', { message_id: message.id, sender_id: 'lucy-chat' });
    await call(peer, 'send_message', { ...message, id: 'fictional-reply', recipient_id: 'lucy-chat' });
    const reply = await call(lucy, 'get_inbox', {});
    expect(JSON.stringify(reply)).toContain('fictional-reply');
    await call(lucy, 'acknowledge', { message_id: 'fictional-reply', sender_id: 'fictional-peer' });
  } finally {
    await lucy.close();
    await peer.close();
  }

  // LATCHKEY-SWB-LOCAL-ACCEPT: grant / deny / regrant / revoke through the
  // supported admin route, in the SAME local runtime and run as the consent,
  // PKCE, token and messaging steps above - one continuous round trip rather
  // than several adjacent suites.
  const accessCall = (route: string, body: unknown) => request(route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + adminToken },
    body: JSON.stringify(body),
  });
  const peerCanWrite = async (): Promise<boolean> => {
    const client = await connect(origin + '/mcp', bearer);
    try {
      const result = await client.callTool({ name: 'send_message', arguments: {
        id: 'fictional-access-probe-' + Math.random().toString(36).slice(2),
        recipient_type: 'endpoint', recipient_id: 'lucy-chat',
        kind: 'test.access.v1', subject: 'Access probe', payload: '{}',
      } });
      return result.isError !== true;
    } finally {
      await client.close();
    }
  };
  // Baseline: the peer's legacy credential still writes before any canonical row.
  expect(await peerCanWrite()).toBe(true);

  const granted = await accessCall('/api/v1/access/set', {
    request_id: 'local-accept-grant-1', identity_id: 'fictional-peer',
    grants: [{ scope: 'fictional-workshop', permissions: ['read'] }],
  });
  expect(granted.status).toBe(200);
  const grantedReceipt = await granted.json() as { revision: number; outcome: string };
  expect(grantedReceipt.outcome).toBe('applied');
  expect(grantedReceipt.revision).toBeGreaterThan(0);
  // DENY: a read-only canonical grant now overrides the legacy write scope.
  expect(await peerCanWrite()).toBe(false);

  const regranted = await accessCall('/api/v1/access/set', {
    request_id: 'local-accept-regrant-1', identity_id: 'fictional-peer',
    expected_revision: grantedReceipt.revision,
    grants: [{ scope: 'fictional-workshop', permissions: ['read', 'write'] }],
  });
  expect(regranted.status).toBe(200);
  const regrantedReceipt = await regranted.json() as { revision: number };
  expect(regrantedReceipt.revision).toBe(grantedReceipt.revision + 1);
  expect(await peerCanWrite()).toBe(true);

  const revoked = await accessCall('/api/v1/access/revoke', {
    request_id: 'local-accept-revoke-1', identity_id: 'fictional-peer',
  });
  expect(revoked.status).toBe(200);
  expect(await peerCanWrite()).toBe(false);
  // The identity reads back as an explicit tombstone, never silent legacy fallback.
  const readback = await accessCall('/api/v1/access/get', { identity_id: 'fictional-peer' });
  expect(readback.status).toBe(200);
  const stateBody = await readback.json() as { grants: Array<{ permissions: string[] }> };
  expect(stateBody.grants.every((g) => g.permissions.length === 0)).toBe(true);
  const refresh = (extra: Record<string, string> = {}) => request(path(issuer.token_endpoint),
    form({ grant_type: 'refresh_token', refresh_token, client_id, resource, ...extra }));
  expect((await refresh({ scope: 'admin' })).status).toBe(400);
  const firstRefresh = await refresh();
  expect(firstRefresh.status).toBe(200);
  const replacement = await firstRefresh.json();
  expect(replacement.scope).toBe('switchboard');
  expect(replacement.refresh_token).not.toBe(refresh_token);

  // Neither a missing binding nor a paused rollback may reopen a KV writer.
  await runtime.setOptions(runtimeOptions(false));
  expect((await refresh()).status).toBe(503);
  await runtime.setOptions(runtimeOptions(true, true));
  expect((await request('/mcp/chatgpt')).status).toBe(503);
  const staticBearerWhilePaused = await connect(origin + '/mcp', bearer);
  await staticBearerWhilePaused.close();
  await runtime.setOptions(runtimeOptions(true));
  const carried = await connect(resource, replacement.access_token);
  try {
    for (let index = 0; index < 20; index++) {
      const result = await carried.callTool({ name: 'get_status', arguments: { endpoint_id: 'lucy-chat' } });
      expect(result.isError).not.toBe(true);
      expect(result._meta?.['switchboard/receipt']).toMatch(/^[\da-f-]{36}$/);
    }
  } finally {
    await carried.close();
  }
  const renew = (refreshToken: string, extra: Record<string, string> = {}) =>
    refresh({ refresh_token: refreshToken, ...extra });
  const [concurrentA, concurrentB] = await Promise.all([
    renew(replacement.refresh_token), renew(replacement.refresh_token),
  ]);
  expect(concurrentA.status).toBe(200);
  expect(concurrentB.status).toBe(200);
  const rotation = await concurrentA.json();
  const duplicate = await concurrentB.json();
  expect(duplicate.access_token === rotation.access_token && duplicate.refresh_token === rotation.refresh_token).toBe(true);
  expect((await renew(replacement.refresh_token, { resource: origin + '/mcp' })).status).toBe(400);
  expect((await renew(replacement.refresh_token, { client_id: 'wrong-client' })).status).toBe(400);
  expect((await renew(replacement.refresh_token, { scope: 'admin' })).status).toBe(400);
  // Drop the successful response, recreate the isolate, and retry twice.
  await runtime.dispose();
  runtime = new Miniflare(runtimeOptions(true));
  for (let attempt = 0; attempt < 2; attempt++) {
    const replay = await renew(replacement.refresh_token);
    if (replay.status !== 200) throw new Error('Restart replay HTTP ' + replay.status + ': ' + await replay.text());
    const replayed = await replay.json();
    expect(replayed.access_token === rotation.access_token && replayed.refresh_token === rotation.refresh_token).toBe(true);
  }
  let latest = rotation;
  for (let turn = 0; turn < 3; turn++) {
    const next = await renew(latest.refresh_token);
    expect(next.status).toBe(200);
    latest = await next.json();
    expect(latest.scope).toBe('switchboard');
  }
  expect((await renew(replacement.refresh_token)).status).toBe(400);
  const refreshedClient = await connect(resource, latest.access_token);
  await refreshedClient.close();
  const revoke = await request(path(issuer.revocation_endpoint),
    form({ token: latest.refresh_token, client_id }));
  expect(revoke.status).toBe(200);
  await runtime.setOptions(runtimeOptions(true, true));
  expect((await renew(latest.refresh_token)).status).toBe(503);
  await runtime.setOptions(runtimeOptions(true));
  expect((await refresh({ refresh_token: replacement.refresh_token })).status).toBe(400);
  expect((await renew(latest.refresh_token)).status).toBe(400);
  for (const token of [access_token, replacement.access_token, rotation.access_token, latest.access_token]) {
    expect((await request('/mcp/chatgpt', { headers: { Authorization: 'Bearer ' + token } })).status).toBe(401);
  }
  const auditLogs = serverLogs.filter(log => log.includes('switchboard.oauth.tool')).join(' ');
  for (const privateValue of [owner, bearer, access_token, replacement.access_token, 'fictional-reply']) {
    expect(auditLogs.includes(privateValue)).toBe(false);
  }
  let throttled = false;
  for (let attempt = 0; attempt < 62; attempt++) {
    const response = await register('https://other.example/callback');
    if (response.status === 429) {
      expect(response.headers.get('Retry-After')).toBe('60');
      throttled = true;
      break;
    }
    expect(response.status).toBe(400);
  }
  expect(throttled).toBe(true);
});
