import { describe, expect, it } from 'vitest';
import {
  dispatchReceipt,
  intentionToEnvelope,
  resolveTarget,
  type TargetSnapshot,
} from '../../src/front-of-house.js';

// SWB-FRONT-001 first slice: selector + intention mapping + receipt.
// Fixtures mirror docs/front-of-house-contract.md §5.

const NOW = 1_700_000_000_000;
const snap = (over: Partial<TargetSnapshot> = {}): TargetSnapshot => ({
  endpointId: 'pi-switchboard',
  projectId: 'workshop',
  name: 'Switchboard Pi',
  harness: 'pi',
  state: 'available',
  receiving: true,
  assignable: true,
  lastHeartbeatAt: NOW - 5_000,
  ...over,
});
const board = () => [
  snap(),
  snap({ endpointId: 'pi-blueberry', name: 'Blueberry Pi', harness: 'pi', state: 'busy', assignable: false }),
  snap({ endpointId: 'codex-1', name: 'Codex One', harness: 'codex', state: 'available' }),
  snap({ endpointId: 'pi-fieldmouse', name: 'Fieldmouse', harness: 'pi', projectId: 'workshop', lastHeartbeatAt: NOW - 600_000, isStale: true, receiving: false, assignable: false }),
];

describe('SWB-FRONT-001 selector', () => {
  it('exact endpoint id wins and yields a wake-capable handle', () => {
    const r = resolveTarget({ endpointId: 'pi-switchboard', nowMs: NOW }, board());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.handle.endpointId).toBe('pi-switchboard');
    expect(r.handle.capabilities).toMatchObject({ wake: true, steerStop: true, manualSyncOnly: false });
    expect(r.handle.stale).toBe(false);
  });

  it('unique friendly name resolves', () => {
    const r = resolveTarget({ name: 'Blueberry Pi', nowMs: NOW }, board());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.handle.endpointId).toBe('pi-blueberry');
    expect(r.handle.capabilities.wake).toBe(false); // busy/not assignable
  });

  it('ambiguous friendly name refuses with candidates, never guesses', () => {
    const dup = [...board(), snap({ endpointId: 'pi-switchboard-2', name: 'Switchboard Pi' })];
    const r = resolveTarget({ name: 'Switchboard Pi', nowMs: NOW }, dup);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('SWB.FRONT.AMBIGUOUS_RECIPIENT');
    expect(r.candidates?.map((c) => c.endpointId).sort()).toEqual(['pi-switchboard', 'pi-switchboard-2']);
  });

  it('typo returns non-executing suggestions only', () => {
    const r = resolveTarget({ name: 'Swtichboard Pi', nowMs: NOW }, board());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('SWB.FRONT.NOT_FOUND');
    expect(r.suggestions).toContain('Switchboard Pi');
  });

  it('wrong project refuses instead of rerouting', () => {
    const r = resolveTarget({ endpointId: 'pi-switchboard', projectId: 'lantern', nowMs: NOW }, board());
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('SWB.FRONT.WRONG_PROJECT');
  });

  it('stale handle is marked manual-sync-only, never wake-capable', () => {
    const r = resolveTarget({ endpointId: 'pi-fieldmouse', nowMs: NOW }, board());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.handle.stale).toBe(true);
    expect(r.handle.capabilities).toMatchObject({ wake: false, steerStop: false, manualSyncOnly: true });
  });

  it('harness filter narrows resolution', () => {
    const r = resolveTarget({ endpointId: 'codex-1', harness: 'pi', nowMs: NOW }, board());
    expect(r.ok).toBe(false);
  });
});

