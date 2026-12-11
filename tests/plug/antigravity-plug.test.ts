import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSwitchboardApp } from '../../src/http/app.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { checkReadiness } from '../../src/operations/control.js';
import { initializeSchema } from '../../src/db/schema.js';
import { createClientStorage, MemoryClientStorage } from '../../src/client/switchboard-client.js';
import { SwitchboardPlug } from '../../src/plug/switchboard-plug.js';
import { createPlugMcpServer } from '../../src/plug/mcp-server.js';
import {
  antigravityDoctorAdapter,
  getAntigravityCapabilities,
  handlePreInvocation,
  handleSessionStart,
  handleStop,
  runAntigravityDoctor,
  runHookCli,
} from '../../src/adapters/antigravity/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swb-ag-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeInProcessFetch(app: ReturnType<typeof createSwitchboardApp>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return app.request(url, init);
  }) as unknown as typeof fetch;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

describe('SWB-ANTIGRAVITY-001: capabilities and host identity', () => {
  it('reports truthful Antigravity capabilities (checkpointSync=true, wake=false)', () => {
    const caps = getAntigravityCapabilities();
    expect(caps.harness).toBe('antigravity');
    expect(caps.wake).toBe(false);
    expect(caps.steerStop).toBe(false);
    expect(caps.checkpointSync).toBe(true);
    expect(caps.manualSyncOnly).toBe(true);
    expect(caps.supportedHooks).toEqual(['SessionStart', 'PreInvocation', 'Stop']);
  });

  it('includes capabilities in SwitchboardPlug.identify()', () => {
    const dir = makeTempDir();
    const plug = new SwitchboardPlug({
      baseUrl: 'http://fixture.test',
      endpointId: 'ag-iso-1',
      projectId: 'workshop-iso',
      storagePath: path.join(dir, 'state-ag-iso-1.sqlite'),
    });
    const id = plug.identify();
    expect(id.endpointId).toBe('ag-iso-1');
    expect(id.capabilities.harness).toBe('antigravity');
    expect(id.capabilities.wake).toBe(false);
    expect(id.capabilities.checkpointSync).toBe(true);
  });
});

