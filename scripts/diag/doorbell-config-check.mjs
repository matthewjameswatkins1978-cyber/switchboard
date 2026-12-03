#!/usr/bin/env node
/**
 * SWB-REPAIR verification: doorbell configuration, activation policy, agent
 * discovery and message tracing — one command, all read-only.
 *
 *   1. DEFAULTS — a scratch home with no config still resolves the closed gates,
 *      which is the failure mechanism the diagnosis described. Pinned so it
 *      cannot drift back unnoticed.
 *   2. LIVE — the repaired configuration is in force for this endpoint.
 *   3. POLICY — the SHIPPED `decideWake` is executed (Node runs the TypeScript
 *      directly) against the live config, so targeted wake is proven as logic,
 *      not asserted in prose: assignments wake, roll calls and chat never do, an
 *      unauthorised sender is denied, a misaddressed message is denied.
 *   4. AGENTS — Intercom's own session registry is surfaced as endpoint -> session
 *      mapping. It READS that registry and never writes one.
 *   5. TRACE — the roll call is still stored, untouched, and was not retroactively
 *      woken by enabling the capability.
 *
 * Writes only inside a temp directory, never contacts the server, never acks mail.
 *
 * Usage: node scripts/diag/doorbell-config-check.mjs [installedPackageDir] [liveHome] [missionCwd] [intercomCli]
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const installed = resolve(process.argv[2] ?? "D:/Projects/pi-bits/switchboard-pi");
const liveHome = resolve(process.argv[3] ?? homedir());
const missionCwd = resolve(process.argv[4] ?? "D:/Projects/switchboard");
const intercomCli = resolve(process.argv[5] ?? join(liveHome, ".pi", "agent", "npm", "node_modules", "pi-intercom", "cli.mjs"));
const NOW = 1_800_000_000_000;

let failures = 0;
let executed = 0;
const MIN_CHECKS = 30;
function check(label, actual, expected) {
  executed += 1;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) console.log(`        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`);
}

const { loadConfig } = await import(pathToFileURL(join(installed, "src", "config.mjs")).href);

// ------------------------------------------------------------------ 1. defaults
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

// ---------------------------------------------------------------------- 2. live
const live = await loadConfig({ home: liveHome, cwd: missionCwd });
const cfg = live.config;
console.log("");
console.log(`LIVE (repaired)  sources: ${live.sources.length ? live.sources.join(", ") : "(none)"}`);
check("wake capability enabled", cfg.doorbell.enabled, true);
check("only the coordinator may wake", cfg.doorbell.allowedSenders, ["lucy-chat"]);
check("assignments wake", cfg.doorbell.wakeKinds, ["job/assignment.v1"]);
check("continuations resume", cfg.doorbell.continuationKinds, ["job/continuation.v1"]);
check("roll calls stay non-waking", cfg.doorbell.wakeKinds.includes("task.request.v1"), false);
check("ordinary chat never wakes", cfg.doorbell.wakeKinds.includes("chat/text.v1"), false);
check("continuations ride their own list, not the assignment list", cfg.doorbell.wakeKinds.includes("job/continuation.v1"), false);

// -------------------------------------------------------------------- 3. policy
console.log("");
console.log("POLICY (shipped decideWake, executed against the live config)");
const policy = await import(pathToFileURL(join(installed, "src", "doorbell", "policy.ts")).href);
const policyConfig = {
  endpoint: cfg.endpoint,
  project: cfg.project,
  allowedSenders: cfg.doorbell.allowedSenders,
  localRole: cfg.doorbell.localRole,
  wakeKinds: cfg.doorbell.wakeKinds,
  continuationKinds: cfg.doorbell.continuationKinds,
};
const limits = { maxWakeStarts: cfg.doorbell.maxWakeStarts, windowMs: cfg.doorbell.wakeWindowMs, allowanceRemaining: null };
function policyState(over = {}) {
  return {
    wakeEnabled: true,
    paused: false,
    emergencyOff: false,
    endpointLockHeld: true,
    executionState: "idle",
    hasPendingMessages: false,
    activeAssignment: null,
    waitingDependencyMessageId: null,
    wakeStartsMs: [],
    holds: [],
    processedWakeKeys: new Set(),
    processedJobIds: new Set(),
    ambiguousWakeKeys: new Set(),
    ...over,
  };
}
function decide(message, state = policyState()) {
  return policy.decideWake({
    nowMs: NOW,
    config: policyConfig,
    limits,
    state,
    message: {
      senderId: "lucy-chat",
      messageId: "msg-1",
      kind: "job/assignment.v1",
      to: cfg.endpoint,
      recipientType: "endpoint",
      project: cfg.project,
      jobId: "job-1",
      replyTo: null,
      role: null,
      ...message,
    },
  });
}

const assignment = decide({ kind: "job/assignment.v1" });
check("an assignment from the coordinator wakes an idle agent", assignment.decision, "WAKE");

const rollCall = decide({ kind: "task.request.v1" });
check("a roll call never wakes", rollCall.decision, "STORE_ONLY");
check("roll call reason", rollCall.reason, "informational-kind");

const chat = decide({ kind: "chat/text.v1" });
check("ordinary chat never wakes", chat.decision, "STORE_ONLY");

// Measured, not assumed: the shipped policy and the runtime both treat a
// continuation kind as a wake candidate, with no check that a matching job
// exists here. My earlier "continuations never wake from cold" was wrong.
const continuation = decide({ kind: "job/continuation.v1" });
check("a continuation is wake-eligible (then correlated downstream)", continuation.decision, "WAKE");

const reply = decide({ kind: "chat/text.v1", replyTo: "some-message" });
check("a reply to a non-waiting message does not wake", reply.decision, "STORE_ONLY");

const foreign = decide({ kind: "job/assignment.v1", senderId: "pi-doorbell-pibits" });
check("an unauthorised sender is denied", foreign.decision, "DENIED");
check("denial reason", foreign.reason, "sender-not-authorised");

const misaddressed = decide({ kind: "job/assignment.v1", to: "some-other-endpoint" });
check("a misaddressed assignment is denied", misaddressed.decision, "DENIED");

const killed = decide({ kind: "job/assignment.v1" }, policyState({ emergencyOff: true }));
check("the kill switch still wins over everything", killed.decision, "DENIED");
check("kill switch reason", killed.reason, "emergency-disabled");

const disabled = decide({ kind: "job/assignment.v1" }, policyState({ wakeEnabled: false }));
check("a disabled capability stores instead of waking", disabled.decision, "STORE_ONLY");
check("disabled reason", disabled.reason, "wake-disabled");

const busy = decide({ kind: "job/assignment.v1" }, policyState({ executionState: "busy" }));
check("a busy agent defers rather than dropping the assignment", busy.decision, "DEFER_BUSY");

const duplicate = decide({ kind: "job/assignment.v1" }, policyState({ processedWakeKeys: new Set([policy.wakeKey("lucy-chat", "msg-1")]) }));
check("a duplicate delivery is suppressed", duplicate.decision, "DUPLICATE");

// -------------------------------------------------------------------- 4. agents
console.log("");
console.log("AGENTS (Intercom registry, read-only)");
try {
  const raw = execFileSync(process.execPath, [intercomCli, "list", "--json"], { encoding: "utf8", timeout: 20_000 });
  const sessions = Array.isArray(JSON.parse(raw).sessions) ? JSON.parse(raw).sessions : [];
  console.log(`  sessions: ${sessions.length}`);
  for (const session of sessions) {
    let endpoint = "(unmapped)";
    try {
      const projectConfig = JSON.parse(readFileSync(join(session.cwd, ".pi", "switchboard.json"), "utf8"));
      if (typeof projectConfig.endpoint === "string") endpoint = projectConfig.endpoint;
    } catch {
      // No project-scope config: the endpoint may come from the user scope, which
      // is the case for this very session. Only claim it when the cwd really is
      // the mission checkout, so a foreign session is never mislabelled.
      if (resolve(session.cwd) === missionCwd) endpoint = cfg.endpoint;
    }
    console.log(`  ${endpoint.padEnd(20)} <- ${session.id}  ${session.model}  ${session.status}  ${session.cwd}`);
  }
  check("registry is readable", sessions.length > 0, true);
} catch (error) {
  console.log(`  unavailable: ${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
}

// --------------------------------------------------------------------- 5. trace
const statePath = cfg.statePath;
const stateHash = createHash("sha256").update(readFileSync(statePath)).digest("hex");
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

// ------------------------------------------------- 6. manual work retrieval
// An agent with no wake can still find outstanding work by enumerating its
// inbox. This demonstrates that path and attaches the adjudicated reason, so
// "nothing to do" and "not dispatched" are distinguishable without a model.
console.log("");
console.log("OUTSTANDING WORK (manual retrieval, read-only)");
try {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const inbox = Array.isArray(state.inbox) ? state.inbox : [];
  const wakes = state.doorbell?.wakes ?? {};
  const wakeKeys = new Set(Object.keys(wakes));
  const outstanding = [];
  for (const entry of inbox) {
    const envelope = entry?.envelope ?? {};
    const acked = entry?.ack === "acked" || entry?.ack === "accepted";
    if (acked) continue;
    const decision = policy.decideWake({
      nowMs: NOW,
      config: policyConfig,
      limits,
      state: policyState({
        wakeEnabled: state.doorbell?.prefs?.enabled === true,
        processedWakeKeys: wakeKeys,
      }),
      message: {
        senderId: String(entry?.senderId ?? ""),
        messageId: String(entry?.messageId ?? ""),
        kind: String(envelope?.kind ?? ""),
        to: String(envelope?.recipientId ?? ""),
        recipientType: envelope?.recipientType === "channel" ? "channel" : "endpoint",
        project: String(envelope?.projectId ?? ""),
        jobId: typeof envelope?.payload?.jobId === "string" ? envelope.payload.jobId : null,
        replyTo: typeof envelope?.replyTo === "string" ? envelope.replyTo : null,
        role: typeof envelope?.payload?.role === "string" ? envelope.payload.role : null,
      },
    });
    if (decision.decision === "WAKE" || decision.decision === "DUPLICATE") continue;
    outstanding.push({ messageId: entry?.messageId, kind: envelope?.kind, reason: decision.reason });
  }
  const recent = outstanding.filter((item) => inbox.slice(-20).some((entry) => entry?.messageId === item.messageId));
  console.log(`  unacked not wake-eligible: ${outstanding.length} (whole inbox) · ${recent.length} of the last 20 deliveries`);
  for (const item of outstanding.slice(-3).reverse()) {
    console.log(`  ${String(item.kind).padEnd(20)} ${item.reason.padEnd(34)} ${item.messageId}`);
  }
  check("manual retrieval finds the roll call with its reason", outstanding.some((item) => String(item.messageId).includes("pi-rollcall-20261203-1104") && item.reason === "informational-kind"), true);
  // Enumeration must not mutate the mailbox. Hash the file before and after.
  const after = createHash("sha256").update(readFileSync(statePath)).digest("hex");
  check("enumeration does not touch the mailbox", after, stateHash);
} catch (error) {
  console.log(`  FAIL  ${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
}

// NOTE: a runtime-dispatch section was attempted here and removed. Feeding a
// synthetic commit to the shipped runtime creates the wake record and promotes
// it to WAKE_ELIGIBLE, but the serialised dispatch pass never calls
// driver.activate in a bare harness (no Pi driver binding, no poll loop), even
// after bind(), dispatchNow() and settledIdle(). Rather than tune the harness
// until it "passed", the dispatch leg is left to the Pi Bits real-transport
// replay, which observes actual activations. Policy-level eligibility is proven
// above; dispatch is not claimed here.
// ------------------------------------- 7. no double execution (live records)
// Manual retrieval followed by a wake must not run the same assignment twice.
// Verified against the REAL completed records in the live store, not a fixture.
console.log("");
console.log("NO DOUBLE EXECUTION (live completed records)");
try {
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const wakes = state.doorbell?.wakes ?? {};
  const completed = Object.entries(wakes).filter(([, record]) => record?.state === "JOB_COMPLETED");
  check("two consecutive real jobs reached JOB_COMPLETED", completed.length >= 2, true);
  const processed = new Set(Object.keys(wakes));
  let replayable = 0;
  for (const [key, record] of completed) {
    const separator = key.indexOf(String.fromCharCode(0));
    const senderId = key.slice(0, separator);
    const messageId = record.messageId ?? key.slice(separator + 1);
    const decision = policy.decideWake({
      nowMs: NOW,
      config: policyConfig,
      limits,
      state: policyState({ processedWakeKeys: processed }),
      message: {
        senderId,
        messageId,
        kind: record.kind ?? "job/assignment.v1",
        to: cfg.endpoint,
        recipientType: "endpoint",
        project: cfg.project,
        jobId: record.jobId ?? null,
        replyTo: null,
        role: null,
      },
    });
    if (decision.decision === "WAKE") replayable += 1;
    console.log(`  ${decision.decision.padEnd(10)} ${decision.reason.padEnd(18)} ${messageId}`);
  }
  check("a completed assignment can never dispatch again", replayable, 0);
} catch (error) {
  console.log(`  FAIL  ${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
}

// A green exit with no visible checks is not evidence. If this file is copied
// through a pipeline that collapses newlines, everything after the first "//"
// becomes a comment: nothing runs and node exits 0. The Pi Bits lane hit exactly
// that while running this script and reported "exit 0, no output". So the result
// always states how many checks actually executed, and a run below the floor
// fails loudly instead of passing vacuously.
console.log("");
if (executed < MIN_CHECKS) {
  console.log(`RESULT: only ${executed} check(s) executed, expected at least ${MIN_CHECKS} — treating this as a failed run, not a pass`);
  process.exit(1);
}
console.log(failures === 0 ? `RESULT: all checks passed (${executed} checks)` : `RESULT: ${failures} of ${executed} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
