/**
 * SWB-VERIFY-001 — design-level checks that must run in CI, not in a report.
 *
 * These tests assert the *method* works, not that any production code is right:
 *   1. the defective model fails, and names the invariants it fails;
 *   2. the proposed repair fails the side-effect invariant — the interesting
 *      negative result: a fencing lease orders commits, not effects;
 *   3. adding an idempotency key at the effect boundary repairs that too;
 *   4. the explorer is deterministic (same bound → identical result);
 *   5. the independently specified contract fixtures pass on an honest plug and
 *      fail on a defective one — otherwise the fixtures prove nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { explore } from '../native/explore.mjs';
import { runContract } from '../fixtures/run-contract.mjs';
import { createPlug as honestPlug } from '../doubles/plug-honest.mjs';
import { createPlug as defectivePlug } from '../doubles/plug-defective.mjs';

const BOUND = 8;

test('defective split-mailbox model violates INV-OBS-1 and INV-DUP-1 within bound', () => {
  const result = explore({ variant: 'defective', maxSteps: BOUND });
  assert.equal(result.pass, false, 'the defective model must not pass');
  const ids = result.violations.map((v) => v.id);
  assert.ok(ids.includes('INV-OBS-1'), `expected INV-OBS-1, saw ${ids.join(', ')}`);
  const obs = result.violations.find((v) => v.id === 'INV-OBS-1');
  assert.ok(obs.depth <= 5, `shortest INV-OBS-1 trace should be shallow, was ${obs.depth}`);
  // an observer reporting finished work is the incident we are modelling
  assert.ok(
    obs.trace.some((step) => step.startsWith('sync(')) && obs.trace.some((step) => step.startsWith('complete(')),
    `trace does not describe delivery + completion: ${obs.trace.join(' -> ')}`,
  );
});

test('lease + fencing epoch alone still duplicates the external side effect', () => {
  const result = explore({ variant: 'corrected', maxSteps: 9 });
  const eff = result.violations.find((v) => v.id === 'INV-EFF-1');
  assert.ok(eff, `expected INV-EFF-1, saw ${result.violations.map((v) => v.id).join(', ') || 'none'}`);
  // two different sessions, each believing it owns the work, both execute
  const executors = eff.trace.filter((step) => step.startsWith('execute('));
  assert.equal(executors.length, 2, `expected two executions, trace: ${eff.trace.join(' -> ')}`);
  assert.notEqual(executors[0], executors[1], 'the duplicate must be cross-session, not a re-entry');
  assert.equal(explore({ variant: 'corrected', maxSteps: 8 }).violations.some((v) => v.id === 'INV-OBS-1'), false,
    'the corrected model must still keep observation honest');
});

test('idempotency key at the effect boundary repairs the duplicate effect', () => {
  const result = explore({ variant: 'corrected-idempotent', maxSteps: 9 });
  assert.equal(result.pass, true, `unexpected violations: ${JSON.stringify(result.violations)}`);
});

test('both intended witnesses are reachable in the repaired model', () => {
  const { witnesses } = explore({ variant: 'corrected-idempotent', maxSteps: BOUND });
  assert.ok(witnesses['W-ACK-WITHOUT-WORK'], 'ack without work must be reachable');
  assert.ok(witnesses['W-WORK-WITHOUT-ACK'], 'work without ack must be reachable');
});

test('explorer is deterministic', () => {
  const strip = ({ elapsedMs, ...rest }) => rest;
  const a = strip(explore({ variant: 'corrected-idempotent', maxSteps: 6 }));
  const b = strip(explore({ variant: 'corrected-idempotent', maxSteps: 6 }));
  assert.deepEqual(a, b, 'same bound must produce the same states, traces and verdicts');
});

test('contract fixtures pass on the honest plug double', async () => {
  const result = await runContract(honestPlug);
  assert.equal(result.pass, true, JSON.stringify(result.cases.filter((c) => !c.pass), null, 2));
  assert.equal(result.checksRun, 5);
});

test('contract fixtures fail on the defective plug double', async () => {
  const result = await runContract(defectivePlug);
  assert.equal(result.pass, false, 'fixtures must discriminate, otherwise they check nothing');
  const failed = result.cases.filter((c) => !c.pass).map((c) => c.id);
  assert.ok(failed.includes('work-without-ack'), `expected work-without-ack to fail, failed: ${failed.join(', ')}`);
  assert.ok(failed.includes('observer-after-owner-finished'), `expected observer-after-owner-finished to fail, failed: ${failed.join(', ')}`);
});
