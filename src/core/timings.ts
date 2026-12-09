import type { EndpointState } from './types.js';

export interface TimingConfig {
  urgentSyncMs: number;
  normalLingerMs: number;
  activeInboxCadenceMs: number;
  awaitingResponseCadenceMs: number;
  quietCadenceMs: number;
  idleCadenceMs: number;
  heartbeatIntervalMs: number;
  /**
   * Presence older than this is treated as stale (non-assignable).
   * ALPHA-002: raised from 180s to 900s so a healthy idle agent following
   * the server's own backoff advice (idle cadence 180s, multiplied up to
   * 540s by the budget governor) is never declared stale between its own
   * recommended syncs, while a crashed agent still leaves the assignable
   * pool within 15 minutes.
   */
  stalePresenceThresholdMs: number;
  minRetryMs: number;
  maxRetryMs: number;
}

export const DEFAULT_TIMINGS: TimingConfig = {
  urgentSyncMs: 500, // Immediate/flush
  normalLingerMs: 3000, // 3s batch linger
  activeInboxCadenceMs: 30000, // 30s
  awaitingResponseCadenceMs: 10000, // 10s
  quietCadenceMs: 60000, // 60s
  idleCadenceMs: 180000, // 180s (120-300s)
  heartbeatIntervalMs: 60000, // 60s piggyback
  // ALPHA-002: 900s — beyond the worst-case advised sync gap (idle 180s x
  // budget multiplier 3.0 = 540s) plus transport margins; 3 missed 60s
  // heartbeats was too tight against the server's own backoff advice.
  stalePresenceThresholdMs: 900_000,
  minRetryMs: 2000, // 2s
  maxRetryMs: 120000, // 120s
};

/**
 * Calculates recommended next sync interval based on endpoint state and recent activity
 */
export function calculateRecommendedNextSync(params: {
  endpointState?: EndpointState;
  hasUrgentActivity?: boolean;
  hasUnreadMessages?: boolean;
  isAwaitingResponse?: boolean;
  awaitingResponseStartMs?: number;
  now?: number;
  config?: TimingConfig;
}): number {
  const config = params.config ?? DEFAULT_TIMINGS;
  const now = params.now ?? Date.now();

  if (params.hasUrgentActivity) {
    return config.urgentSyncMs;
  }

  if (params.isAwaitingResponse || params.endpointState === 'waiting') {
    const elapsedAwaiting = params.awaitingResponseStartMs !== undefined
      ? now - params.awaitingResponseStartMs : Infinity;
    // SPEC: 10 seconds, limited to 2 minutes then normal
    if (elapsedAwaiting < 120000) {
      return config.awaitingResponseCadenceMs;
    }
  }

  if (params.hasUnreadMessages || params.endpointState === 'busy') {
    return config.activeInboxCadenceMs;
  }

  if (params.endpointState === 'waiting') {
    return config.activeInboxCadenceMs;
  }

  if (params.endpointState === 'available') {
    return config.activeInboxCadenceMs;
  }

  if (params.endpointState === 'stale' || params.endpointState === 'offline') {
    return config.idleCadenceMs;
  }

  return config.quietCadenceMs;
}

/**
 * Exponential backoff with full jitter:
 * sleep = uniform_random(0, min(maxRetry, minRetry * 2^attempt))
 */
export function calculateExponentialBackoffWithJitter(
  attempt: number,
  config: TimingConfig = DEFAULT_TIMINGS
): number {
  const cap = config.maxRetryMs;
  const base = config.minRetryMs;
  const exponential = Math.min(cap, base * Math.pow(2, attempt));
  // Full jitter: uniformly distributed between base / 2 and exponential
  const halfBase = Math.floor(base / 2);
  return halfBase + Math.floor(Math.random() * (exponential - halfBase + 1));
}

/**
 * Determines whether an endpoint presence is stale based on last heartbeat
 */
export function isPresenceStale(
  lastHeartbeatAt: number,
  now: number = Date.now(),
  thresholdMs: number = DEFAULT_TIMINGS.stalePresenceThresholdMs
): boolean {
  return now - lastHeartbeatAt > thresholdMs;
}
