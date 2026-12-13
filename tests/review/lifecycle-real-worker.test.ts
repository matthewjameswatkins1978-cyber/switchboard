/**
 * Real-runtime lifecycle verification (Workers/workerd + real D1), as opposed
 * to the D1-shaped double used by tests/review/lifecycle-scope-acceptance.test.ts.
 *
 * Gated behind SWB_REAL_WORKER=1 because it spawns `wrangler dev` and a local D1
 * and therefore must not run in parallel with other wrangler-local tests.
 *
 *   SWB_REAL_WORKER=1 npx vitest run tests/review/lifecycle-real-worker.test.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { migrationFiles } from '../support/migrations.js';
import { sha256 } from '../../src/auth/auth-service.js';
import { unstable_dev, type Unstable_DevWorker } from 'wrangler';

const enabled = process.env.SWB_REAL_WORKER === '1';
const suite = enabled ? describe : describe.skip;

const persistRoot = enabled ? mkdtempSync(join(tmpdir(), 'swb-real-worker-')) : '';
const suffix = Date.now().toString(36);
const project = `proj-real-${suffix}`;
const adminEp = `real-admin-${suffix}`;
const adminRoleOnlyEp = `real-admin-role-only-${suffix}`;
const agentEp = `real-agent-${suffix}`;
const adminToken = `tok-real-admin-${suffix}`;
const adminRoleOnlyToken = `tok-real-admin-role-${suffix}`;
const agentToken = `tok-real-agent-${suffix}`;

function wrangler(args: string[]): string {
  return execFileSync(
    process.execPath,
    ['node_modules/wrangler/bin/wrangler.js', ...args, '--persist-to', persistRoot],
    { encoding: 'utf8', stdio: 'pipe', timeout: 120000, cwd: process.cwd() }
  );
}

function d1Command(sql: string): string {
  return wrangler(['d1', 'execute', 'switchboard-db', '--local', '--command', sql, '--yes']);
}

function endpointStatusDdl(): string {
  const raw = wrangler([
    'd1',
    'execute',
    'switchboard-db',
    '--local',
    '--json',
    '--command',
    "SELECT sql FROM sqlite_master WHERE name = 'endpoint_status'",
    '--yes',
  ]);
  const parsed = JSON.parse(raw.slice(raw.indexOf('['))) as Array<{ results: Array<{ sql: string }> }>;
  return parsed[0]?.results?.[0]?.sql ?? '';
}

async function seed(): Promise<void> {
  const now = Date.now();
  const hashAdmin = await sha256(adminToken);
  const hashAdminRoleOnly = await sha256(adminRoleOnlyToken);
  const hashAgent = await sha256(agentToken);
  d1Command(
    [
      `INSERT OR REPLACE INTO projects (id, name, created_at) VALUES ('${project}', 'Real Runtime', ${now})`,
      `INSERT OR REPLACE INTO endpoints (id, project_id, name, role, created_at) VALUES ('${adminEp}', '${project}', 'Real Admin', 'admin', ${now})`,
      `INSERT OR REPLACE INTO endpoints (id, project_id, name, role, created_at) VALUES ('${adminRoleOnlyEp}', '${project}', 'Real Admin Role Only', 'admin', ${now})`,
      `INSERT OR REPLACE INTO endpoints (id, project_id, name, role, created_at) VALUES ('${agentEp}', '${project}', 'Real Agent', 'agent', ${now})`,
      `INSERT OR REPLACE INTO credentials (token_hash, endpoint_id, project_id, scopes, revoked, created_at) VALUES ('${hashAdmin}', '${adminEp}', '${project}', json_array('admin','read','write'), 0, ${now})`,
      `INSERT OR REPLACE INTO credentials (token_hash, endpoint_id, project_id, scopes, revoked, created_at) VALUES ('${hashAdminRoleOnly}', '${adminRoleOnlyEp}', '${project}', json_array('read','write'), 0, ${now})`,
      `INSERT OR REPLACE INTO credentials (token_hash, endpoint_id, project_id, scopes, revoked, created_at) VALUES ('${hashAgent}', '${agentEp}', '${project}', json_array('read','write'), 0, ${now})`,
    ].join('; ')
  );
}

async function startWorker(): Promise<Unstable_DevWorker> {
  return await unstable_dev('src/server/worker.ts', {
    config: 'wrangler.toml',
    persistTo: persistRoot,
    logLevel: 'none',
    experimental: { disableExperimentalWarning: true },
  });
}

const auth = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

async function text(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '<unreadable>';
  }
}

suite('real Worker (workerd) + real D1 runtime lifecycle verification', () => {
  afterAll(() => {
    if (persistRoot) rmSync(persistRoot, { recursive: true, force: true });
  });

  it(
    'records that the Worker path does not self-migrate endpoint_status, then proves suspend requires 0005',
    async () => {
      // Isolate the missing 0005 migration: all other current migrations are
      // present so auth cannot mask the old endpoint_status CHECK constraint.
      const files = migrationFiles();
      const suspended = files.find(file => /0005_suspended_state\.sql$/.test(file));
      if (!suspended) throw new Error('Suspension migration missing');
      for (const file of files.filter(file => file !== suspended)) {
        wrangler(['d1', 'execute', 'switchboard-db', '--local', '--file=' + file, '--yes']);
      }
      const beforeDdl = endpointStatusDdl();
      expect(beforeDdl).toContain('endpoint_status');
      expect(beforeDdl.includes("'suspended'")).toBe(false);

      await seed();

      let worker = await startWorker();
      try {
        const health = await worker.fetch('/health');
        expect(health.status).toBe(200);

        const ddlAfterBoot = endpointStatusDdl();
        // The Cloudflare Worker entrypoint never calls initializeSchema/ensureSuspendedState;
        // only src/server/node-server.ts does. Recorded here rather than assumed.
        expect(ddlAfterBoot.includes("'suspended'")).toBe(false);

        const suspend = await worker.fetch(`/api/v1/admin/endpoints/${agentEp}/suspend`, {
          method: 'POST',
          headers: auth(adminToken),
          body: JSON.stringify({ reason: 'review probe' }),
        });
        const suspendBody = await text(suspend);
        console.log('[review] unmigrated suspend ->', suspend.status, suspendBody.slice(0, 300));
        // Without 0005 the state write violates the old CHECK constraint, so suspension
        // cannot succeed on a real D1 that has not been migrated.
        expect(suspend.status).toBe(500);
        expect(suspendBody).toMatch(/CHECK constraint failed/i);
      } finally {
        await worker.stop();
      }

      // Apply only the withheld migration; everything else is current.
      // ALPHA-002: 0005 is applied last here (out of historical order) and its
      // rebuild recreates endpoint_status in the pre-receiving shape, so the
      // repair procedure must also re-apply the additive 0010 migration that
      // depends on the rebuilt table. In a real migration run 0005 < 0010 and
      // no repair is needed; this records the out-of-order path explicitly.
      wrangler(['d1', 'execute', 'switchboard-db', '--local', '--file=' + suspended, '--yes']);
      const afterDdl0 = endpointStatusDdl();
      expect(afterDdl0.includes("'suspended'")).toBe(true);
      if (!afterDdl0.includes('receiving')) {
        const receiving = files.find(file => /0010_presence_receiving\.sql$/.test(file));
        if (receiving) wrangler(['d1', 'execute', 'switchboard-db', '--local', '--file=' + receiving, '--yes']);
      }
      const afterDdl = endpointStatusDdl();
      expect(afterDdl.includes("'suspended'")).toBe(true);
      expect(afterDdl.includes('receiving')).toBe(true);

      worker = await startWorker();
      try {
        const suspend = await worker.fetch(`/api/v1/admin/endpoints/${agentEp}/suspend`, {
          method: 'POST',
          headers: auth(adminToken),
          body: JSON.stringify({ reason: 'review probe' }),
        });
        expect(suspend.status).toBe(200);
        expect(await text(suspend)).toContain('suspended');

        // Suspension is enforced on the credential plane in the real runtime.
        const blocked = await worker.fetch('/api/v1/inbox', { headers: auth(agentToken) });
        const blockedBody = await text(blocked);
        expect(blocked.status).toBe(403);
        expect(blockedBody).toContain('SUSPENDED');

        // A role of 'admin' without the 'admin' scope cannot issue credentials.
        const escalate = await worker.fetch('/api/v1/admin/tokens', {
          method: 'POST',
          headers: auth(adminRoleOnlyToken),
          body: JSON.stringify({ endpointId: agentEp, token: `tok-escaped-${suffix}`, scopes: ['read', 'write'] }),
        });
        const escalateBody = await text(escalate);
        expect(escalate.status).toBe(403);
        expect(escalateBody).toContain('FORBIDDEN');

        // Reactivation restores the suspended credential.
        const reactivate = await worker.fetch(`/api/v1/admin/endpoints/${agentEp}/reactivate`, {
          method: 'POST',
          headers: auth(adminToken),
          body: '{}',
        });
        expect(reactivate.status).toBe(200);
        const inbox = await worker.fetch('/api/v1/inbox', { headers: auth(agentToken) });
        expect(inbox.status).toBe(200);
      } finally {
        await worker.stop();
      }
    },
    300000
  );
});