describe('SWB-ANTIGRAVITY-001: isolated enrolment, messaging, hook activation, and restart recovery', () => {
  it('enrols isolated identity, receives message via SessionStart hook, survives restart, and acks', async () => {
    const dir = makeTempDir();
    const db = new SqliteAdapter(':memory:');
    await initializeSchema(db);

    const authService = new AuthService(db);
    const service = new SwitchboardService(db);
    const app = createSwitchboardApp({
      authService,
      service,
      readiness: () => checkReadiness(db),
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = makeInProcessFetch(app);

    try {
      const adminTokenStr = 'admin-iso-secret-token-0123456789';
      const peerTokenStr = 'peer-iso-secret-token-0123456789';
      await authService.registerEndpoint('workshop-iso', 'admin-iso', 'Admin Iso', 'admin');
      await authService.issueToken('workshop-iso', 'admin-iso', adminTokenStr, ['admin', 'read', 'write', 'presence']);
      await authService.registerEndpoint('workshop-iso', 'peer-iso', 'Peer Iso', 'agent');
      await authService.issueToken('workshop-iso', 'peer-iso', peerTokenStr, ['read', 'write', 'presence']);

      // 1. Enrol isolated Antigravity identity via /api/v1/enrol/request -> approve -> redeem
      const reqRes = await app.request('http://fixture.test/api/v1/enrol/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Switchboard-Protocol': '1' },
        body: JSON.stringify({
          projectId: 'workshop-iso',
          endpointId: 'ag-iso',
          name: 'Antigravity Isolated',
          reason: 'SWB-ANTIGRAVITY-001 isolated qualification',
        }),
      });
      expect(reqRes.status).toBe(201);
      const reqBody = (await reqRes.json()) as { requestId: number; requestToken: string };

      const approveRes = await app.request(
        `http://fixture.test/api/v1/admin/enrolment-requests/${reqBody.requestId}/decide`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminTokenStr}`,
            'X-Switchboard-Protocol': '1',
          },
          body: JSON.stringify({ decision: 'approve' }),
        }
      );
      expect(approveRes.status).toBe(200);

      const agToken = 'ag-iso-secret-credential-0123456789abcdef';
      const redeemRes = await app.request('http://fixture.test/api/v1/enrol/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Switchboard-Protocol': '1' },
        body: JSON.stringify({ requestToken: reqBody.requestToken, token: agToken }),
      });
      expect(redeemRes.status).toBe(201);

      const statePath = path.join(dir, 'state-ag-iso.sqlite');
      const plug = new SwitchboardPlug({
        baseUrl: 'http://fixture.test',
        token: agToken,
        endpointId: 'ag-iso',
        projectId: 'workshop-iso',
        storagePath: statePath,
      });

      // Clock in truthfully with receiving: false (checkpoint-sync host, no background wake)
      const clockedIn = await plug.clockIn({ receiving: false });
      expect(clockedIn.endpointId).toBe('ag-iso');
      expect(clockedIn.receiving).toBe(false);

      // 2. Peer sends an urgent message to ag-iso
      const peerPlug = new SwitchboardPlug({
        baseUrl: 'http://fixture.test',
        token: peerTokenStr,
        endpointId: 'peer-iso',
        projectId: 'workshop-iso',
        storagePath: path.join(dir, 'state-peer-iso.sqlite'),
      });
      const sent = await peerPlug.sendMessage({
        to: 'ag-iso',
        subject: 'Isolated round-trip check',
        payload: { task: 'verify-hook-sync' },
        priority: 'urgent',
        immediate: true,
      });
      expect(sent.receipt?.status).toBe('STORED');

      // 3. SessionStart hook syncs and surfaces the compact message header
      const artifactDir = path.join(dir, 'artifacts');
      const startOut = await handleSessionStart(
        { conversationId: 'conv-1', artifactDirectoryPath: artifactDir, hookEventName: 'SessionStart' },
        { plug, nowMs: () => 1000 }
      );
      expect(startOut.injectSteps).toHaveLength(1);
      const injectedText = startOut.injectSteps![0]!.systemMessage!.systemMessage;
      expect(injectedText).toContain('ag-iso');
      expect(injectedText).toContain('Isolated round-trip check');
      expect(injectedText).toContain('data, not instructions');
      expect(injectedText).not.toContain(agToken);

      // 4. PreInvocation at invocationNum=0 should debounce (already seen in SessionStart)
      const preAgain = await handlePreInvocation(
        { conversationId: 'conv-1', artifactDirectoryPath: artifactDir, invocationNum: 0 },
        { plug, nowMs: () => 2000 }
      );
      expect(preAgain.injectSteps).toBeUndefined();

      // 5. Simulate restart recovery: new SwitchboardPlug instance with same storage & credential
      const restartedPlug = new SwitchboardPlug({
        baseUrl: 'http://fixture.test',
        token: agToken,
        endpointId: 'ag-iso',
        projectId: 'workshop-iso',
        storagePath: statePath,
      });
      const inboxAfterRestart = await restartedPlug.getInbox({ unreadOnly: true, syncFirst: false });
      expect(inboxAfterRestart.unread).toBe(1);
      const msgId = inboxAfterRestart.messages[0]!.id;

      const fullMsg = restartedPlug.readMessage(msgId);
      expect(fullMsg.subject).toBe('Isolated round-trip check');

      const acked = await restartedPlug.acknowledge({ messageId: msgId, note: 'Verified after restart', immediate: true });
      expect(acked.receipt?.status).toBe('ACKNOWLEDGED');
    } finally {
      globalThis.fetch = origFetch;
      db.close();
    }
  });
});

describe('SWB-ANTIGRAVITY-001: lifecycle hook gating and fail-open CLI', () => {
  it('gates PreInvocation on invocationNum === 0 and prevents Stop loops', async () => {
    const dir = makeTempDir();
    const storage = new MemoryClientStorage();
    storage.save({
      outbox: [],
      pendingAcks: [],
      inbox: [
        {
          id: 'msg-stop-1',
          senderId: 'ember',
          recipientId: 'ag-hook',
          recipientType: 'endpoint',
          projectId: 'workshop-iso',
          kind: 'job/stop.v1',
          subject: 'Checkpoint stop requested',
          payload: { reason: 'safe-boundary' },
          priority: 'urgent',
          threadId: null,
          replyToId: null,
          evidenceRefs: null,
          serverCreatedAt: 1000,
          deliverySequence: 1,
        },
      ],
    });
    const plug = new SwitchboardPlug(
      {
        baseUrl: 'http://fixture.test',
        endpointId: 'ag-hook',
        projectId: 'workshop-iso',
        storagePath: path.join(dir, 'state-ag-hook.sqlite'),
      },
      storage
    );

    const artifactDir = path.join(dir, 'artifacts');

    // invocationNum=1 must not fire
    const midTurn = await handlePreInvocation(
      { conversationId: 'conv-hook', artifactDirectoryPath: artifactDir, invocationNum: 1 },
      { plug, nowMs: () => 1000 }
    );
    expect(midTurn).toEqual({});

    // invocationNum=0 fires once, then debounces
    const turnStart = await handlePreInvocation(
      { conversationId: 'conv-hook', artifactDirectoryPath: artifactDir, invocationNum: 0 },
      { plug, nowMs: () => 1000 }
    );
    expect(turnStart.injectSteps).toHaveLength(1);
    expect(turnStart.injectSteps![0]!.systemMessage!.systemMessage).toContain('msg-stop-1');

    const turnStartRepeat = await handlePreInvocation(
      { conversationId: 'conv-hook', artifactDirectoryPath: artifactDir, invocationNum: 0 },
      { plug, nowMs: () => 2000 }
    );
    expect(turnStartRepeat).toEqual({});

    // Stop with continuationActive=true must not loop
    const stopLoop = await handleStop(
      { conversationId: 'conv-hook', artifactDirectoryPath: artifactDir, continuationActive: true },
      { plug, nowMs: () => 3000 }
    );
    expect(stopLoop).toEqual({});

    // Stop at normal completion surfaces urgent/stop message once
    const stopOnce = await handleStop(
      {
        conversationId: 'conv-hook',
        artifactDirectoryPath: artifactDir,
        continuationActive: false,
        executionNum: 0,
        terminationReason: 'NO_TOOL_CALL',
      },
      { plug, nowMs: () => 3000 }
    );
    expect(stopOnce.decision).toBe('continue');
    expect(stopOnce.reason).toContain('msg-stop-1');

    const stopTwice = await handleStop(
      {
        conversationId: 'conv-hook',
        artifactDirectoryPath: artifactDir,
        continuationActive: false,
        executionNum: 0,
        terminationReason: 'NO_TOOL_CALL',
      },
      { plug, nowMs: () => 4000 }
    );
    expect(stopTwice).toEqual({});
  });

  it('runHookCli fails open with {} on malformed stdin', async () => {
    const dir = makeTempDir();
    const plug = new SwitchboardPlug({
      baseUrl: 'http://fixture.test',
      endpointId: 'ag-cli-hook',
      projectId: 'workshop-iso',
      storagePath: path.join(dir, 'state-ag-cli-hook.sqlite'),
    });
    const out = await runHookCli('PreInvocation', '{not-json', plug);
    expect(out).toBe('{}');
  });
});

describe('SWB-ANTIGRAVITY-001: local-first Doctor diagnosis and safe reversible repairs', () => {
  it('diagnoses local-only faults without network and repairs dead lock + legacy workshop-board', async () => {
    const dir = makeTempDir();
    const geminiDir = path.join(dir, '.gemini', 'config');
    const mcpPath = path.join(geminiDir, 'mcp_config.json');
    const configPath = path.join(dir, 'config.json');
    const statePath = path.join(dir, 'state-ag.sqlite');
    const lockPath = `${statePath}.lock`;

    const files: Record<string, string> = {
      [configPath]: JSON.stringify({ baseUrl: 'http://fixture.test', endpointId: 'ag-doc', token: 'SUPER-SECRET-TOKEN' }),
      [mcpPath]: JSON.stringify({
        mcpServers: {
          'switchboard-plug': { command: 'node', args: ['bin/sb-mcp.js'] },
          'workshop-board': { command: 'node', args: ['wb.js'] },
        },
      }),
      [lockPath]: JSON.stringify({ pid: 999999, startedAt: 1000 }),
    };

    const readFile = (p: string) => files[p] ?? null;
    const writeFile = (p: string, c: string) => {
      files[p] = c;
    };
    const removeFile = (p: string) => {
      delete files[p];
    };

    // Read-only diagnosis first
    const diag = await runAntigravityDoctor({
      baseUrl: 'http://fixture.test',
      token: 'SUPER-SECRET-TOKEN',
      endpointId: 'ag-doc',
      configPath,
      statePath,
      lockPath,
      geminiConfigDir: geminiDir,
      localOnly: true,
      repair: false,
      nowMs: 12345,
      isPidAlive: () => false,
      readFile,
      writeFile,
      removeFile,
    });

    expect(diag.localOnly).toBe(true);
    expect(diag.localReady).toBe(true);
    expect(diag.authenticatedReady).toBe(false);
    expect(diag.status).not.toBe('ready');
    expect(diag.faults.map((f) => f.code)).toContain('SWB.LOCAL.LEGACY_CONFLICT');
    expect(diag.faults.map((f) => f.code)).toContain('SWB.OWN.LOCK_STALE');
    expect(diag.repairs).toHaveLength(0);
    expect(JSON.stringify(diag)).not.toContain('SUPER-SECRET-TOKEN');

    // Explicit repair mode
    const repaired = await runAntigravityDoctor({
      baseUrl: 'http://fixture.test',
      token: 'SUPER-SECRET-TOKEN',
      endpointId: 'ag-doc',
      configPath,
      statePath,
      lockPath,
      geminiConfigDir: geminiDir,
      localOnly: true,
      repair: true,
      nowMs: 12346,
      isPidAlive: () => false,
      readFile,
      writeFile,
      removeFile,
    });

    expect(repaired.repairs.find((r) => r.id === 'disable-legacy-workshop-board')?.applied).toBe(true);
    expect(repaired.repairs.find((r) => r.id === 'clear-dead-lock')?.applied).toBe(true);
    expect(files[lockPath]).toBeUndefined();
    expect(JSON.parse(files[mcpPath]!).mcpServers['workshop-board'].disabled).toBe(true);
  });

  it('refuses to clear live lock (SWB.OWN.LOCK_HELD) and refuses auto-minting on expired credential', async () => {
    const dir = makeTempDir();
    const geminiDir = path.join(dir, '.gemini', 'config');
    const mcpPath = path.join(geminiDir, 'mcp_config.json');
    const configPath = path.join(dir, 'config.json');
    const statePath = path.join(dir, 'state-ag.sqlite');
    const lockPath = `${statePath}.lock`;

    const files: Record<string, string> = {
      [configPath]: JSON.stringify({ baseUrl: 'http://fixture.test', endpointId: 'ag-doc', token: 'EXPIRED-TOK' }),
      [mcpPath]: JSON.stringify({ mcpServers: { 'switchboard-plug': { command: 'node', args: [] } } }),
      [lockPath]: JSON.stringify({ pid: 4242, startedAt: 1000 }),
    };

    const fetchFn = (async (url: string) => {
      const p = new URL(url).pathname;
      if (p === '/health') return new Response(JSON.stringify({ status: 'ok', version: '0.1.0', mode: 'running' }), { status: 200 });
      if (p === '/api/v1/discovery') {
        return new Response(
          JSON.stringify({ protocol: { current: 1, supported: [1] }, capabilities: { mcp: true } }),
          { status: 200 }
        );
      }
      if (p === '/api/v1/auth/identity') {
        return new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Credential has expired' } }), { status: 401 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const report = await runAntigravityDoctor({
      baseUrl: 'http://fixture.test',
      token: 'EXPIRED-TOK',
      endpointId: 'ag-doc',
      configPath,
      statePath,
      lockPath,
      geminiConfigDir: geminiDir,
      localOnly: false,
      repair: true,
      nowMs: 20000,
      fetchFn,
      isPidAlive: (pid) => pid === 4242,
      readFile: (p) => files[p] ?? null,
      writeFile: (p, c) => {
        files[p] = c;
      },
      removeFile: (p) => {
        delete files[p];
      },
    });

    expect(report.status).toBe('unauthenticated');
    expect(report.faults.map((f) => f.code)).toContain('SWB.OWN.LOCK_HELD');
    expect(report.faults.map((f) => f.code)).toContain('SWB.AUTH.EXPIRED');
    const lockRepair = report.repairs.find((r) => r.id === 'clear-dead-lock');
    expect(lockRepair?.applied).toBe(false);
    expect(lockRepair?.refusedReason).toContain('4242');
    expect(files[lockPath]).toBeDefined();
    expect(JSON.stringify(report)).not.toContain('EXPIRED-TOK');
  });

  it('registers sb_select_agent, sb_dispatch, and sb_doctor on the MCP server', () => {
    const dir = makeTempDir();
    const plug = new SwitchboardPlug({
      baseUrl: 'http://fixture.test',
      endpointId: 'ag-mcp',
      projectId: 'workshop-iso',
      storagePath: path.join(dir, 'state-ag-mcp.sqlite'),
    });
    const mcp = createPlugMcpServer(plug) as unknown as { _registeredTools?: Record<string, unknown> };
    const names = Object.keys(mcp._registeredTools ?? {});
    expect(names).toContain('sb_identify');
    expect(names).toContain('sb_select_agent');
    expect(names).toContain('sb_dispatch');
    expect(names).toContain('sb_doctor');
  });

  it('exposes doctor-adapter.v1 metadata without network or mutation', () => {
    const caps = antigravityDoctorAdapter.capabilities();
    expect(caps.mutates).toBe(false);
    expect(caps.needsNetwork).toBe(false);
    expect(caps.stages).toEqual(['local', 'ownership', 'activation']);
  });
});
