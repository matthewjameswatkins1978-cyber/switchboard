/**
 * Antigravity host capability descriptor.
 *
 * Truthfully distinguishes what Antigravity supports natively (MCP stdio/HTTP,
 * independent identities, and deterministic lifecycle hooks during an active
 * session) from what it does NOT support (background OS-level waking of a
 * closed session or external steer() interrupts).
 */

export interface AntigravityCapabilities {
  harness: 'antigravity';
  transports: readonly ('stdio-mcp' | 'http-sync')[];
  wake: boolean;
  steerStop: boolean;
  checkpointSync: boolean;
  manualSyncOnly: boolean;
  supportedHooks: readonly ('SessionStart' | 'PreInvocation' | 'Stop')[];
  supportsPluginBundle: boolean;
  supportsIndependentIdentities: boolean;
}

export function getAntigravityCapabilities(): AntigravityCapabilities {
  return {
    harness: 'antigravity',
    transports: ['stdio-mcp', 'http-sync'],
    // Antigravity cannot be woken externally when a session is closed/inactive.
    wake: false,
    steerStop: false,
    // Deterministic zero-LLM lifecycle hooks sync at session start / turn start.
    checkpointSync: true,
    manualSyncOnly: true,
    supportedHooks: ['SessionStart', 'PreInvocation', 'Stop'],
    supportsPluginBundle: true,
    supportsIndependentIdentities: true,
  };
}
