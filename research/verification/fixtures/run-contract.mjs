/**
 * Contract fixture runner: checks any plug object against the independently
 * specified cases in fixtures/plug-contract.v1.json.
 *
 * The runner knows nothing about the model checkers and nothing about the plug
 * under test beyond the published API, so a fixture failure is a design-level
 * finding rather than an implementation detail.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

export async function loadContract() {
  const raw = await readFile(new URL('./plug-contract.v1.json', import.meta.url), 'utf8');
  return JSON.parse(raw);
}

function compare(expected, actual, path, failures) {
  for (const [key, want] of Object.entries(expected)) {
    const got = actual?.[key];
    if (typeof want === 'object' && want !== null) {
      if (typeof got !== 'object' || got === null) {
        failures.push(`${path}.${key}: expected an object, got ${JSON.stringify(got)}`);
        continue;
      }
      compare(want, got, `${path}.${key}`, failures);
      continue;
    }
    if (got !== want) failures.push(`${path}.${key}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
}

/** Runs every contract case against `createPlug`. Returns per-case results. */
export async function runContract(createPlug, contract = null) {
  const spec = contract ?? (await loadContract());
  const cases = [];
  for (const testCase of spec.cases) {
    const plug = createPlug(testCase.given);
    const messageId = testCase.given.records?.[0]?.id ?? 'm1';
    const failures = [];

    const observed = plug.observe(messageId);
    compare(testCase.expect.observe, observed, `${testCase.id}.observe`, failures);

    if (testCase.expect.complete) {
      compare(testCase.expect.complete, plug.complete(messageId), `${testCase.id}.complete`, failures);
    }

    const stages = new Set([...spec.stages, ...spec.observerOnlyWords]);
    if (!stages.has(observed.stage)) {
      failures.push(`${testCase.id}.observe.stage: ${JSON.stringify(observed.stage)} is not a contract word`);
    }
    if (observed.work === 'done' && observed.stage !== 'outcome_known') {
      failures.push(`${testCase.id}: rule R2 broken — work 'done' reported as ${observed.stage}`);
    }
    if (observed.work === 'done' && observed.source === 'local') {
      failures.push(`${testCase.id}: rule R3 broken — a local projection claimed durable work`);
    }

    cases.push({ id: testCase.id, rule: testCase.rule, pass: failures.length === 0, failures });
  }

  return {
    contract: spec.contract,
    cases,
    pass: cases.every((c) => c.pass),
    checksRun: spec.cases.length,
  };
}

export const contractDirectory = here;
