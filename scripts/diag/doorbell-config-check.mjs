#!/usr/bin/env node
/**
 * SWB-DIAG-001 reproduction: doorbell discovery configuration.
 *
 * Runs the REAL config loader from the installed switchboard-pi package against
 * two homes:
 *   1. the live home, to reproduce the failure (doorbell off, no config source);
 *   2. a throwaway home containing the PROPOSED config, to prove the fix
 *      mechanism resolves as intended.
 *
 * It writes nothing outside a temp directory, never touches the live config,
 * never contacts the server and never reads or acks mail.
 *
 * Usage: node scripts/diag/doorbell-config-check.mjs [installedPackageDir] [liveHome] [missionCwd]
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = resolve(process.argv[1], "..");
const installed = resolve(process.argv[2] ?? "D:/Projects/pi-bits/switchboard-pi");
const liveHome = resolve(process.argv[3] ?? homedir());
const missionCwd = resolve(process.argv[4] ?? "D:/Projects/switchboard");

const configModule = join(installed, "src", "config.mjs");
const { loadConfig } = await import(pathToFileURL(configModule).href);

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`);
  return ok;
}

console.log(`loader   ${configModule}`);
console.log("");

// 1. Reproduce: the live install resolves with no config source at all, so the
//    defaults apply and the wake capability is off.
const live = await loadConfig({ home: liveHome, cwd: missionCwd });
console.log("BASELINE (live home + mission cwd)");
console.log(`  sources: ${live.sources.length ? live.sources.join(", ") : "(none)"}`);
check("doorbell disabled by default", live.config.doorbell.enabled, false);
check("allowedSenders fails closed", live.config.doorbell.allowedSenders, []);
check("wakeKinds default", live.config.doorbell.wakeKinds, ["job/assignment.v1"]);
check("kill switch path is configured even when absent", typeof live.config.doorbell.killSwitchPath, "string");

// 2. The proposed fix, resolved by the real loader in a throwaway home. Note the
//    deliberate omission of task.request.v1 and chat/text.v1: a roll call should
//    not wake an agent, an assignment should.
const scratchHome = mkdtempSync(join(tmpdir(), "swb-diag-home-"));
const scratchCwd = mkdtempSync(join(tmpdir(), "swb-diag-cwd-"));
try {
  const agentDir = join(scratchHome, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const proposed = {
    endpoint: "pi-switchboard",
    project: "workshop",
    doorbell: {
      enabled: true,
      allowedSenders: ["lucy-chat"],
      wakeKinds: ["job/assignment.v1"],
      continuationKinds: ["job/continuation.v1"],
    },
  };
  writeFileSync(join(agentDir, "switchboard.json"), JSON.stringify(proposed, null, 2));

  const fixed = await loadConfig({ home: scratchHome, cwd: scratchCwd });
  console.log("");
  console.log("PROPOSED FIX (scratch home, nothing live touched)");
  console.log(`  sources: ${fixed.sources.length ? fixed.sources.join(", ") : "(none)"}`);
  check("wake capability enabled", fixed.config.doorbell.enabled, true);
  check("only lucy-chat may wake", fixed.config.doorbell.allowedSenders, ["lucy-chat"]);
  check("assignments wake", fixed.config.doorbell.wakeKinds, ["job/assignment.v1"]);
  check("continuations resume", fixed.config.doorbell.continuationKinds, ["job/continuation.v1"]);
  check("roll calls stay non-waking", fixed.config.doorbell.wakeKinds.includes("task.request.v1"), false);
  check("general chat does not wake", fixed.config.doorbell.wakeKinds.includes("chat/text.v1"), false);
  check("endpoint unchanged", fixed.config.endpoint, "pi-switchboard");
} finally {
  rmSync(scratchHome, { recursive: true, force: true });
  rmSync(scratchCwd, { recursive: true, force: true });
}

// 3. Trace the actual message through the live state file, read-only. Ids and
//    states only: no message bodies are printed and nothing is written.
import { readFileSync } from "node:fs";
const statePath = live.config.statePath;
console.log("");
console.log(`MESSAGE TRACE (read-only)  ${statePath}`);
let state;
try {
  state = JSON.parse(readFileSync(statePath, "utf8"));
} catch (error) {
  console.log(`FAIL  could not read state: ${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
}
if (state) {
  const needle = "pi-rollcall-20261203-1104";
  const inbox = Array.isArray(state.inbox) ? state.inbox : [];
  const stored = inbox.find((entry) => typeof entry?.messageId === "string" && entry.messageId.includes(needle));
  check("roll call is stored locally", Boolean(stored), true);
  if (stored) {
    console.log(`        messageId ${stored.messageId}`);
    console.log(`        sender ${stored.senderId} kind ${stored.envelope?.kind ?? "?"} recipient ${stored.envelope?.recipientId ?? "?"}`);
    console.log(`        delivery status ${stored.deliveryStatus ?? "?"} ack ${stored.ack ?? "?"}`);
  }
  const wakes = state.doorbell?.wakes ?? {};
  const wakeForMessage = Object.values(wakes).find((record) => typeof record?.messageId === "string" && record.messageId.includes(needle));
  check("no wake record was ever created for it", Boolean(wakeForMessage), false);
  check("live doorbell capability is off", state.doorbell?.prefs?.enabled, false);
  const states = [...new Set(Object.values(wakes).map((record) => record?.state))];
  console.log(`        existing wake records: ${Object.keys(wakes).length} (states: ${states.join(", ") || "none"})`);
  console.log("        adjudicated stop point: policy gate 2 (wakeEnabled false) -> STORE_ONLY wake-disabled");
}

console.log("");
console.log(failures === 0 ? "RESULT: all checks passed" : `RESULT: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
