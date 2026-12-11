import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import { SwitchboardPlug } from '../../src/plug/switchboard-plug.js';
import { MemoryClientStorage } from '../../src/client/switchboard-client.js';

// SWB-MASTER-001 P1 second-host proof: a fresh plug identity enrols over
// real loopback HTTP (named request -> admin approval -> redeem -> clock-in)
// and then dispatches a front-of-house assignment that a second, real
// plug identity receives via sync. Loopback + temp SQLite only; no hosted
// state (issue #19 guardrails untouched).

const projectId = 'workshop';
const adminToken = 'admin-live-token-0123456789ab';
const agentBToken = 'agent-b-live-token-0123456789';

describe('SWB-FRONT-001 P1: plug enrol + dispatch against a real local server', () => {
  let db: SqliteAdapter;
  let server: Server;
  let baseUrl: string;
  let tempDir: string;
  let configPath: string;
  const savedConfigPath = process.env.SWITCHBOARD_CONFIG_PATH;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-front-live-'));
    configPath = path.join(tempDir, 'plug-config.json');
    process.env.SWITCHBOARD_CONFIG_PATH = configPath;

    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    const authService = new AuthService(db);
    const service = new SwitchboardService(db);
    await authService.createProject(projectId, 'Workshop');
    await authService.registerEndpoint(projectId, 'admin', 'System Administrator', 'admin');
    await authService.issueToken(projectId, 'admin', adminToken, ['read', 'write', 'admin']);
    await authService.registerEndpoint(projectId, 'agent-b', 'Agent B', 'agent');
    await authService.issueToken(projectId, 'agent-b', agentBToken, ['read', 'write']);

    const app = createSwitchboardApp({ authService, service });
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    if (savedConfigPath === undefined) delete process.env.SWITCHBOARD_CONFIG_PATH;
    else process.env.SWITCHBOARD_CONFIG_PATH = savedConfigPath;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    // Each test enrols a distinct identity; config file is per-test temp.
    try { fs.rmSync(configPath, { force: true }); } catch { /* already gone */ }
  });

  it('enrols a fresh plug identity (request -> approve -> redeem -> clock-in) and dispatches an assignment a second plug receives', async () => {
    const plug = new SwitchboardPlug(
      { endpointId: 'antigravity', projectId, baseUrl },
      new MemoryClientStorage(),
    );

    // 1. Named request: pending, resumable, no secrets in the result.
    const pending = await plug.enrol({ projectId, endpointId: 'plug-new', name: 'Plug New', reason: 'P1 live proof' });
    expect(pending.status).toBe('pending');
    const savedPending = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const pendingState = savedPending.enrolPending as Record<string, unknown>;
    expect(pendingState.endpointId).toBe('plug-new');
    expect(JSON.stringify(pending)).not.toContain(pendingState.requestToken as string);
    expect(JSON.stringify(pending)).not.toContain(pendingState.token as string);

    // 2. Admin approval over real HTTP (admin role + admin scope only).
    const list = await fetch(`${baseUrl}/api/v1/admin/enrolment-requests`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(list.status).toBe(200);
    const { requests } = (await list.json()) as { requests: Array<{ id: number; endpointId: string }> };
    const req = requests.find((r) => r.endpointId === 'plug-new');
    expect(req).toBeDefined();
    const decide = await fetch(`${baseUrl}/api/v1/admin/enrolment-requests/${req!.id}/decide`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(decide.status).toBe(200);

    // 3. Resume: redeem + store credential + clock-in, receiving for real.
    const enrolled = await plug.enrol({ resume: true });
    expect(enrolled.status).toBe('enrolled');
    expect(enrolled.endpointId).toBe('plug-new');
    expect(enrolled.clockIn).toMatchObject({ receiving: true, assignable: true });
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(saved.enrolPending).toBeUndefined();
    expect(saved.endpointId).toBe('plug-new');
    expect(JSON.stringify(enrolled)).not.toContain(saved.token as string);

    // 4. Second plug identity, clocked in, receives a front-desk assignment
    //    dispatched by the freshly enrolled identity.
    const plugB = new SwitchboardPlug(
      { endpointId: 'agent-b', projectId, baseUrl, token: agentBToken },
      new MemoryClientStorage(),
    );
    const clockB = await plugB.clockIn({});
    expect(clockB).toMatchObject({ receiving: true, assignable: true });

    const plugNew = new SwitchboardPlug(
      { endpointId: 'plug-new', projectId, baseUrl, token: saved.token as string },
      new MemoryClientStorage(),
    );
    const receipt = await plugNew.dispatchIntention({
      intention: 'assign',
      endpointId: 'agent-b',
      id: 'live-assign-1',
      jobId: 'job-live-1',
      payload: { text: 'live proof assignment' },
    });
    expect(receipt.stage).toBe('stored');
    expect(receipt.target.endpointId).toBe('agent-b');

    await plugB.client.sync();
    const inbox = plugB.client.getInbox();
    const got = inbox.find((m) => m.id === 'live-assign-1');
    expect(got).toBeDefined();
    expect(got).toMatchObject({ kind: 'job/assignment.v1', senderId: 'plug-new' });
    expect((got!.payload as Record<string, unknown>).jobId).toBe('job-live-1');
  });
});
