import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, expect, it } from 'vitest';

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
  scriptPath: join(temporary, 'worker.js'),
  compatibilityDate: '2024-11-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Databases: ['DB'],
  kvNamespaces: ['OAUTH_KV'],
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
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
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

  const discovery = await runtime.dispatchFetch(origin + '/.well-known/oauth-authorization-server');
  expect(discovery.status).toBe(200);

  const after = (await kv.get(grantKey, 'json')) as Record<string, unknown>;
  expect(after).toEqual({
    clientId: 'legacy-client', scope: ['switchboard'], refreshTokenId: 'legacy-refresh',
    createdAt: now, userId: 'lucy-chat',
  });
  expect((await kv.list({ prefix: grantKey })).keys[0]?.expiration).toBeUndefined();
  const clientAfter = (await kv.get(clientKey, 'json')) as Record<string, unknown>;
  expect(clientAfter).toEqual({
    clientId: 'legacy-client', redirectUris: [redirect], tokenEndpointAuthMethod: 'none',
    createdAt: now, registrationDate: now,
  });
  expect((await kv.list({ prefix: clientKey })).keys[0]?.expiration).toBeUndefined();

  // Idempotent: a second authorization request writes nothing and changes nothing.
  expect((await runtime.dispatchFetch(origin + '/.well-known/oauth-authorization-server')).status).toBe(200);
  expect(await kv.get(grantKey, 'text')).toBe(JSON.stringify(after));
});