describe('SWB-FRONT-001 intention mapping', () => {
  const handle = resolveTarget({ endpointId: 'pi-switchboard', nowMs: NOW }, board());
  if (!handle.ok) throw new Error('fixture handle must resolve');
  const h = handle.handle;

  it('message maps to chat/text.v1 addressed at the handle', () => {
    const r = intentionToEnvelope({ intention: 'message', handle: h, messageId: 'M-1', payload: { text: 'hi' } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.envelope).toMatchObject({ id: 'M-1', kind: 'chat/text.v1', recipientId: 'pi-switchboard', recipientType: 'endpoint' });
  });

  it('assign requires jobId and binds it into the payload', () => {
    const missing = intentionToEnvelope({ intention: 'assign', handle: h, messageId: 'M-2' });
    expect(missing.ok).toBe(false);
    const r = intentionToEnvelope({ intention: 'assign', handle: h, messageId: 'M-2', jobId: 'job-9', payload: { text: 'do it' } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.envelope.kind).toBe('job/assignment.v1');
    expect(r.envelope.payload).toMatchObject({ jobId: 'job-9', text: 'do it' });
  });

  it('continue requires attempt + sha256 evidence digest', () => {
    const bad = intentionToEnvelope({ intention: 'continue', handle: h, messageId: 'M-3', jobId: 'job-9', attemptId: 1, evidenceDigest: 'nope' });
    expect(bad.ok).toBe(false);
    const digest = 'a'.repeat(64);
    const r = intentionToEnvelope({ intention: 'continue', handle: h, messageId: 'M-3', jobId: 'job-9', attemptId: 1, evidenceDigest: digest, replyToId: 'M-0' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.envelope.kind).toBe('job/continuation.v1');
    expect(r.envelope.payload).toMatchObject({ jobId: 'job-9', attemptId: '1', evidenceDigest: digest });
    expect(r.envelope.replyToId).toBe('M-0');
  });

  it('stop-work steers Pi endpoints and keeps the work-record path distinct', () => {
    const steer = intentionToEnvelope({ intention: 'stop-work', handle: h, messageId: 'M-4', jobId: 'job-9' });
    expect(steer.ok).toBe(true);
    if (!steer.ok) return;
    expect(steer.envelope.kind).toBe('job/stop.v1');
    expect(steer.workStop).toBeUndefined();

    const both = intentionToEnvelope({ intention: 'stop-work', handle: h, messageId: 'M-5', workId: 'work-7' });
    expect(both.ok).toBe(true);
    if (!both.ok) return;
    expect(both.workStop).toEqual({ workId: 'work-7' });
    expect(both.envelope.payload).toMatchObject({ workId: 'work-7' });
  });

  it('stop-work to a non-steerable agent without workId refuses actionably', () => {
    const stale = resolveTarget({ endpointId: 'pi-fieldmouse', nowMs: NOW }, board());
    if (!stale.ok) throw new Error('fixture stale handle must resolve');
    const r = intentionToEnvelope({ intention: 'stop-work', handle: stale.handle, messageId: 'M-6' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('SWB.FRONT.STOP_UNAVAILABLE');
    expect(r.nextAction).toMatch(/request_work_stop/);
  });
});

describe('SWB-FRONT-001 receipts', () => {
  it('stored receipt for a manual-sync-only target does not claim wake', () => {
    const stale = resolveTarget({ endpointId: 'pi-fieldmouse', nowMs: NOW }, board());
    if (!stale.ok) throw new Error('fixture stale handle must resolve');
    const receipt = dispatchReceipt({ stage: 'stored', handle: stale.handle, messageId: 'M-7' });
    expect(receipt.stage).toBe('stored');
    expect(receipt.nextAction).toMatch(/manual-sync-only/);
    expect(receipt.failureCode).toBeNull();
  });

  it('continue-terminal refusal surfaces job-terminal with a Doctor ref', () => {
    const r = resolveTarget({ endpointId: 'pi-switchboard', nowMs: NOW }, board());
    if (!r.ok) throw new Error('fixture handle must resolve');
    const receipt = dispatchReceipt({ stage: 'refused', handle: r.handle, messageId: 'M-8', jobId: 'job-9', failureCode: 'job-terminal' });
    expect(receipt.stage).toBe('refused');
    expect(receipt.doctorRef).toBe('SWB.TRUTH.STORED_NOT_RECEIVED');
    expect(receipt.nextAction).toMatch(/job-terminal/);
  });
});
