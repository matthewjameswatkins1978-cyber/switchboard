import { describe, it, expect } from 'vitest';
import { SwitchboardPlug } from '../../src/plug/switchboard-plug.js';
import { MemoryClientStorage } from '../../src/client/switchboard-client.js';
import type { OutgoingMessageInput } from '../../src/core/types.js';

// SWB-FRONT-001 plug surface: resolveTarget + dispatchIntention over a
// stubbed board/direct-send transport (no network).

const records = [
  {
    endpointId: 'agent-b',
    projectId: 'workshop',
    state: 'available',
    description: null,
    revision: 1,
    lastHeartbeatAt: Date.now(),
    updatedAt: Date.now(),
    updatedBy: 'agent-b',
    role: 'agent',
    receiving: true,
    assignable: true,
  },
];

function makePlug(sent: OutgoingMessageInput[]) {
  const plug = new SwitchboardPlug(
    { endpointId: 'cli-agent', projectId: 'workshop', token: 'test-token-0123456789', baseUrl: 'https://example.test' },
    new MemoryClientStorage(),
  );
  (plug.client as unknown as Record<string, unknown>).listEndpointsDirect = async () => records;
  (plug.client as unknown as Record<string, unknown>).sendMessageDirect = async (msg: OutgoingMessageInput) => {
    sent.push(msg);
    return { messageId: msg.id, senderId: 'cli-agent', status: 'STORED', acceptedAt: 1, recipientCount: 1 };
  };
  return plug;
}

describe('SWB-FRONT-001 plug surface', () => {
  it('resolveTarget resolves an exact id from the board', async () => {
    const plug = makePlug([]);
    const r = await plug.resolveTarget({ endpointId: 'agent-b' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.handle.endpointId).toBe('agent-b');
    expect(r.handle.capabilities.wake).toBe(true);
  });

  it('dispatchIntention message sends immediately and receipts stored only', async () => {
    const sent: OutgoingMessageInput[] = [];
    const plug = makePlug(sent);
    const res = await plug.dispatchIntention({
      intention: 'message',
      endpointId: 'agent-b',
      id: 'plug-msg-1',
      payload: { text: 'hi' },
    });
    expect(res.stage).toBe('stored');
    expect(res.stored?.messageId).toBe('plug-msg-1');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: 'plug-msg-1', kind: 'chat/text.v1', recipientId: 'agent-b' });
  });

  it('dispatchIntention to an unknown target refuses and sends nothing', async () => {
    const sent: OutgoingMessageInput[] = [];
    const plug = makePlug(sent);
    const res = await plug.dispatchIntention({
      intention: 'message',
      endpointId: 'ghost',
      id: 'plug-msg-2',
      payload: { text: 'boo' },
    });
    expect(res.stage).toBe('refused');
    expect(res.failureCode).toBe('SWB.FRONT.NOT_FOUND');
    expect(sent).toHaveLength(0);
  });

  it('dispatchIntention continue without digest refuses before sending', async () => {
    const sent: OutgoingMessageInput[] = [];
    const plug = makePlug(sent);
    const res = await plug.dispatchIntention({
      intention: 'continue',
      endpointId: 'agent-b',
      id: 'plug-cont-1',
      jobId: 'job-1',
      attemptId: 1,
      evidenceDigest: 'nope',
    });
    expect(res.stage).toBe('refused');
    expect(res.failureCode).toBe('SWB.FRONT.CONTINUATION_FIELDS_REQUIRED');
    expect(sent).toHaveLength(0);
  });
});
