import type { AuthPrincipal } from './types.js';
import { SwitchboardError } from './errors.js';

/**
 * Canonical capability scopes. Attached to credentials at issuance and
 * enforced server-side on every domain operation.
 *
 * - read:     presence, jobs, receipts, board and message reads (inbox,
 *             message, thread, endpoints, status, board, export)
 * - write:    state-changing calls (send, ack, status update, channels,
 *             import-side sync sections, suspend/self operations, rotate)
 * - dispatch: reserved for future agent-dispatch operations (no server op
 *             requires it yet; declared so new ops choose explicitly)
 * - enroll:   machine-enroller authority (SWB-ENROL-001): may create NEW
 *             agent endpoints in its own project with fixed [read, write]
 *             scopes. Never implies admin and grants no access to existing
 *             identities.
 *             requires it yet; declared so new ops choose explicitly)
 * - admin:    reserved marker for administrative scope; the admin ROLE
 *             remains the gate for admin operations (compatibility: existing
 *             admin credentials carry read+write)
 */
export const SCOPES = ['read', 'write', 'dispatch', 'admin', 'enroll'] as const;
export type Scope = (typeof SCOPES)[number];

/**
 * Single declaration table: every SwitchboardService public domain
 * operation names its required scope here. Both the HTTP layer and the MCP
 * layer funnel through the service methods, so this table — enforced in
 * exactly one place (requireOp) — is the single authorizer. SPEC forbids
 * competing permission implementations; add the op here, not in a route.
 */
export const OP_SCOPES: Record<string, Scope> = {
  // sync is composite: the call itself needs at least read (inbound), while
  // each outgoing/ack/status section enforces write per item inside sync().
  sync: 'read',
  // Mutations (write)
  sendMessage: 'write',
  acknowledge: 'write',
  updateStatus: 'write',
  createChannel: 'write',
  addChannelMember: 'write',
  requeueDeadLetter: 'write',
  suspendEndpoint: 'write',
  // Reads (read)
  getInbox: 'read',
  getMessage: 'read',
  getThread: 'read',
  listEndpoints: 'read',
  getStatus: 'read',
  getBoard: 'read',
  getDeadLetters: 'read',
  exportData: 'read',
  // Admin (role-gated; scope documents intent)
  importData: 'admin',
  retireEndpoint: 'admin',
  reactivateEndpoint: 'admin',
  createScheduledBackup: 'admin',
  listBackups: 'admin',
  restoreFromBackup: 'admin',
  // Non-service operations governed by the same table: credential issuance,
  // rotation across endpoints, registration, and housekeeping bypass service
  // methods, so their routes enforce these declarations directly instead of
  // growing a second implementation. Self-service rotation (renewing the
  // presented credential within its own scopes) is credential-bound rather
  // than scope-bound and does not consult this entry.
  issueToken: 'admin',
  housekeeping: 'admin',
  rotateToken: 'admin',
  registerEndpoint: 'admin',
  // Machine enroller (SWB-ENROL-001): creates NEW agent identities in the
  // caller's own project with fixed [read, write] scopes. Deliberately not
  // admin: the enroller can never touch existing identities, mint admin
  // scopes, or cross projects.
  enrollAgent: 'enroll',
  // Reserved declaration, not an enforced gate: revokeToken takes no
  // principal and has no transport exposure (no route or MCP tool calls
  // it), so there is no call site to gate. Any future exposure MUST call
  // requireOp(principal, 'revokeToken'); the table alone cannot enforce
  // call sites, only declare the intended scope.
  revokeToken: 'admin',
};

/** Role to default-scope mapping for newly issued credentials. */
export function defaultScopesForRole(role: AuthPrincipal['role']): Scope[] {
  if (role === 'observer') return ['read'];
  if (role === 'admin') return ['read', 'write', 'dispatch', 'admin'];
  return ['read', 'write'];
}

export function hasScope(principal: AuthPrincipal, scope: Scope): boolean {
  if (principal.scopes.includes(scope)) return true;
  // The admin scope implies every other scope; 'dispatch' and 'admin'
  // themselves are granted only by explicit issue, never by implication.
  if (scope !== 'admin' && principal.scopes.includes('admin')) return true;
  return false;
}

/** Enforce the declared scope for a domain operation. Throws FORBIDDEN. */
export function requireScope(principal: AuthPrincipal, scope: Scope, op: string): void {
  if (!hasScope(principal, scope)) {
    throw new SwitchboardError(
      'FORBIDDEN',
      `Operation '${op}' requires '${scope}' scope`,
      { details: { op, requiredScope: scope, scopes: principal.scopes } }
    );
  }
}

/** Enforce the operation's declared scope from OP_SCOPES. Throws FORBIDDEN. */
export function requireOp(principal: AuthPrincipal, op: string): void {
  const scope = OP_SCOPES[op];
  if (!scope) {
    throw new SwitchboardError(
      'INTERNAL_ERROR',
      `No scope declared for operation '${op}'`
    );
  }
  requireScope(principal, scope, op);
}

/** Admin operations remain role-gated (compatibility with issued credentials). */
export function requireAdmin(principal: AuthPrincipal, op: string): void {
  if (principal.role !== 'admin') {
    throw new SwitchboardError(
      'FORBIDDEN',
      `Operation '${op}' requires admin role`
    );
  }
  // Role alone never authorises: admin operations additionally require the
  // explicitly issued 'admin' scope. A narrowed read-only admin credential
  // must not mint tokens, retire, reactivate, restore or reconfigure.
  requireScope(principal, 'admin', op);
}
