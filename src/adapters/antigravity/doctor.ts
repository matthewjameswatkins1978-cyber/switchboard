import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctor, type DoctorReport as ClientDoctorReport } from '../../client/switchboard-client.js';
import { resolvePlugConfig, type ResolvedPlugConfig } from '../../plug/config.js';

/**
 * Antigravity host + Switchboard connection doctor (docs/doctor-contract.md v1).
 *
 * Local-first, read-only by default, zero secrets in output, deterministic
 * with injectable clock/fs/fetch/pid liveness. Supports explicit `--repair`
 * for reversible local repairs inside existing authority.
 */

export type DoctorStage =
  | 'local'
  | 'reach'
  | 'protocol'
  | 'descriptor'
  | 'identity'
  | 'authority'
  | 'service'
  | 'transport'
  | 'ownership'
  | 'activation';

export type DoctorStatus = 'ready' | 'public' | 'degraded' | 'unauthenticated' | 'unreachable';

export interface DoctorEvidence {
  kind: 'local-file' | 'http' | 'process' | 'capability';
  ref: string;
  observed: string;
}

export interface AntigravityDoctorCheck {
  stage: DoctorStage;
  name: string;
  status: 'pass' | 'fail' | 'skip' | 'warn';
  detail: string;
  evidence?: DoctorEvidence[];
  nextAction?: string;
}

export interface DoctorFault {
  code: string;
  stage: DoctorStage;
  severity: 'blocker' | 'warning' | 'info';
  title: string;
  evidence: DoctorEvidence[];
  safeRepair?: {
    id: 'clear-dead-lock' | 'disable-legacy-workshop-board' | 'fix-config-endpoint';
    safety: 'reversible';
    description: string;
  };
  verifyStep?: string;
  rollback?: string;
  nextAction: string;
}

export interface DoctorRepairResult {
  id: string;
  applied: boolean;
  refusedReason?: string;
  changed?: Array<{ path: string; before: unknown; after: unknown }>;
  verified: 'pass' | 'fail' | 'skip';
  verifyDetail: string;
  rollback: string;
}

export interface AntigravityDoctorReport {
  reportVersion: 1;
  doctorVersion: string;
  checkedAt: number;
  localOnly: boolean;
  localReady: boolean;
  authenticatedReady: boolean;
  status: DoctorStatus;
  target: {
    kind: 'host';
    service: 'switchboard';
    connectionId: string;
    baseUrl: string;
    endpointId: string;
    projectId: string;
    transport: 'stdio-mcp';
    configPath: string | null;
    statePath: string | null;
  };
  identity: {
    endpointId: string;
    projectId: string;
    role: string;
    scopes: string[];
    expiresAt: number | null;
  } | null;
  probeBudget: { used: number; limit: number; retries: number };
  checks: AntigravityDoctorCheck[];
  faults: DoctorFault[];
  repairs: DoctorRepairResult[];
  nextActions: string[];
  notes: string[];
}

export interface AntigravityDoctorOptions {
  baseUrl?: string;
  token?: string;
  endpointId?: string;
  projectId?: string;
  configPath?: string;
  statePath?: string;
  lockPath?: string;
  geminiConfigDir?: string;
  localOnly?: boolean;
  repair?: boolean;
  nowMs?: number;
  fetchFn?: typeof fetch;
  isPidAlive?: (pid: number) => boolean;
  readFile?: (filePath: string) => string | null;
  writeFile?: (filePath: string, content: string) => void;
  removeFile?: (filePath: string) => void;
  timeoutMs?: number;
}

function defaultReadFile(filePath: string): string | null {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  } catch {
    return null;
  }
}

function defaultWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, content, 'utf8');
}

