/**
 * SWB-FRONT-001 — front-of-house selector + intention dispatch mapping.
 *
 * Pure, deterministic, transport-free: given board snapshots (the same
 * facts the server board publishes), resolve a caller's target name/id to
 * a verified handle, map an intention onto the existing typed envelope,
 * and shape compact receipts. No I/O, no clock of its own (nowMs is an
 * input), no routing framework. The Doctor contract owns fault/repair
 * vocabulary (`docs/doctor-contract.md`); desk-local refusal codes are
 * namespaced `SWB.FRONT.*` and append-only.
 *
 * Evidence stages are never collapsed: a stored receipt proves only
 * `stored`; wake capability is a claim the recipient policy still decides.
 */

export interface TargetSnapshot {
  endpointId: string;
  projectId: string;
  /** Friendly/display name when the source publishes one. */
  name?: string | null;
  /** Harness identifier when published ("pi", "codex", …). */
  harness?: string | null;
  state: string;
  receiving?: boolean;
  assignable?: boolean;
  lastHeartbeatAt: number;
  isStale?: boolean;
  /** Explicit steer-stop capability claim from the source, when known. */
  steerStop?: boolean;
}

export interface TargetHandle {
  endpointId: string;
  projectId: string;
  harness: string | null;
  state: string;
  receiving: boolean;
  assignable: boolean;
  stale: boolean;
  freshnessMs: number;
  capabilities: {
    wake: boolean;
    steerStop: boolean;
    manualSyncOnly: boolean;
  };
  verifiedVia: string[];
}

export interface TargetQuery {
  endpointId?: string;
  name?: string;
  projectId?: string;
  harness?: string;
  nowMs: number;
  /** Heartbeat age beyond which a handle is stale for wake claims. */
  freshnessBoundMs?: number;
}

export type Resolution =
  | { ok: true; handle: TargetHandle }
  | {
      ok: false;
      code: string;
      nextAction: string;
      candidates?: TargetHandle[];
      /** Non-executing typo suggestions; caller must re-resolve. */
      suggestions?: string[];
    };

const DEFAULT_FRESHNESS_BOUND_MS = 120_000;

