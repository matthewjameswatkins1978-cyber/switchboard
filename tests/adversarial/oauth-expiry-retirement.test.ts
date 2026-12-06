import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { retirementFailureLog } from '../../src/auth/oauth-records.js';

// workerd confines module paths to its working directory, so the dry-run bundle
// must stay inside the checkout (the same constraint the OAuth test hit on Linux).
const temporary = mkdtempSync(join(process.cwd(), '.tmp-retire-'));
const origin = 'https://switchboard.example';
const redirect = 'https://client.example/callback';
const owner = randomBytes(32).toString('hex');
const digest = (s: string) => createHash('sha256').update(s);
let runtime: Miniflare;

const runtimeOptions = () => convertV4MiniflareOptions({
  modules: true,
  scriptPath: join(temporary, 'entry.js'),
  compatibilityDate: '2024-11-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['OAUTH_KV'],
  durableObjects: { CHATGPT_OAUTH_STATE: { className: 'ChatGptOAuthState', useSQLite: true } },
  ratelimits: { CHATGPT_OAUTH_LIMIT: { namespace_id: '106', simple: { limit: 60, period: 60 } } },
  resourcePersistencePath: join(temporary, 'persist'),
  bindings: {
    CHATGPT_OAUTH_DISABLED: '0',
    CHATGPT_OAUTH_ORIGIN: origin,
    CHATGPT_OAUTH_PROJECT: 'fictional-workshop',
    CHATGPT_OAUTH_REDIRECTS: redirect,
    CHATGPT_OAUTH_OWNER_HASH: digest(owner).digest('hex'),
  },
});

beforeAll(() => {
  const entry = join(temporary, 'entry.ts');
  writeFileSync(entry, `
    import worker, { ChatGptOAuthState as Actor } from '../src/server/worker.ts';
    export default worker;
    export class ChatGptOAuthState extends Actor {
      constructor(state, env) {
        super(state, env);
        this.fixtureStorage = state.storage;
      }
      fetch(request) {
        if (new URL(request.url).pathname === '/fixture-records') {
          return Response.json(this.fixtureStorage.sql.exec(
            'SELECT name, value, expiration FROM oauth_record ORDER BY name'
          ).toArray());
        }
        return super.fetch(request);
      }
    }
  `);
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', entry, '--dry-run',
    '--outdir', temporary], { stdio: 'pipe' });
  runtime = new Miniflare(runtimeOptions());
});

afterAll(async () => {
  await runtime?.dispose();
  rmSync(temporary, { recursive: true, force: true });
});

// This is the deployment step the correction requires: records issued by the
// previous version carry a deadline stamp and a KV expiration, and the provider
// still honours both, so an in-flight approval must lose them without losing its
// identity, scope or metadata.
it('retires the deadline stamped into records written before this deployment', async () => {
  const DAY = 86_400;
  const now = Math.floor(Date.now() / 1000);
  const kv = await runtime.getKVNamespace('OAUTH_KV');
  const grantKey = 'grant:lucy-chat:legacy-grant';
  const clientKey = 'client:legacy-client';
  const grant = {
    clientId: 'legacy-client', scope: ['switchboard'], refreshTokenId: 'legacy-refresh',
    createdAt: now, userId: 'lucy-chat', expiresAt: now + 30 * DAY,
  };
  const client = {
    clientId: 'legacy-client', redirectUris: [redirect], tokenEndpointAuthMethod: 'none',
    createdAt: now, registrationDate: now, registrationExpiresAt: now + 90 * DAY,
  };
  await kv.put(grantKey, JSON.stringify(grant), { expiration: now + 30 * DAY });
  await kv.put(clientKey, JSON.stringify(client), { expiration: now + 90 * DAY });
  expect((await kv.list({ prefix: grantKey })).keys[0]?.expiration).toBe(now + 30 * DAY);
  const unstampedClient = { ...client, clientId: 'unstamped', registrationExpiresAt: undefined };
  await kv.put('client:unstamped', JSON.stringify(unstampedClient));

  const discovery = await runtime.dispatchFetch(origin + '/.well-known/oauth-authorization-server');
  expect(discovery.status).toBe(200);

  const namespace = await runtime.getDurableObjectNamespace('CHATGPT_OAUTH_STATE');
  const actor = namespace.get(namespace.idFromName('chatgpt-oauth'));
  const stored = async () => (await actor.fetch('https://fixture.invalid/fixture-records')).json();
  const { expiresAt, ...durableGrant } = grant;
  const { registrationExpiresAt, ...durableClient } = client;
  expect(await stored()).toEqual([
    { name: clientKey, value: JSON.stringify(durableClient), expiration: null },
    { name: 'client:unstamped', value: JSON.stringify(unstampedClient), expiration: null },
    { name: grantKey, value: JSON.stringify(durableGrant), expiration: null },
  ]);
  expect(await kv.get(grantKey, 'text')).toBe(JSON.stringify(grant));
  expect(await kv.get(clientKey, 'text')).toBe(JSON.stringify(client));

  expect((await runtime.dispatchFetch(origin + '/.well-known/oauth-authorization-server')).status).toBe(200);
  expect(await stored()).toHaveLength(3);
});

// SWB-007 / Latchkey review observation: a failed retirement must stay
// diagnosable without publishing credential-bearing record text into logs.
it('classifies a failed retirement without leaking error text', () => {
  const secretish = new Error('KV put failed for token:user-42:grant-7:deadbeef');
  secretish.name = 'KVError';
  (secretish as unknown as { code: number }).code = 10001;
  const line = retirementFailureLog(secretish);
  const parsed = JSON.parse(line) as Record<string, unknown>;
  expect(parsed.event).toBe('switchboard.oauth.expiry_retirement_failed');
  expect(parsed.error_class).toBe('KVError');
  expect(parsed.error_code).toBe(10001);
  expect(line).not.toContain('deadbeef');
  expect(line).not.toContain('token:user-42');
  // Non-Error throwables are classified by type and never stringified.
  const thrownString = retirementFailureLog('raw secret string');
  expect((JSON.parse(thrownString) as Record<string, unknown>).error_class).toBe('string');
  expect(thrownString).not.toContain('raw secret');
  expect(retirementFailureLog(undefined)).toContain('switchboard.oauth.expiry_retirement_failed');
});