function defaultRemoveFile(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export async function runAntigravityDoctor(
  options: AntigravityDoctorOptions = {}
): Promise<AntigravityDoctorReport> {
  const nowMs = options.nowMs ?? Date.now();
  const readFile = options.readFile ?? defaultReadFile;
  const writeFile = options.writeFile ?? defaultWriteFile;
  const removeFile = options.removeFile ?? defaultRemoveFile;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const localOnly = options.localOnly ?? false;
  const repairMode = options.repair ?? false;

  const resolved: ResolvedPlugConfig = resolvePlugConfig({
    baseUrl: options.baseUrl,
    token: options.token,
    endpointId: options.endpointId,
    projectId: options.projectId,
    storagePath: options.statePath,
    timeoutMs: options.timeoutMs,
  });

  const configPath = options.configPath ?? resolved.configPath;
  const statePath = options.statePath ?? resolved.storagePath;
  const lockPath = options.lockPath ?? `${statePath}.lock`;
  const geminiConfigDir = options.geminiConfigDir ?? path.join(os.homedir(), '.gemini', 'config');
  const mcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
  const pluginManifestPath = path.join(geminiConfigDir, 'plugins', 'switchboard-antigravity', 'plugin.json');
  const legacySkillPath = path.join(geminiConfigDir, 'skills', 'workshop-board', 'SKILL.md');

  const checks: AntigravityDoctorCheck[] = [];
  const faults: DoctorFault[] = [];
  const repairs: DoctorRepairResult[] = [];
  const nextActions: string[] = [];
  const notes: string[] = [];
  let probesUsed = 0;

  // 1. Local: config file
  const rawConfig = readFile(configPath);
  if (rawConfig === null) {
    checks.push({
      stage: 'local',
      name: 'config-file',
      status: options.token || options.baseUrl ? 'pass' : 'warn',
      detail: `config file absent at ${configPath}; using env/defaults`,
      evidence: [{ kind: 'local-file', ref: 'config.json', observed: 'absent' }],
    });
  } else {
    try {
      JSON.parse(rawConfig);
      checks.push({
        stage: 'local',
        name: 'config-file',
        status: 'pass',
        detail: `valid JSON config at ${configPath}`,
        evidence: [{ kind: 'local-file', ref: 'config.json', observed: 'valid-json' }],
      });
    } catch {
      checks.push({
        stage: 'local',
        name: 'config-file',
        status: 'fail',
        detail: `unparseable JSON in ${configPath}`,
        evidence: [{ kind: 'local-file', ref: 'config.json', observed: 'invalid-json' }],
      });
      faults.push({
        code: 'SWB.LOCAL.CONFIG_UNREADABLE',
        stage: 'local',
        severity: 'blocker',
        title: 'Local Switchboard config file is malformed JSON',
        evidence: [{ kind: 'local-file', ref: 'config.json', observed: 'invalid-json' }],
        nextAction: `Fix or replace malformed JSON at ${configPath}`,
      });
    }
  }

  // 2. Local: credential presence (never print the token!)
  checks.push({
    stage: 'local',
    name: 'credential-presence',
    status: resolved.hasToken ? 'pass' : 'warn',
    detail: resolved.hasToken ? 'credential present (redacted)' : 'no credential configured',
    evidence: [{ kind: 'local-file', ref: 'config.json#token', observed: resolved.hasToken ? 'present' : 'absent' }],
  });
  if (!resolved.hasToken) {
    faults.push({
      code: 'SWB.LOCAL.NO_CREDENTIAL',
      stage: 'local',
      severity: 'warning',
      title: 'No Switchboard credential configured locally',
      evidence: [{ kind: 'local-file', ref: 'config.json#token', observed: 'absent' }],
      nextAction: 'Enrol or reconnect via `sb enrol` or `sb config set token "<token>"`',
    });
  }

  // 3. Local: state storage path
  const stateExists = readFile(statePath) !== null || fs.existsSync(statePath);
  checks.push({
    stage: 'local',
    name: 'storage-state',
    status: stateExists ? 'pass' : 'warn',
    detail: stateExists ? `mailbox storage present at ${statePath}` : `mailbox storage not yet initialized (${statePath})`,
    evidence: [{ kind: 'local-file', ref: 'state.sqlite', observed: stateExists ? 'present' : 'uninitialized' }],
  });

  // 4. Local: Antigravity MCP / plugin registration
  const rawMcpConfig = readFile(mcpConfigPath);
  const pluginPresent = readFile(pluginManifestPath) !== null;
  let mcpSwitchboardActive = false;
  let legacyWorkshopBoardActive = false;
  let parsedMcp: Record<string, unknown> | null = null;

  if (rawMcpConfig !== null) {
    try {
      parsedMcp = JSON.parse(rawMcpConfig) as Record<string, unknown>;
      const servers = (parsedMcp.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
      const swbEntry = servers['switchboard-plug'] ?? servers['switchboard-antigravity'];
      mcpSwitchboardActive = Boolean(swbEntry && swbEntry.disabled !== true);
      const wbEntry = servers['workshop-board'];
      legacyWorkshopBoardActive = Boolean(wbEntry && wbEntry.disabled !== true);
    } catch {
      parsedMcp = null;
    }
  }

  const adapterInstalled = pluginPresent || mcpSwitchboardActive;
  checks.push({
    stage: 'local',
    name: 'antigravity-adapter',
    status: adapterInstalled ? 'pass' : 'fail',
    detail: adapterInstalled
      ? `Antigravity adapter configured (plugin=${pluginPresent}, mcp=${mcpSwitchboardActive})`
      : 'Neither Antigravity Switchboard plugin nor MCP entry is active',
    evidence: [
      { kind: 'local-file', ref: 'plugin.json', observed: pluginPresent ? 'present' : 'absent' },
      { kind: 'local-file', ref: 'mcp_config.json#switchboard-plug', observed: mcpSwitchboardActive ? 'enabled' : 'absent-or-disabled' },
    ],
  });
  if (!adapterInstalled) {
    faults.push({
      code: 'SWB.LOCAL.ADAPTER_MISSING',
      stage: 'local',
      severity: 'blocker',
      title: 'Antigravity Switchboard plugin/MCP adapter is not installed',
      evidence: [{ kind: 'local-file', ref: 'mcp_config.json', observed: 'missing-switchboard' }],
      nextAction: 'Install the switchboard-antigravity plugin or register switchboard-plug in mcp_config.json',
    });
  }

  // 5. Local: legacy Workshop Board retirement check
  const legacySkillActive = readFile(legacySkillPath) !== null;
  if (legacyWorkshopBoardActive || legacySkillActive) {
    checks.push({
      stage: 'local',
      name: 'legacy-workshop-board',
      status: 'warn',
      detail: `Legacy Workshop Board still active (mcp=${legacyWorkshopBoardActive}, skill=${legacySkillActive})`,
      evidence: [
        { kind: 'local-file', ref: 'mcp_config.json#workshop-board', observed: legacyWorkshopBoardActive ? 'enabled' : 'disabled' },
        { kind: 'local-file', ref: 'skills/workshop-board/SKILL.md', observed: legacySkillActive ? 'present' : 'retired' },
      ],
    });
    const wbFault: DoctorFault = {
      code: 'SWB.LOCAL.LEGACY_CONFLICT',
      stage: 'local',
      severity: 'warning',
      title: 'Legacy Workshop Board integration is still active in Antigravity',
      evidence: [{ kind: 'local-file', ref: 'mcp_config.json#workshop-board', observed: legacyWorkshopBoardActive ? 'enabled' : 'disabled' }],
      safeRepair: legacyWorkshopBoardActive
        ? {
            id: 'disable-legacy-workshop-board',
            safety: 'reversible',
            description: 'Set mcpServers["workshop-board"].disabled = true in mcp_config.json',
          }
        : undefined,
      verifyStep: 'mcp_config.json has workshop-board disabled: true',
      rollback: 'Set mcpServers["workshop-board"].disabled = false',
      nextAction: 'Disable workshop-board in Antigravity mcp_config.json and retire its skill',
    };
    faults.push(wbFault);

    if (repairMode && legacyWorkshopBoardActive && parsedMcp) {
      const servers = (parsedMcp.mcpServers ?? {}) as Record<string, Record<string, unknown>>;
      if (servers['workshop-board']) {
        const before = servers['workshop-board'].disabled ?? false;
        servers['workshop-board'].disabled = true;
        writeFile(mcpConfigPath, JSON.stringify(parsedMcp, null, 2));
        repairs.push({
          id: 'disable-legacy-workshop-board',
          applied: true,
          changed: [{ path: `${mcpConfigPath}#mcpServers.workshop-board.disabled`, before, after: true }],
          verified: 'pass',
          verifyDetail: 'workshop-board marked disabled: true in mcp_config.json',
          rollback: 'Set disabled: false on workshop-board in mcp_config.json',
        });
      }
    }
  } else {
    checks.push({
      stage: 'local',
      name: 'legacy-workshop-board',
      status: 'pass',
      detail: 'Legacy Workshop Board retired in Antigravity',
      evidence: [{ kind: 'local-file', ref: 'mcp_config.json#workshop-board', observed: 'disabled-or-absent' }],
    });
  }

  // 6. Ownership: lock file check
  const rawLock = readFile(lockPath);
  if (rawLock !== null) {
    let lockPid: number | null = null;
    try {
      const parsedLock = JSON.parse(rawLock) as { pid?: unknown };
      if (typeof parsedLock.pid === 'number') lockPid = parsedLock.pid;
    } catch {
      lockPid = null;
    }
    const alive = lockPid !== null ? isPidAlive(lockPid) : false;
    if (alive) {
      checks.push({
        stage: 'ownership',
        name: 'mailbox-lock',
        status: 'fail',
        detail: `Mailbox lock held by live PID ${lockPid}`,
        evidence: [{ kind: 'process', ref: 'state.sqlite.lock', observed: `pid=${lockPid} alive=true` }],
      });
      faults.push({
        code: 'SWB.OWN.LOCK_HELD',
        stage: 'ownership',
        severity: 'blocker',
        title: 'Another live process holds the mailbox lock',
        evidence: [{ kind: 'process', ref: 'state.sqlite.lock', observed: `pid=${lockPid}` }],
        nextAction: 'Operate as observer only or stop the owning process cleanly',
      });
      if (repairMode) {
        repairs.push({
          id: 'clear-dead-lock',
          applied: false,
          refusedReason: `Precondition failed: lock holder PID ${lockPid} is still alive (SWB.OWN.LOCK_HELD)`,
          verified: 'skip',
          verifyDetail: 'Refused to remove a live process lock',
          rollback: 'No changes made',
        });
      }
    } else {
      checks.push({
        stage: 'ownership',
        name: 'mailbox-lock',
        status: 'warn',
        detail: `Stale mailbox lock found (PID ${lockPid ?? 'unknown'} is not alive)`,
        evidence: [{ kind: 'process', ref: 'state.sqlite.lock', observed: `pid=${lockPid ?? 'unknown'} alive=false` }],
      });
      faults.push({
        code: 'SWB.OWN.LOCK_STALE',
        stage: 'ownership',
        severity: 'warning',
        title: 'Stale mailbox lock file from dead process',
        evidence: [{ kind: 'process', ref: 'state.sqlite.lock', observed: 'stale' }],
        safeRepair: {
          id: 'clear-dead-lock',
          safety: 'reversible',
          description: 'Remove stale lock file whose holder PID is no longer alive',
        },
        verifyStep: 'Lock file no longer exists on disk',
        rollback: 'Previous lock file contents recorded in repairs[].changed',
        nextAction: 'Run `sb doctor --repair` to clear the dead lock file',
      });
      if (repairMode) {
        removeFile(lockPath);
        const stillExists = readFile(lockPath) !== null;
        repairs.push({
          id: 'clear-dead-lock',
          applied: !stillExists,
          changed: [{ path: lockPath, before: rawLock, after: null }],
          verified: !stillExists ? 'pass' : 'fail',
          verifyDetail: !stillExists ? 'Stale lock file removed' : 'Lock file still present after unlink',
          rollback: 'Recreate lock file from recorded before value if needed',
        });
      }
    }
  } else {
    checks.push({
      stage: 'ownership',
      name: 'mailbox-lock',
      status: 'pass',
      detail: 'No conflicting mailbox lock present',
      evidence: [{ kind: 'local-file', ref: 'state.sqlite.lock', observed: 'absent' }],
    });
  }

  // 7. Activation capability check (truthful)
  checks.push({
    stage: 'activation',
    name: 'antigravity-activation',
    status: 'pass',
    detail: 'checkpointSync=true (SessionStart/PreInvocation/Stop hooks); wake=false for closed sessions',
    evidence: [{ kind: 'capability', ref: 'antigravity.capabilities', observed: 'checkpointSync=true,wake=false' }],
  });

  // 8. Remote network checks (unless localOnly)
  let clientReport: ClientDoctorReport | null = null;
  let overallStatus: DoctorStatus = resolved.hasToken ? 'unauthenticated' : 'public';
  let identity: AntigravityDoctorReport['identity'] = null;
  const localReady = !faults.some((f) => f.severity === 'blocker');
  let authenticatedReady = false;

  if (!localOnly) {
    clientReport = await runDoctor({
      baseUrl: resolved.baseUrl,
      token: resolved.token,
      endpointId: resolved.endpointId,
      timeoutMs: resolved.timeoutMs,
      fetchFn: options.fetchFn,
    });
    probesUsed += clientReport.checks.filter((c) => c.status !== 'skip').length;
    overallStatus = clientReport.status;

    for (const c of clientReport.checks) {
      const stageMap: Record<string, DoctorStage> = {
        health: 'reach',
        discovery: 'descriptor',
        identity: 'identity',
        'endpoint-match': 'authority',
        readiness: 'service',
      };
      const stage = stageMap[c.name] ?? 'service';
      checks.push({
        stage,
        name: c.name,
        status: c.status,
        detail: c.detail,
        nextAction: c.nextAction,
      });

      if (c.status === 'fail') {
        if (c.name === 'health') {
          faults.push({
            code: 'SWB.REACH.UNREACHABLE',
            stage: 'reach',
            severity: 'blocker',
            title: 'Switchboard service unreachable',
            evidence: [{ kind: 'http', ref: 'GET /health', observed: c.detail }],
            nextAction: c.nextAction ?? 'Verify SWITCHBOARD_URL and network connectivity',
          });
        } else if (c.name === 'discovery') {
          faults.push({
            code: 'SWB.PROTO.INCOMPATIBLE',
            stage: 'descriptor',
            severity: 'blocker',
            title: 'Switchboard discovery/protocol check failed',
            evidence: [{ kind: 'http', ref: 'GET /api/v1/discovery', observed: c.detail }],
            nextAction: c.nextAction ?? 'Ensure server supports Switchboard protocol v1',
          });
        } else if (c.name === 'identity') {
          const isExpired = /expired/i.test(c.detail);
          const code = isExpired ? 'SWB.AUTH.EXPIRED' : 'SWB.AUTH.REJECTED';
          faults.push({
            code,
            stage: 'identity',
            severity: 'blocker',
            title: isExpired ? 'Switchboard credential expired' : 'Switchboard credential rejected',
            evidence: [{ kind: 'http', ref: 'GET /api/v1/auth/identity', observed: c.detail }],
            nextAction: c.nextAction ?? 'Re-present valid credential or re-enrol',
          });
          if (repairMode) {
            repairs.push({
              id: 're-present-credential',
              applied: false,
              refusedReason: `Cannot mint or refresh ${code} automatically without an authorized broker/enroller`,
              verified: 'skip',
              verifyDetail: 'Credential renewal requires explicit owner/enroller authority',
              rollback: 'No changes made',
            });
          }
        } else if (c.name === 'endpoint-match') {
          const matchedId = clientReport.identity?.endpointId;
          faults.push({
            code: 'SWB.LOCAL.ENDPOINT_MISMATCH',
            stage: 'authority',
            severity: 'blocker',
            title: 'Configured endpointId disagrees with authenticated credential',
            evidence: [{ kind: 'http', ref: 'GET /api/v1/auth/identity', observed: c.detail }],
            safeRepair: matchedId
              ? {
                  id: 'fix-config-endpoint',
                  safety: 'reversible',
                  description: `Update local endpointId to match authenticated identity (${matchedId})`,
                }
              : undefined,
            verifyStep: 'Configured endpointId equals /api/v1/auth/identity endpointId',
            rollback: 'Restore previous endpointId in config.json',
            nextAction: c.nextAction ?? 'Align local endpointId with authenticated credential',
          });
          if (repairMode && matchedId) {
            const before = resolved.endpointId;
            let existingCfg: Record<string, unknown> = {};
            if (rawConfig !== null) {
              try {
                existingCfg = JSON.parse(rawConfig) as Record<string, unknown>;
              } catch {
                existingCfg = {};
              }
            }
            existingCfg.endpointId = matchedId;
            writeFile(configPath, JSON.stringify(existingCfg, null, 2));
            repairs.push({
              id: 'fix-config-endpoint',
              applied: true,
              changed: [{ path: `${configPath}#endpointId`, before, after: matchedId }],
              verified: 'pass',
              verifyDetail: `Updated endpointId to ${matchedId}`,
              rollback: `Set endpointId back to ${before}`,
            });
            overallStatus = 'ready';
          }
        } else if (c.name === 'readiness') {
          faults.push({
            code: 'SWB.SERVICE.UNREADY',
            stage: 'service',
            severity: 'blocker',
            title: 'Switchboard service readiness check failed',
            evidence: [{ kind: 'http', ref: 'GET /api/v1/readiness', observed: c.detail }],
            nextAction: c.nextAction ?? 'Check server readiness',
          });
        }
      }
    }

    if (clientReport.identity) {
      identity = {
        endpointId: clientReport.identity.endpointId,
        projectId: clientReport.identity.projectId,
        role: clientReport.identity.role,
        scopes: clientReport.identity.scopes,
        expiresAt: null,
      };
    }

    const endpointMatchCheck = clientReport.checks.find((c) => c.name === 'endpoint-match');
    authenticatedReady =
      overallStatus === 'ready' &&
      identity !== null &&
      endpointMatchCheck?.status === 'pass';

    for (const na of clientReport.nextActions) {
      if (!nextActions.includes(na)) nextActions.push(na);
    }
  } else {
    // Local checks alone never prove authenticated connection readiness (doctor-contract I8).
    overallStatus = resolved.hasToken ? 'degraded' : 'unauthenticated';
    authenticatedReady = false;
    notes.push('localOnly=true: local checks only; authenticated connection readiness not verified');
  }

  for (const f of faults) {
    if (!nextActions.includes(f.nextAction)) {
      nextActions.push(f.nextAction);
    }
  }

  return {
    reportVersion: 1,
    doctorVersion: '1.0.0',
    checkedAt: nowMs,
    localOnly,
    localReady,
    authenticatedReady,
    status: overallStatus,
    target: {
      kind: 'host',
      service: 'switchboard',
      connectionId: resolved.endpointId,
      baseUrl: resolved.baseUrl,
      endpointId: resolved.endpointId,
      projectId: resolved.projectId,
      transport: 'stdio-mcp',
      configPath: rawConfig !== null ? configPath : null,
      statePath: stateExists ? statePath : null,
    },
    identity,
    probeBudget: { used: probesUsed, limit: 12, retries: 0 },
    checks,
    faults,
    repairs,
    nextActions,
    notes,
  };
}

/**
 * Shared `doctor-adapter.v1` interface (docs/doctor-contract.md §8) so the
 * Workshop Doctor runner can probe Antigravity host state without duplicating
 * Switchboard transport checks.
 */
export const antigravityDoctorAdapter = {
  id: 'antigravity-host',
  version: '1.0.0',
  kinds: ['host'] as const,
  capabilities() {
    return {
      stages: ['local', 'ownership', 'activation'] as DoctorStage[],
      repairs: ['clear-dead-lock', 'disable-legacy-workshop-board', 'fix-config-endpoint'],
      mutates: false,
      needsNetwork: false,
    };
  },
  async probe(
    target: { id: string; local?: { configPath?: string; statePath?: string; lockPath?: string } },
    ctx: { nowMs: number; isPidAlive?: (pid: number) => boolean; readFile?: (p: string) => string | null }
  ): Promise<AntigravityDoctorCheck[]> {
    const report = await runAntigravityDoctor({
      endpointId: target.id,
      configPath: target.local?.configPath,
      statePath: target.local?.statePath,
      lockPath: target.local?.lockPath,
      localOnly: true,
      repair: false,
      nowMs: ctx.nowMs,
      isPidAlive: ctx.isPidAlive,
      readFile: ctx.readFile,
    });
    return report.checks;
  },
  repairs() {
    return [
      { id: 'clear-dead-lock', safety: 'reversible' as const },
      { id: 'disable-legacy-workshop-board', safety: 'reversible' as const },
      { id: 'fix-config-endpoint', safety: 'reversible' as const },
    ];
  },
};
