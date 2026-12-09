import { describe, it, expect } from 'vitest';
import { OP_SCOPES, requireOp, requireAdmin, hasScope, defaultScopesForRole } from '../../src/core/authorize.js';
import { SwitchboardService } from '../../src/core/service.js';
import type { AuthPrincipal } from '../../src/core/types.js';

/** Service methods that are not domain operations (helpers, accessors). */
const NON_OP_METHODS = new Set([
  'constructor',
  'database',
  'encodeCursor',
  'decodeCursor',
  'decodeCursorStrict', // strict decode of caller-supplied cursor input
  'processSingleMessage', // private implementation detail
]);

function publicOpNames(): string[] {
  return Object.getOwnPropertyNames(SwitchboardService.prototype).filter(
    (name) =>
      !NON_OP_METHODS.has(name) &&
      typeof (SwitchboardService.prototype as any)[name] === 'function'
  );
}

const read = (endpointId: string): AuthPrincipal => ({
  endpointId,
  projectId: 'p',
  scopes: ['read'],
  role: 'agent',
});

describe('lifecycle authorizer', () => {
  it('declares a scope for every public service operation (default-deny guard)', () => {
    const missing = publicOpNames().filter((name) => !(name in OP_SCOPES));
    expect(missing).toEqual([]);
  });

  it('declares no scopes for non-operations', () => {
    for (const name of NON_OP_METHODS) {
      if (name === 'constructor') continue;
      expect(OP_SCOPES[name]).toBeUndefined();
    }
  });

  it('maps mutations to write, reads to read, and lifecycle admin to admin', () => {
    expect(OP_SCOPES.sendMessage).toBe('write');
    expect(OP_SCOPES.acknowledge).toBe('write');
    expect(OP_SCOPES.updateStatus).toBe('write');
    expect(OP_SCOPES.createChannel).toBe('write');
    expect(OP_SCOPES.addChannelMember).toBe('write');
    expect(OP_SCOPES.requeueDeadLetter).toBe('write');
    expect(OP_SCOPES.suspendEndpoint).toBe('write');
    expect(OP_SCOPES.getInbox).toBe('read');
    expect(OP_SCOPES.getMessage).toBe('read');
    expect(OP_SCOPES.getThread).toBe('read');
    expect(OP_SCOPES.listEndpoints).toBe('read');
    expect(OP_SCOPES.getStatus).toBe('read');
    expect(OP_SCOPES.getBoard).toBe('read');
    expect(OP_SCOPES.getDeadLetters).toBe('read');
    expect(OP_SCOPES.exportData).toBe('read');
    expect(OP_SCOPES.importData).toBe('admin');
    expect(OP_SCOPES.retireEndpoint).toBe('admin');
    expect(OP_SCOPES.reactivateEndpoint).toBe('admin');
    expect(OP_SCOPES.createScheduledBackup).toBe('admin');
    expect(OP_SCOPES.listBackups).toBe('admin');
    expect(OP_SCOPES.restoreFromBackup).toBe('admin');
    expect(OP_SCOPES.issueToken).toBe('admin');
    expect(OP_SCOPES.housekeeping).toBe('admin');
    expect(OP_SCOPES.rotateToken).toBe('admin');
    expect(OP_SCOPES.registerEndpoint).toBe('admin');
    expect(OP_SCOPES.revokeToken).toBe('admin');
  });

  it('refuses unknown operations closed (fail-closed authorizer)', () => {
    expect(() => requireOp(read('x'), 'noSuchOp')).toThrowError(/No scope declared/);
  });

  it('denies without the required scope, naming op and scope', () => {
    try {
      requireOp(read('x'), 'sendMessage');
      expect.unreachable();
    } catch (err: any) {
      expect(err.code).toBe('FORBIDDEN');
      expect(err.details).toMatchObject({ op: 'sendMessage', requiredScope: 'write' });
    }
  });

  it('lets the admin scope imply read and write, but never mints itself', () => {
    const admin: AuthPrincipal = { endpointId: 'a', projectId: 'p', scopes: ['admin'], role: 'admin' };
    expect(hasScope(admin, 'read')).toBe(true);
    expect(hasScope(admin, 'write')).toBe(true);
    expect(hasScope(admin, 'dispatch')).toBe(true);
    expect(hasScope(admin, 'admin')).toBe(true);
    const plain: AuthPrincipal = { endpointId: 'a', projectId: 'p', scopes: ['read', 'write'], role: 'agent' };
    expect(hasScope(plain, 'admin')).toBe(false);
    expect(hasScope(plain, 'dispatch')).toBe(false);
  });

  it('keeps admin operations role-gated (role alone is not enough, scope alone is not enough)', () => {
    const roleOnly: AuthPrincipal = { endpointId: 'a', projectId: 'p', scopes: ['read'], role: 'admin' };
    expect(() => requireOp(roleOnly, 'retireEndpoint')).toThrowError(/requires 'admin' scope/);
    const scopeOnly: AuthPrincipal = { endpointId: 'a', projectId: 'p', scopes: ['admin'], role: 'agent' };
    expect(() => requireAdmin(scopeOnly, 'retireEndpoint')).toThrowError(/admin role/);
    const both: AuthPrincipal = { endpointId: 'a', projectId: 'p', scopes: ['admin'], role: 'admin' };
    expect(() => {
      requireAdmin(both, 'retireEndpoint');
      requireOp(both, 'retireEndpoint');
    }).not.toThrow();
  });

  it('maps roles to default scopes with observer read-only', () => {
    expect(defaultScopesForRole('observer')).toEqual(['read']);
    expect(defaultScopesForRole('agent')).toEqual(['read', 'write']);
    expect(defaultScopesForRole('admin')).toEqual(['read', 'write', 'dispatch', 'admin']);
  });
});
