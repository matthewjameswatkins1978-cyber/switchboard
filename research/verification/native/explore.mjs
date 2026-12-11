/**
 * SWB-VERIFY-001 — deterministic bounded explorer for the native baseline.
 *
 * Exhaustive within a declared bound: it visits every reachable state whose
 * shortest path from init is at most --max-steps, and evaluates every invariant
 * at every visited state. This is not a proof for unbounded executions, and it
 * is not a simulator: no randomness, no sampling, no clock.
 *
 * For each invariant that can fail it records the *shortest* trace that reaches
 * a failing state, so the output names the defect as precisely as Quint's
 * per-invariant reporting does.
 *
 * Usage:
 *   node native/explore.mjs --variant=defective|corrected --max-steps=12 [--json]
 */

import { init, actions, checkAll, encode, INVARIANTS, WITNESSES } from './model.mjs';

export function explore({ variant, maxSteps }) {
  const startedAt = process.hrtime.bigint();
  const root = init();
  const seen = new Set([encode(root)]);
  let frontier = [{ state: root, depth: 0, trace: [] }];
  let transitions = 0;
  let statesVisited = 1;
  const violations = [];
  const recorded = new Set();
  const witnesses = Object.fromEntries(WITNESSES.map((w) => [w.id, null]));

  const recordViolations = (failures, depth, trace) => {
    for (const f of failures) {
      if (recorded.has(f.id)) continue;
      recorded.add(f.id);
      violations.push({ id: f.id, witness: f.witness, depth, trace });
    }
  };

  const recordWitnesses = (node) => {
    for (const w of WITNESSES) {
      if (witnesses[w.id]) continue;
      if (w.found(node.state, variant)) witnesses[w.id] = node.trace;
    }
  };

  recordViolations(checkAll(root, variant), 0, []);
  recordWitnesses(frontier[0]);

  for (let depth = 0; depth < maxSteps; depth += 1) {
    const next = [];
    for (const node of frontier) {
      for (const action of actions(node.state, variant)) {
        transitions += 1;
        const key = encode(action.state);
        if (seen.has(key)) continue;
        seen.add(key);
        statesVisited += 1;
        const child = { state: action.state, depth: depth + 1, trace: [...node.trace, action.name] };
        recordViolations(checkAll(action.state, variant), child.depth, child.trace);
        recordWitnesses(child);
        next.push(child);
      }
    }
    frontier = next;
    if (frontier.length === 0) break;
  }

  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return {
    variant,
    maxSteps,
    statesVisited,
    transitions,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    invariants: INVARIANTS.map((i) => i.id),
    violations,
    witnesses,
    pass: violations.length === 0,
  };
}

function main(argv) {
  const arg = (name, fallback) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.split('=')[1] : fallback;
  };
  const variant = arg('variant', 'defective');
  const maxSteps = Number(arg('max-steps', '12'));
  if (!['defective', 'corrected', 'corrected-idempotent'].includes(variant)) {
    console.error(`unknown variant ${variant}; expected defective|corrected|corrected-idempotent`);
    process.exit(2);
  }
  const result = explore({ variant, maxSteps });
  if (argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`variant     ${result.variant}`);
    console.log(`bound       ${result.maxSteps} steps`);
    console.log(`states      ${result.statesVisited} visited, ${result.transitions} transitions enumerated`);
    console.log(`elapsed     ${result.elapsedMs}ms`);
    console.log(`invariants  ${result.invariants.join(', ')}`);
    console.log(`verdict     ${result.pass ? 'no violation within bound' : 'VIOLATION'}`);
    for (const v of result.violations) {
      console.log(`  ${v.id} at depth ${v.depth}: ${v.witness}`);
      console.log(`    trace: ${v.trace.join(' → ') || '(initial state)'}`);
    }
    for (const [id, trace] of Object.entries(result.witnesses)) {
      console.log(`witness     ${id}: ${trace ? trace.join(' → ') : 'NOT REACHED'}`);
    }
  }
  process.exit(result.pass ? 0 : 1);
}

if (process.argv[1] && process.argv[1].endsWith('explore.mjs')) main(process.argv.slice(2));
