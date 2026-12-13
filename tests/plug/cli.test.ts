import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runCli } from '../../src/plug/cli.js';

describe('Switchboard Plug CLI Tests', () => {
  let tempDir: string;
  let tempStoragePath: string;
  let logs: string[] = [];
  let originalLog: typeof console.log;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-cli-test-'));
    tempStoragePath = path.join(tempDir, 'state-cli.json');
    logs = [];
    originalLog = console.log;
    console.log = (...args: any[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    originalEnv = { ...process.env };
    process.env.SWITCHBOARD_STORAGE_PATH = tempStoragePath;
    process.env.SWITCHBOARD_ENDPOINT_ID = 'cli-test-endpoint';
  });

  afterEach(() => {
    console.log = originalLog;
    process.env = originalEnv;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('runs identify command and outputs valid json', async () => {
    await runCli(['identify']);
    expect(logs.length).toBeGreaterThan(0);
    const parsed = JSON.parse(logs[0]!);
    expect(parsed.endpointId).toBe('cli-test-endpoint');
    expect(parsed.role).toBe('cli-test-endpoint/plug');
    expect(parsed.stats.inboxCount).toBe(0);
  });

  it('runs send and inbox commands with local state persistence', async () => {
    await runCli([
      'send',
      '--to',
      'target-agent',
      '--subject',
      'CLI test message',
      '--payload',
      '{"status":"ok"}',
    ]);

    expect(logs.length).toBeGreaterThan(0);
    const sendOutput = JSON.parse(logs[0]!);
    expect(sendOutput.message.recipientId).toBe('target-agent');
    expect(sendOutput.message.subject).toBe('CLI test message');

    // State file was created
    expect(fs.existsSync(tempStoragePath)).toBe(true);

    // Query inbox
    logs = [];
    await runCli(['inbox']);
    const inboxOutput = JSON.parse(logs[0]!);
    expect(inboxOutput.total).toBe(0);
  });

  it('runs config show command and redacts token while providing SHA-256 hash', async () => {
    process.env.SWITCHBOARD_TOKEN = 'secret-test-token-123456';
    await runCli(['config', 'show']);
    const configOutput = JSON.parse(logs[0]!);
    expect(configOutput.endpointId).toBe('cli-test-endpoint');
    expect(configOutput.token).toBe('[REDACTED: 256-bit credential present]');
    expect(configOutput.tokenSha256).toBeDefined();
    expect(configOutput.tokenSha256.length).toBe(64);
  });

  it('runs clock-in and clock-out against the stubbed transport', async () => {
    process.env.SWITCHBOARD_TOKEN = 'clock-test-token-0123456789';
    process.env.SWITCHBOARD_URL = 'https://example.test';
    const seen: Array<{ path: string; body: unknown }> = [];
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      seen.push({ path: u.pathname, body });
      const payload = u.pathname === '/api/v1/clock-in'
        ? { endpointId: 'cli-test-endpoint', projectId: 'workshop', state: 'available', receiving: body.receiving !== false, assignable: body.receiving !== false, clockedInAt: 1 }
        : { endpointId: 'cli-test-endpoint', projectId: 'workshop', state: 'offline', unackedDeliveries: 3, clockedOutAt: 2 };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      await runCli(['clock-in']);
      const inOut = JSON.parse(logs[0]!);
      expect(inOut).toMatchObject({ receiving: true, assignable: true });
      expect(seen[0]).toMatchObject({ path: '/api/v1/clock-in', body: {} });

      logs = [];
      await runCli(['clock-out', '--note', 'done for today']);
      const outOut = JSON.parse(logs[0]!);
      expect(outOut).toMatchObject({ state: 'offline', unackedDeliveries: 3 });
      expect(seen[1]?.path).toBe('/api/v1/clock-out');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
