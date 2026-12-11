import { SwitchboardPlug } from '../../plug/switchboard-plug.js';
import {
  handlePreInvocation,
  handleSessionStart,
  handleStop,
  type HookCommonInput,
  type PreInvocationInput,
  type StopInput,
} from './hooks.js';

/**
 * CLI entrypoint for Antigravity native lifecycle hooks (`hooks.json`).
 * Reads camelCase protojson from stdin, dispatches the requested event,
 * writes strict protojson to stdout, and fails open on unexpected errors.
 */
export async function runHookCli(
  eventArg?: string,
  stdinText?: string,
  plugOverride?: SwitchboardPlug
): Promise<string> {
  const rawInput = stdinText ?? (await readAllStdin());
  let parsed: Record<string, unknown> = {};
  if (rawInput.trim().length > 0) {
    try {
      parsed = JSON.parse(rawInput) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  const eventName = eventArg || (typeof parsed.hookEventName === 'string' ? parsed.hookEventName : '');
  const plug = plugOverride ?? new SwitchboardPlug();

  try {
    if (eventName === 'SessionStart') {
      const res = await handleSessionStart(parsed as HookCommonInput, { plug });
      return JSON.stringify(res);
    }
    if (eventName === 'PreInvocation') {
      const res = await handlePreInvocation(parsed as PreInvocationInput, { plug });
      return JSON.stringify(res);
    }
    if (eventName === 'Stop') {
      const res = await handleStop(parsed as StopInput, { plug });
      return JSON.stringify(res);
    }
    return '{}';
  } catch {
    return '{}';
  }
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}