function toHandle(s: TargetSnapshot, nowMs: number, boundMs: number, via: string[]): TargetHandle {
  const freshnessMs = Math.max(0, nowMs - s.lastHeartbeatAt);
  const stale = s.isStale === true || freshnessMs > boundMs;
  const receiving = s.receiving === true;
  const assignable = s.assignable === true;
  const wake = receiving && assignable && !stale;
  return {
    endpointId: s.endpointId,
    projectId: s.projectId,
    harness: s.harness ?? null,
    state: s.state,
    receiving,
    assignable,
    stale,
    freshnessMs,
    capabilities: {
      wake,
      steerStop: !stale && (s.steerStop ?? (wake && s.harness === "pi")),
      manualSyncOnly: !wake,
    },
    verifiedVia: via,
  };
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, (_, i) => {
    const row = new Array<number>(n + 1).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= n; j++) d[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    const prev = d[i - 1]!;
    const cur = d[i]!;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[m]![n]!;
}

function suggestionsFor(query: string, pool: readonly TargetSnapshot[]): string[] {
  const names = new Set<string>();
  for (const s of pool) {
    names.add(s.endpointId);
    if (s.name) names.add(s.name);
  }
  return [...names]
    .map((candidate) => ({ candidate, dist: editDistance(query.toLowerCase(), candidate.toLowerCase()) }))
    .filter(({ candidate, dist }) => dist <= 2 || candidate.toLowerCase().startsWith(query.toLowerCase()))
    .sort((a, b) => a.dist - b.dist || a.candidate.localeCompare(b.candidate))
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

/**
 * Resolve a target query against board snapshots. Exact endpoint id wins;
 * friendly names must match exactly and uniquely. Ambiguity, wrong
 * project, and unknown targets are refusals with next actions — the desk
 * never guesses or reroutes silently.
 */
export function resolveTarget(query: TargetQuery, snapshots: readonly TargetSnapshot[]): Resolution {
  const boundMs = query.freshnessBoundMs ?? DEFAULT_FRESHNESS_BOUND_MS;
  const now = query.nowMs;
  const byProject = query.projectId
    ? snapshots.filter((s) => s.projectId === query.projectId)
    : snapshots;

  const wrongProject = (s: TargetSnapshot): Resolution => ({
    ok: false,
    code: "SWB.FRONT.WRONG_PROJECT",
    nextAction: `endpoint ${s.endpointId} belongs to project ${s.projectId}, not ${query.projectId}; re-resolve in the correct project`,
  });

  if (query.endpointId) {
    const exact = snapshots.find((s) => s.endpointId === query.endpointId);
    if (exact) {
      if (query.projectId && exact.projectId !== query.projectId) return wrongProject(exact);
      if (query.harness && exact.harness !== undefined && exact.harness !== query.harness) {
        return {
          ok: false,
          code: "SWB.FRONT.NOT_FOUND",
          nextAction: `endpoint ${exact.endpointId} is not a ${query.harness} agent (harness: ${exact.harness ?? "unknown"}); re-resolve without the harness filter or pick the right agent`,
          suggestions: suggestionsFor(query.endpointId, snapshots),
        };
      }
      return { ok: true, handle: toHandle(exact, now, boundMs, ["exact-id"]) };
    }
    return {
      ok: false,
      code: "SWB.FRONT.NOT_FOUND",
      nextAction: `no registered endpoint ${query.endpointId}${query.projectId ? ` in project ${query.projectId}` : ""}; check the id or enrol the agent first`,
      suggestions: suggestionsFor(query.endpointId, byProject),
    };
  }

  if (!query.name) {
    return {
      ok: false,
      code: "SWB.FRONT.TARGET_REQUIRED",
      nextAction: "provide an exact endpoint id or a friendly name to resolve",
    };
  }

  const matches = byProject.filter(
    (s) =>
      (s.name === query.name || s.endpointId === query.name) &&
      (query.harness === undefined || s.harness === undefined || s.harness === query.harness),
  );
  if (matches.length === 0) {
    // A name that exists only in another project is wrong-project, not not-found.
    if (query.projectId) {
      const elsewhere = snapshots.find((s) => s.name === query.name || s.endpointId === query.name);
      if (elsewhere) return wrongProject(elsewhere);
    }
    return {
      ok: false,
      code: "SWB.FRONT.NOT_FOUND",
      nextAction: `no agent named ${query.name}${query.harness ? ` (${query.harness})` : ""}; suggestions are not routed to — re-resolve with an exact name`,
      suggestions: suggestionsFor(query.name, byProject),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: "SWB.FRONT.AMBIGUOUS_RECIPIENT",
      nextAction: `${matches.length} agents match "${query.name}"; re-resolve with an exact endpoint id`,
      candidates: matches.map((s) => toHandle(s, now, boundMs, ["friendly-name"])),
    };
  }
  const only = matches[0];
  if (!only) {
    return { ok: false, code: "SWB.FRONT.NOT_FOUND", nextAction: `no agent named ${query.name}` };
  }
  return { ok: true, handle: toHandle(only, now, boundMs, ["friendly-name"]) };
}

// ── Intention mapping ─────────────────────────────────────────────────────

export type Intention = "message" | "assign" | "continue" | "stop-work";

export interface IntentionRequest {
  intention: Intention;
  handle: TargetHandle;
  /** Stable caller-chosen idempotency id (message id). */
  messageId: string;
  subject?: string;
  payload?: unknown;
  jobId?: string | null;
  attemptId?: string | number | null;
  evidenceDigest?: string | null;
  replyToId?: string | null;
  /** Work record id for the stop-work record path. */
  workId?: string | null;
}

export interface IntentionEnvelope {
  id: string;
  recipientType: "endpoint";
  recipientId: string;
  kind: string;
  subject: string;
  payload: Record<string, unknown>;
  replyToId?: string;
}

export type IntentionResult =
  | { ok: true; envelope: IntentionEnvelope; workStop?: { workId: string } }
  | { ok: false; code: string; nextAction: string };

const DIGEST_RE = /^[a-f0-9]{64}$/i;

function asRecord(payload: unknown, extra: Record<string, unknown>): Record<string, unknown> {
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    return { ...(payload as Record<string, unknown>), ...extra };
  }
  return { ...extra, ...(payload === undefined ? {} : { detail: payload }) };
}

/**
 * Map an intention onto the existing typed envelope. The desk chooses the
 * kind and bound fields; callers never reconstruct plumbing. Authority,
 * wake budgets, and recipient policy still decide delivery — this mapping
 * fabricates none of them.
 */
export function intentionToEnvelope(req: IntentionRequest): IntentionResult {
  const base = {
    id: req.messageId,
    recipientType: "endpoint" as const,
    recipientId: req.handle.endpointId,
  };
  switch (req.intention) {
    case "message":
      return {
        ok: true,
        envelope: {
          ...base,
          kind: "chat/text.v1",
          subject: req.subject ?? "message",
          payload: asRecord(req.payload, {}),
          ...(req.replyToId ? { replyToId: req.replyToId } : {}),
        },
      };
    case "assign": {
      if (!req.jobId) {
        return { ok: false, code: "SWB.FRONT.JOB_REQUIRED", nextAction: "assign requires a jobId from the work lifecycle; claim or create the work first" };
      }
      return {
        ok: true,
        envelope: {
          ...base,
          kind: "job/assignment.v1",
          subject: req.subject ?? `assignment ${req.jobId}`,
          payload: asRecord(req.payload, { jobId: req.jobId }),
          ...(req.replyToId ? { replyToId: req.replyToId } : {}),
        },
      };
    }
    case "continue": {
      if (!req.jobId || req.attemptId === null || req.attemptId === undefined || req.attemptId === "") {
        return { ok: false, code: "SWB.FRONT.CONTINUATION_FIELDS_REQUIRED", nextAction: "continue requires jobId and the current attemptId; read them from the blocked work record" };
      }
      if (!req.evidenceDigest || !DIGEST_RE.test(req.evidenceDigest)) {
        return { ok: false, code: "SWB.FRONT.CONTINUATION_FIELDS_REQUIRED", nextAction: "continue requires evidenceDigest (sha256 hex of the material evidence); compute it before dispatch" };
      }
      return {
        ok: true,
        envelope: {
          ...base,
          kind: "job/continuation.v1",
          subject: req.subject ?? `continuation ${req.jobId}`,
          payload: asRecord(req.payload, {
            jobId: req.jobId,
            attemptId: String(req.attemptId),
            evidenceDigest: req.evidenceDigest.toLowerCase(),
          }),
          ...(req.replyToId ? { replyToId: req.replyToId } : {}),
        },
      };
    }
    case "stop-work": {
      // Two distinct paths, never conflated: the work-record stop (lifecycle)
      // and the typed steer message (Pi doorbell). At least one must apply.
      const hasWork = typeof req.workId === "string" && req.workId !== "";
      if (!hasWork && !req.handle.capabilities.steerStop) {
        return {
          ok: false,
          code: "SWB.FRONT.STOP_UNAVAILABLE",
          nextAction: "target cannot be cooperatively steered and no workId was given; use request_work_stop on the work record, or ask the operator to stop the session locally",
        };
      }
      return {
        ok: true,
        envelope: {
          ...base,
          kind: "job/stop.v1",
          subject: req.subject ?? "stop-work",
          payload: asRecord(req.payload, {
            ...(req.jobId ? { jobId: req.jobId } : {}),
            ...(hasWork ? { workId: req.workId } : {}),
          }),
          ...(req.replyToId ? { replyToId: req.replyToId } : {}),
        },
        ...(hasWork ? { workStop: { workId: req.workId as string } } : {}),
      };
    }
  }
}

// ── Dispatch receipt ──────────────────────────────────────────────────────

/**
 * Stage values align with the Workshop Doctor truth ladder
 * (docs/doctor-contract.md §2 I8, DeliveryTruth) wherever a rung overlaps,
 * so a front-desk receipt stage is directly comparable with
 * report.delivery.truth. "eligible" (recipient policy verdict) and
 * "refused" (desk/policy refusal before storage) are desk-local stages
 * with no Doctor rung.
 */
export type ReceiptStage =
  | "resolved"
  | "stored"
  | "received"
  | "eligible"
  | "wake_attempted"
  | "run_observed"
  | "acknowledged"
  | "outcome_known"
  | "refused";

export interface DispatchReceipt {
  stage: ReceiptStage;
  target: { endpointId: string; projectId: string };
  messageId: string;
  jobId: string | null;
  attempt: number | null;
  failureCode: string | null;
  nextAction: string;
  doctorRef: string | null;
}

const DOCTOR_REFS: Record<string, string> = {
  "job-terminal": "SWB.TRUTH.STORED_NOT_RECEIVED",
  "wake-disabled": "SWB.ACT.WAKE_DISABLED",
  "human-pause": "SWB.ACT.DEFERRED_PAUSED",
  "session-busy": "SWB.ACT.DEFERRED_BUSY",
  "assignment-active": "SWB.ACT.DEFERRED_BUSY",
  "rate-limit": "SWB.ACT.BUDGET_EXHAUSTED",
  "allowance-exhausted": "SWB.ACT.BUDGET_EXHAUSTED",
  "endpoint-locked-observer": "SWB.OWN.LOCK_HELD",
  "sender-not-authorised": "SWB.AUTH.REJECTED",
  "SWB.FRONT.WRONG_PROJECT": "SWB.AUTH.WRONG_PROJECT",
};

const DEFAULT_ACTIONS: Record<string, string> = {
  stored: "stored only — delivery/wake not yet evidenced; recipient sees it on next sync or wake verdict",
};

/**
 * Shape one compact receipt. The stage is the highest *evidenced* rung
 * only; callers must not promote it. `failureCode` accepts recipient
 * policy reasons verbatim or desk-local `SWB.FRONT.*` codes.
 */
export function dispatchReceipt(input: {
  stage: ReceiptStage;
  handle: TargetHandle;
  messageId: string;
  jobId?: string | null;
  attempt?: number | null;
  failureCode?: string | null;
  nextAction?: string;
}): DispatchReceipt {
  const failureCode = input.failureCode ?? null;
  const manualSync = input.handle.capabilities.manualSyncOnly && input.stage === "stored";
  return {
    stage: input.stage,
    target: { endpointId: input.handle.endpointId, projectId: input.handle.projectId },
    messageId: input.messageId,
    jobId: input.jobId ?? null,
    attempt: input.attempt ?? null,
    failureCode,
    nextAction:
      input.nextAction ??
      (manualSync
        ? "recipient is manual-sync-only; it will see this on its next sync"
        : (failureCode ? `refused/deferred: ${failureCode}` : (DEFAULT_ACTIONS[input.stage] ?? input.stage))),
    doctorRef: failureCode ? (DOCTOR_REFS[failureCode] ?? null) : null,
  };
}
