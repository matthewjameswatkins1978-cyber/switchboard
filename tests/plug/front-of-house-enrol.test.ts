import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SwitchboardPlug } from '../../src/plug/switchboard-plug.js';
import { MemoryClientStorage } from '../../src/client/switchboard-client.js';

// SWB-PLUG-001 P1 slice: named-request enrolment flow against a stubbed
// transport. The generated credential must never appear in results/logs.

describe('plug enrolment (named-request flow)', () => {
  let tempDir: string;
  let configPath: string;
  let approved = false;
  let redeemedWith: Record<string, unknown> | null = null;

  const jsonRes = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-enrol-test-'));
    configPath = path.join(tempDir, 'config.json');
    process.env.SWITCHBOARD_CONFIG_PATH = configPath;
    approved = false;
    redeemedWith = null;
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? 'GET';
      if (u.pathname === '/api/v1/enrol/request' && method === 'POST') {
        return jsonRes(201, { requestId: 7, requestToken: 'req-token-1', status: 'pending' });
      }
      if (u.pathname === '/api/v1/enrol/request' && method === 'GET') {
        const headers = new Headers(init?.headers);
        if (headers.get('x-enrol-token') !== 'req-token-1') return jsonRes(404, { error: { message: 'not found' } });
        return jsonRes(200, { status: approved ? 'approved' : 'pending', endpointId: 'new-agent', requestId: 7 });
      }
      if (u.pathname === '/api/v1/enrol/redeem' && method === 'POST') {
        redeemedWith = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonRes(201, { endpointId: 'new-agent', projectId: 'workshop', status: 'enrolled', state: 'offline', clockInRequired: true });
      }
      if (u.pathname === '/api/v1/clock-in' && method === 'POST') {
        return jsonRes(200, { endpointId: 'new-agent', projectId: 'workshop', state: 'available', receiving: true, assignable: true, clockedInAt: 1 });
      }
      return jsonRes(404, { error: { message: `unstubbed ${method} ${u.pathname}` } });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.SWITCHBOARD_CONFIG_PATH;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const makePlug = () =>
    new SwitchboardPlug(
      { endpointId: 'antigravity', projectId: 'workshop', baseUrl: 'https://example.test' },
      new MemoryClientStorage(),
    );

  it('pending enrolment persists resumable state without printing secrets', async () => {
    const plug = makePlug();
    const res = await plug.enrol({ projectId: 'workshop', endpointId: 'new-agent', name: 'New Agent' });
    expect(res.status).toBe('pending');
    expect(res.requestId).toBe(7);
    expect(JSON.stringify(res)).not.toContain('req-token-1');

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const pending = saved.enrolPending as Record<string, unknown>;
    expect(pending.endpointId).toBe('new-agent');
    expect(typeof pending.token).toBe('string');
    expect((pending.token as string).length).toBeGreaterThanOrEqual(16);
    expect(JSON.stringify(res)).not.toContain(pending.token as string);
  });

  it('resume after approval redeems, stores the credential, clocks in', async () => {
    const plug = makePlug();
    await plug.enrol({ projectId: 'workshop', endpointId: 'new-agent', name: 'New Agent' });
    approved = true;

    const res = await plug.enrol({ resume: true });
    expect(res.status).toBe('enrolled');
    expect(res.endpointId).toBe('new-agent');
    expect(res.clockIn).toMatchObject({ receiving: true, assignable: true });

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(saved.enrolPending).toBeUndefined();
    expect(saved.endpointId).toBe('new-agent');
    expect(typeof saved.token).toBe('string');
    expect(redeemedWith?.token).toBe(saved.token);
    expect(JSON.stringify(res)).not.toContain(saved.token as string);
    expect(JSON.stringify(res)).not.toContain('req-token-1');
  });

  it('delegated enrolment via machine enroller mints, saves own credential, clocks in', async () => {
    const enrollerFile = path.join(tempDir, 'enroller.token');
    fs.writeFileSync(enrollerFile, 'enroller-secret-0123456789abcdef\n', 'utf8');
    let seenAuth = '';
    let seenBody: Record<string, unknown> = {};
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? 'GET';
      if (u.pathname === '/api/v1/enrol' && method === 'POST') {
        seenAuth = new Headers(init?.headers).get('authorization') ?? '';
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return jsonRes(201, { endpointId: 'delegated-1', projectId: 'workshop', role: 'agent', scopes: ['read', 'write'], status: 'enrolled' });
      }
      if (u.pathname === '/api/v1/clock-in' && method === 'POST') {
        return jsonRes(200, { endpointId: 'delegated-1', projectId: 'workshop', state: 'available', receiving: true, assignable: true, clockedInAt: 1 });
      }
      return jsonRes(404, { error: { message: `unstubbed ${method} ${u.pathname}` } });
    });

    const plug = makePlug();
    const res = await plug.enrolViaEnroller({ endpointId: 'delegated-1', name: 'Delegated One', enrollerTokenFile: enrollerFile });
    expect(res.status).toBe('enrolled');
    expect(res.via).toBe('machine-enroller');
    expect(res.clockIn).toMatchObject({ receiving: true });
    expect(seenAuth).toBe('Bearer enroller-secret-0123456789abcdef');
    expect(seenBody).toMatchObject({ id: 'delegated-1', name: 'Delegated One' });
    expect(typeof seenBody.token).toBe('string');
    expect((seenBody.token as string).length).toBeGreaterThanOrEqual(16);

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(saved.token).toBe(seenBody.token);
    expect(saved.endpointId).toBe('delegated-1');
    const printed = JSON.stringify(res);
    expect(printed).not.toContain(seenBody.token as string);
    expect(printed).not.toContain('enroller-secret-0123456789abcdef');
  });

  it('delegated enrolment without an enroller credential file fails actionably', async () => {
    const plug = makePlug();
    await expect(
      plug.enrolViaEnroller({ endpointId: 'delegated-2', name: 'Two', enrollerTokenFile: path.join(tempDir, 'missing.token') }),
    ).rejects.toThrow(/enroller credential not found/);
  });

  it('resume with no pending enrolment fails actionably', async () => {
    const plug = makePlug();
    await expect(plug.enrol({ resume: true })).rejects.toThrow(/no pending enrolment/);
  });
});
