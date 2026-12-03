#!/usr/bin/env node
/**
 * Intercom inventory bridge (SWB-DIAG-002, Switchboard lane).
 *
 * Smallest bridge that survives scrutiny: it READS the local Intercom registry
 * (the registry of record), maps each live session to a Switchboard endpoint
 * where a project-scope config exists, and prints ONE store-only payload that can
 * be published over the existing sync path. It starts no service, opens no port,
 * registers nothing, executes nothing remotely and carries no secrets.
 *
 * Claims discipline — printed with the payload so it cannot be separated from it:
 *   - this is a LOCAL view published over shared transport;
 *   - it is NOT a remote inventory of another host until that host publishes its
 *     own view with its own publisher_endpoint;
 *   - it never claims a session is available for work; `status` is whatever the
 *     registry reports at read time.
 *
 * Usage:
 *   node scripts/diag/intercom-inventory.mjs                 # print payload JSON
 *   node scripts/diag/intercom-inventory.mjs --text          # print message body
 *   ... --project-dir D:/Projects/switchboard                # attribute the publisher
 *
 * Exit codes: 0 ok, 1 registry unavailable, 2 registry shape changed.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const asText = args.includes("--text");
const intercomCli = resolve(
  process.env.INTERCOM_CLI ?? join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-intercom", "cli.mjs"),
);

function fail(code, message) {
  console.error(`intercom-inventory: ${message}`);
  process.exit(code);
}

// (a) Stability note from the Pi Bits lane: pi-intercom is not ours either, so
// verify the shape before depending on it rather than trusting it silently.
let parsed;
try {
  parsed = JSON.parse(execFileSync(process.execPath, [intercomCli, "list", "--json"], { encoding: "utf8", timeout: 20_000 }));
} catch (error) {
  fail(1, `registry unavailable: ${error instanceof Error ? error.message : String(error)}`);
}
if (!parsed || parsed.ok !== true || !Array.isArray(parsed.sessions)) {
  fail(2, "registry shape changed: expected { ok: true, sessions: [...] }");
}
for (const session of parsed.sessions) {
  if (typeof session?.id !== "string" || session.id.trim() === "") {
    fail(2, "registry shape changed: a session has no stable id");
  }
}

function endpointFor(cwd) {
  if (typeof cwd !== "string" || cwd.trim() === "") return null;
  const configPath = join(cwd, ".pi", "switchboard.json");
  if (!existsSync(configPath)) return null;
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    return typeof config?.endpoint === "string" ? config.endpoint : null;
  } catch {
    return null;
  }
}

const observedAt = new Date().toISOString();
const sessions = parsed.sessions.map((session) => ({
  session_id: session.id,
  name: typeof session.name === "string" ? session.name : null,
  model: typeof session.model === "string" ? session.model : null,
  cwd: typeof session.cwd === "string" ? session.cwd : null,
  // Reported, never interpreted: "available" would be a claim about work.
  status: typeof session.status === "string" ? session.status : "unknown",
  endpoint: endpointFor(session.cwd),
  // The registry exposes no per-session timestamp, so an age would be invented.
  age_ms: null,
}));

const projectDirArg = args.find((a) => a.startsWith("--project-dir="))?.slice("--project-dir=".length);
const publisher =
  process.env.SWITCHBOARD_ENDPOINT ?? endpointFor(projectDirArg ? resolve(projectDirArg) : process.cwd()) ?? null;

const payload = {
  schema_version: 1,
  view: "local",
  // (b) Stability note: attribute the view explicitly rather than trusting the
  // transport's sender field alone.
  publisher_endpoint: publisher,
  publisher_host: hostname(),
  observed_at: observedAt,
  freshness: "read-at-publish; per-session age_ms is null because the registry has no timestamp",
  registry: "pi-intercom list --json",
  totals: {
    sessions: sessions.length,
    mapped: sessions.filter((s) => s.endpoint !== null).length,
    unmapped: sessions.filter((s) => s.endpoint === null).length,
  },
  sessions,
  limits: [
    "LOCAL view only: sessions on this host, published over the existing transport.",
    "Not a remote inventory of another host until that host publishes its own view.",
    "status is the registry's report at read time and is not availability for work.",
    "Endpoint mapping is by project cwd, not by session: several sessions running in one project all report the same endpoint, and the view does not identify which of them owns it.",
    "A session whose cwd has no project-scope config is reported unmapped, even when its endpoint is configured at user scope.",
    "Contains no tokens, message bodies or credentials.",
  ],
};

if (asText) {
  const lines = [
    `INTERCOM INVENTORY v${payload.schema_version} (${payload.view})`,
    `publisher: ${payload.publisher_endpoint ?? "(unmapped)"} on ${payload.publisher_host} · observed ${payload.observed_at}`,
    `${payload.totals.sessions} session(s): ${payload.totals.mapped} mapped, ${payload.totals.unmapped} unmapped`,
    ...sessions.map((s) => `- ${s.endpoint ?? "(unmapped)"} <- ${s.session_id} ${s.model ?? "?"} ${s.status} ${s.cwd ?? "?"}`),
    ...payload.limits.map((l) => `LIMIT: ${l}`),
  ];
  console.log(lines.join("\n"));
} else {
  console.log(JSON.stringify(payload, null, 2));
}
