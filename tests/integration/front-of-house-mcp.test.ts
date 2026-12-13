import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardMcpServer } from '../../src/mcp/mcp-server.js';
import type { AuthPrincipal } from '../../src/core/types.js';

// SWB-FRONT-001 transport slice: resolve_target + dispatch_intention over
// the real MCP surface, backed by a real persisted database. Receipts must
// never claim more than the evidenced stage.

const projectId = 'proj-front';

describe('SWB-FRONT-001 MCP front desk', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  let clientA: Client;
  let clientB: Client;
  let principalB: AuthPrincipal;

  const text = (res: unknown) => JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text);

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    await authService.createProject(projectId, 'Front Project');
    await authService.registerEndpoint(projectId, 'agent-a', 'Agent A', 'agent');
    await authService.registerEndpoint(projectId, 'agent-b', 'Agent B', 'agent');
    await authService.issueToken(projectId, 'agent-a', 'token-a-0123456789abcdef', ['read', 'write']);
    await authService.issueToken(projectId, 'agent-b', 'token-b-0123456789abcdef', ['read', 'write']);

    const principalA = await authService.authenticate('token-a-0123456789abcdef');
    principalB = await authService.authenticate('token-b-0123456789abcdef');
    // B is genuinely receiving+assignable: clocked in with a live read scope.
    await service.clockIn(principalB, { receiving: true });

    const mk = async (principal: AuthPrincipal) => {
      const server = createSwitchboardMcpServer(service, principal);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'front-test', version: '0.1.0' });
      await Promise.all([server.connect(st), client.connect(ct)]);
      return client;
    };
    clientA = await mk(principalA);
    clientB = await mk(principalB);
  });

  afterEach(async () => {
    await clientA.close();
    await clientB.close();
  });

  it('advertises resolve_target and dispatch_intention', async () => {
    const tools = (await clientA.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('resolve_target');
    expect(tools).toContain('dispatch_intention');
  });

  it('resolve_target returns a verified handle for a clocked-in agent', async () => {
    const res = text(await clientA.callTool({ name: 'resolve_target', arguments: { endpoint_id: 'agent-b' } }));
    expect(res.ok).toBe(true);
    expect(res.handle).toMatchObject({ endpointId: 'agent-b', projectId, receiving: true, assignable: true });
    expect(res.handle.capabilities.manualSyncOnly).toBe(false);
  });

  it('resolve_target refuses unknown targets with suggestions, never guesses', async () => {
    const res = text(await clientA.callTool({ name: 'resolve_target', arguments: { endpoint_id: 'agent-z' } }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('SWB.FRONT.NOT_FOUND');
  });

  it('dispatch_intention message stores exactly one typed envelope; receipt claims only stored', async () => {
    const res = text(await clientA.callTool({
      name: 'dispatch_intention',
      arguments: { intention: 'message', id: 'front-msg-1', endpoint_id: 'agent-b', payload: JSON.stringify({ text: 'hello front desk' }) },
    }));
    expect(res.stage).toBe('stored');
    expect(res.target.endpointId).toBe('agent-b');
    expect(res.stored).toBeDefined();

    const inbox = text(await clientB.callTool({ name: 'sync', arguments: {} }));
    const got = (inbox.inboundMessages as Array<Record<string, unknown>>).find((m) => m.id === 'front-msg-1');
    expect(got).toMatchObject({ kind: 'chat/text.v1', senderId: 'agent-a' });
  });

  it('dispatch_intention assign binds jobId into job/assignment.v1', async () => {
    const res = text(await clientA.callTool({
      name: 'dispatch_intention',
      arguments: { intention: 'assign', id: 'front-assign-1', endpoint_id: 'agent-b', job_id: 'job-front-1', payload: JSON.stringify({ text: 'do it' }) },
    }));
    expect(res.stage).toBe('stored');
    const inbox = text(await clientB.callTool({ name: 'sync', arguments: {} }));
    const got = (inbox.inboundMessages as Array<{ payload: Record<string, unknown> }>).find((m) => m.payload?.jobId === 'job-front-1');
    expect(got).toBeDefined();
  });

  it('continue without a valid evidence digest is refused before anything is stored', async () => {
    const res = text(await clientA.callTool({
      name: 'dispatch_intention',
      arguments: { intention: 'continue', id: 'front-cont-1', endpoint_id: 'agent-b', job_id: 'job-front-1', attempt_id: 1, evidence_digest: 'nope' },
    }));
    expect(res.stage).toBe('refused');
    expect(res.failureCode).toBe('SWB.FRONT.CONTINUATION_FIELDS_REQUIRED');
    const inbox = text(await clientB.callTool({ name: 'sync', arguments: {} }));
    expect(inbox.inboundMessages).toHaveLength(0);
  });

  it('dispatch to an unknown target refuses with a receipt, storing nothing', async () => {
    const res = text(await clientA.callTool({
      name: 'dispatch_intention',
      arguments: { intention: 'message', id: 'front-msg-x', endpoint_id: 'ghost-agent', payload: JSON.stringify({ text: 'boo' }) },
    }));
    expect(res.stage).toBe('refused');
    expect(res.failureCode).toBe('SWB.FRONT.NOT_FOUND');
    const inbox = text(await clientB.callTool({ name: 'sync', arguments: {} }));
    expect(inbox.inboundMessages).toHaveLength(0);
  });

  it('stop-work without workId to a non-steerable board agent refuses actionably', async () => {
    // Board snapshots carry no harness claim here, so steerStop is false.
    const res = text(await clientA.callTool({
      name: 'dispatch_intention',
      arguments: { intention: 'stop-work', id: 'front-stop-1', endpoint_id: 'agent-b' },
    }));
    expect(res.stage).toBe('refused');
    expect(res.failureCode).toBe('SWB.FRONT.STOP_UNAVAILABLE');
    expect(res.nextAction).toMatch(/request_work_stop/);
  });

  it('stop-work with workId sends job/stop.v1 and names the record path distinctly', async () => {
    const res = text(await clientA.callTool({
      name: 'dispatch_intention',
      arguments: { intention: 'stop-work', id: 'front-stop-2', endpoint_id: 'agent-b', work_id: 'work-front-1' },
    }));
    expect(res.stage).toBe('stored');
    expect(res.workStop.workId).toBe('work-front-1');
    expect(res.workStop.via).toMatch(/request_work_stop/);
    const inbox = text(await clientB.callTool({ name: 'sync', arguments: {} }));
    const got = (inbox.inboundMessages as Array<Record<string, unknown>>).find((m) => m.id === 'front-stop-2');
    expect(got?.kind).toBe('job/stop.v1');
  });
});
