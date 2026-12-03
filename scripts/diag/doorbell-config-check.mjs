#!/usr/bin/env node
/**
 * SWB-DIAG-001 / SWB-REPAIR verification.
 *
 * Three read-only checks in one command:
 *   1. DEFAULTS — a scratch home with no config still resolves the closed gates,
 *      which is the mechanism the diagnosis described (kept so the regression
 *      cannot silently drift back).
 *   2. LIVE — the repaired configuration is actually in force for this endpoint.
 *   3. AGENTS — Intercom's own session registry is surfaced as endpoint -> session
 *      mapping. It READS the registry; it never writes one.
 *
 * Writes only inside a temp directory, never contacts the server, never reads or
 * acks mail beyond a local state read.
 *
 * Usage: node scripts/diag/doorbell-config-check.mjs [installedPackageDir] [liveHome] [missionCwd]
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const installed = resolve(process.argv[2] ?? "D:/Projects/pi-bits/switchboard-pi");
const liveHome = resolve(process.argv[3] ?? homedir());
const missionCwd = resolve(process.argv[4] ?? "D:/Projects/switchboard");
const intercomCli = resolve(process.argv[5] ?? join(liveHome, ".pi", "agent", "npm", "node_modules", "pi-intercom", "cli.mjs"));

const { loadConfig } = await import(pathToFileURL(join(installed, "src", "config.mjs")).href);

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`);
}

// 1. Defaults: with no config at all the three gates stay closed. This is the
//    failure mechanism, pinned so it cannot come back unnoticed.
const scratchHome = mkdtempSync(join(tmpdir(), "swb-diag-home-"));
const scratchCwd = mkdtempSync(join(tmpdir(), "swb-diag-cwd-"));
console.log("DEFAULTS (no config, scratch home)");
try {
  const bare = await loadConfig({ home: scratchHome, cwd: scratchCwd });
  check("sources: none", bare.sources.length, 0);
  check("doorbell disabled by default", bare.config.doorbell.enabled, false);
  check("allowedSenders fails closed", bare.config.doorbell.allowedSenders, []);
  check("wakeKinds default", bare.config.doorbell.wakeKinds, ["job/assignment.v1"]);
} finally {
  rmSync(scratchHome, { recursive: true, force: true });
  rmSync(scratchCwd, { recursive: true, force: true });
}

// 2. Live: the repaired configuration is in force.
const live = await loadConfig({ home: liveHome, cwd: missionCwd });
console.log("");
console.log(`LIVE (repaired)  sources: ${live.sources.length ? live.sources.join(", ") : "(none)"}`);
check("wake capability enabled", live.config.doorbell.enabled, true);
check("only the coordinator may wake", live.config.doorbell.allowedSenders, ["lucy-chat"]);
check("assignments wake", live.config.doorbell.wakeKinds, ["job/assignment.v1"]);
check("continuations resume", live.config.doorbell.continuationKinds, ["job/continuation.v1"]);
check("roll calls stay non-waking", live.config.doorbell.wakeKinds.includes("task.request.v1"), false);
check("ordinary chat never wakes", live.config.doorbell.wakeKinds.includes("chat/text.v1"), false);
check("continuations never wake from cold", live.config.doorbell.wakeKinds.includes("job/continuation.v1"), false);

// 3. Agents: Intercom is the registry of record. We read it; we do not copy it.
console.log("");
console.log("AGENTS (Intercom registry, read-only)");
try {
  const raw = execFileSync(process.execPath, [intercomCli, "list", "--json"], { encoding: "utf8", timeout: 20_000 });
  const parsed = JSON.parse(raw);
  const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  console.log(`  sessions: ${sessions.length}`);
  for (const session of sessions) {
    let endpoint = "(unmapped)";
    try {
      const projectConfig = JSON.parse(readFileSync(join(session.cwd, ".pi", "switchboard.json"), "utf8"));
      if (typeof projectConfig.endpoint === "string") endpoint = projectConfig.endpoint;
    } catch {
      // No project-scope config: the endpoint may come from the user scope, which
      // is the case for this very session. Only claim it when the cwd really is
      // the mission checkout, so we never label a foreign session with our endpoint.
      if (resolve(session.cwd) === missionCwd) endpoint = live.config.endpoint;
    }
    console.log(`  ${endpoint.padEnd(20)} <- ${session.id}  ${session.model}  ${session.status}  ${session.cwd}`);
  }
  check("registry is readable", sessions.length > 0, true);
} catch (error) {
  console.log(`  unavailable: ${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
}

// 4. Message trace: where the roll call still sits. Enabling the doorbell does
//    not retroactively dispatch an informational kind, and it must not.
const statePath = live.config.statePath;
console.log("");
console.log(`MESSAGE TRACE (read-only)  ${statePath}`);
try {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const needle = "pi-rollcall-20261203-1104";
  const stored = (state.inbox ?? []).find((entry) => typeof entry?.messageId === "string" && entry.messageId.includes(needle));
  check("roll call still stored, untouched", Boolean(stored), true);
  check("live capability enabled", state.doorbell?.prefs?.enabled, true);
  const wakes = state.doorbell?.wakes ?? {};
  const wakeForRollCall = Object.values(wakes).find((record) => typeof record?.messageId === "string" && record.messageId.includes(needle));
  check("informational kind was not retroactively woken", Boolean(wakeForRollCall), false);
  console.log(`  wake records: ${Object.keys(wakes).length}`);
} catch (error) {
  console.log(`  FAIL  ${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
}

console.log("");
console.log(failures === 0 ? "RESULT: all checks passed" : `RESULT: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
