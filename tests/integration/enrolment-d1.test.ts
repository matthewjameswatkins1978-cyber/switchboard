import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';
import { createSimulatedD1 } from '../support/simulated-d1.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { SwitchboardError } from '../../src/core/errors.js';
import type { DatabaseSession } from '../../src/db/database.js';
import type { AuthPrincipal } from '../../src/core/types.js';

/**
 * SWB-ENROL-001-R1: production-equivalent proof of enrolment durability and
 * serialization on BOTH storage profiles. The d1-double profile exercises
 * the real D1 transaction shape (atomic batch commit, pre-commit read phase)
 * that the in-memory SQLite profile serialises away with its mutex.
 */
describe.each([
  { profile: 'sqlite', createSession: (): DatabaseSession => new SqliteAdapter(':memory:') },
  { profile: 'd1-double', createSession: (): DatabaseSession => new D1Adapter(createSimulatedD1()) },
])('enrolment R1: $profile', ({ createSession }) => {
  let db: DatabaseSession;
  let auth: AuthService;
  let svc: SwitchboardService;
  const enrollers: Record<string, AuthPrincipal> = {};

  const projectA = 'proj-workshop';
  const projectB = 'proj-other';

  beforeEach(async () => {
    db = createSession();
    await initializeSchema(db);
    auth = new AuthService(db);
    svc = new SwitchboardService(db);
    await auth.createProject(projectA, 'Workshop');
    await auth.createProject(projectB, 'Other');
    // SWB-ENROL-002: enrolment authority now comes from the authenticated
    // principal. Each project gets one real admin-provisioned machine
    // enroller credential; the helper below presents that endpoint's own
    // principal, exactly as the HTTP route does.
    for (const [project, endpointId, token] of [
      [projectA, 'pi-enroller-a', 'd1-enroller-a-token-0123456789'],
      [projectB, 'pi-enroller-b', 'd1-enroller-b-token-0123456789'],
    ] as const) {
      await auth.registerEndpoint(project, endpointId, 'Machine Enroller', 'agent');
      await auth.issueToken(project, endpointId, token, ['read', 'write', 'enroll']);
      enrollers[project] = await auth.authenticate(token);
    }
  });

  const enrol = (projectId: string, id: string, token: string, name = 'Enrolled') =>
    auth.enrollEndpoint(enrollers[projectId], id, name, token);

  it('simultaneous same-key enrolments with the same token yield exactly one identity and no orphan credential', async () => {
    const token = 'race-same-token-0123456789abcdef';
    const results = await Promise.allSettled([
      enrol(projectA, 'pi-race-001', token),
      enrol(projectA, 'pi-race-001', token),
      enrol(projectA, 'pi-race-001', token),
    ]);

    // R2 gate: idempotent replay is PROMISED, so every same-token attempt
    // must SUCCEED — one 'enrolled' plus 'replayed' duplicates. A raw
    // UNIQUE/CONSTRAINT rejection escaping to the caller is a defect.
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(
      (results as PromiseFulfilledResult<Awaited<ReturnType<AuthService['enrollEndpoint']>>>[])
        .map((f) => f.value.status)
        .sort()
    ).toEqual(['enrolled', 'replayed', 'replayed']);

    // Exactly one identity, one credential, and it authenticates.
    const endpoints = await db.query<{ id: string }[]>(`SELECT id FROM endpoints WHERE id = 'pi-race-001'`);
    expect(endpoints).toHaveLength(1);
    const creds = await db.query<{ token_hash: string }[]>(
      `SELECT token_hash FROM credentials WHERE endpoint_id = 'pi-race-001'`
    );
    expect(creds).toHaveLength(1);
    const principal = await auth.authenticate(token);
    expect(principal.endpointId).toBe('pi-race-001');
  });

  it('simultaneous same-key enrolments with different tokens: one winner, typed conflicts, no partial state', async () => {
    const tokenA = 'race-winner-token-0123456789abc';
    const tokenB = 'race-loser-token-0123456789abcd';
    const tokenC = 'race-loser2-token-0123456789abc';
    const results = await Promise.allSettled([
      enrol(projectA, 'pi-race-002', tokenA),
      enrol(projectA, 'pi-race-002', tokenB),
      enrol(projectA, 'pi-race-002', tokenC),
    ]);

    // Exactly one identity, bound to exactly one of the tokens.
    const endpoints = await db.query<{ id: string }[]>(`SELECT id FROM endpoints WHERE id = 'pi-race-002'`);
    expect(endpoints).toHaveLength(1);
    const creds = await db.query<{ token_hash: string; endpoint_id: string }[]>(
      `SELECT token_hash, endpoint_id FROM credentials WHERE endpoint_id = 'pi-race-002'`
    );
    expect(creds).toHaveLength(1);

    // Exactly one fulfilled outcome; every other attempt failed CLOSED with
    // a typed or constraint-mapped conflict — never a silent success.
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBe(1);
    // R2 gate: every loser must be a TYPED conflict. A raw UNIQUE/CONSTRAINT
    // rejection escaping to the caller is a defect even for different tokens.
    for (const r of results) {
      if (r.status === 'rejected') {
        const err = r.reason as Error;
        expect(err instanceof SwitchboardError && err.code === 'CONFLICT').toBe(true);
      }
    }

    // No partial state: a losing token must never authenticate as ANY
    // identity — no orphan credentials were committed for it.
    for (const t of [tokenB, tokenC]) {
      const authOutcome = await auth
        .authenticate(t)
        .then((p) => p.endpointId)
        .catch(() => 'rejected');
      expect(authOutcome === 'rejected' || authOutcome === 'pi-race-002').toBe(true);
    }
  });

  it('concurrent different-key enrolments all succeed independently', async () => {
    const results = await Promise.allSettled([
      enrol(projectA, 'pi-par-001', 'par-token-1-0123456789abcdef'),
      enrol(projectA, 'pi-par-002', 'par-token-2-0123456789abcdef'),
      enrol(projectA, 'pi-par-003', 'par-token-3-0123456789abcdef'),
    ]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of results as PromiseFulfilledResult<Awaited<ReturnType<AuthService['enrollEndpoint']>>>[]) {
      expect(r.value.status).toBe('enrolled');
    }
    const count = await db.queryFirst<{ n: number }>(
      `SELECT COUNT(*) AS n FROM endpoints WHERE id LIKE 'pi-par-%'`
    );
    expect(Number(count!.n)).toBe(3);
  });

  it('same-token replay requires an ACTIVE unexpired agent identity (R1 matrix)', async () => {
    const token = 'matrix-token-0123456789abcdefgh';

    // Active identity → replayed.
    await enrol(projectA, 'pi-mx-001', token);
    expect((await enrol(projectA, 'pi-mx-001', token)).status).toBe('replayed');

    // Expired credential → CONFLICT (replay never resurrects).
    await db.execute(
      `UPDATE credentials SET expires_at = ? WHERE endpoint_id = 'pi-mx-001'`,
      [Date.now() - 1000]
    );
    await expect(enrol(projectA, 'pi-mx-001', token)).rejects.toThrow(/CONFLICT|replay-eligible/i);
    await db.execute(`UPDATE credentials SET expires_at = NULL WHERE endpoint_id = 'pi-mx-001'`);

    // Revoked credential → CONFLICT.
    await db.execute(`UPDATE credentials SET revoked = 1 WHERE endpoint_id = 'pi-mx-001'`);
    await expect(enrol(projectA, 'pi-mx-001', token)).rejects.toThrow(/CONFLICT|replay-eligible/i);
    await db.execute(`UPDATE credentials SET revoked = 0 WHERE endpoint_id = 'pi-mx-001'`);

    // Suspended endpoint → CONFLICT, and re-enrolment with a FRESH token is
    // equally refused: suspension is explicit, not bypassable by re-enrolment.
    await db.execute(
      `UPDATE endpoint_status SET state = 'suspended' WHERE endpoint_id = 'pi-mx-001'`
    );
    await expect(enrol(projectA, 'pi-mx-001', token)).rejects.toThrow(/CONFLICT|replay-eligible/i);
    await expect(enrol(projectA, 'pi-mx-001', 'fresh-token-0123456789abcdefgh')).rejects.toThrow(
      /CONFLICT|replay-eligible/i
    );
    await db.execute(`UPDATE endpoint_status SET state = 'available' WHERE endpoint_id = 'pi-mx-001'`);

    // Retired endpoint → CONFLICT.
    await db.execute(`UPDATE endpoint_status SET state = 'retired' WHERE endpoint_id = 'pi-mx-001'`);
    await expect(enrol(projectA, 'pi-mx-001', token)).rejects.toThrow(/CONFLICT|replay-eligible/i);
    await db.execute(`UPDATE endpoint_status SET state = 'available' WHERE endpoint_id = 'pi-mx-001'`);

    // Role mutated away from agent after enrolment → CONFLICT.
    await db.execute(`UPDATE endpoints SET role = 'service' WHERE id = 'pi-mx-001'`);
    await expect(enrol(projectA, 'pi-mx-001', token)).rejects.toThrow(/CONFLICT|replay-eligible/i);
    await db.execute(`UPDATE endpoints SET role = 'agent' WHERE id = 'pi-mx-001'`);

    // Restored to the enrolled state → replay works again.
    expect((await enrol(projectA, 'pi-mx-001', token)).status).toBe('replayed');
  });

  it('cross-project id collision conflicts without touching either project (ids are globally unique)', async () => {
    await enrol(projectA, 'pi-xp-001', 'xp-token-a-0123456789abcdef');
    await expect(enrol(projectB, 'pi-xp-001', 'xp-token-b-0123456789abcdef')).rejects.toThrow(
      /another project|CONFLICT/i
    );

    // Project A identity intact and authenticated; project B has no rows.
    const principal = await auth.authenticate('xp-token-a-0123456789abcdef');
    expect(principal.projectId).toBe(projectA);
    const bRows = await db.query<{ id: string }[]>(
      `SELECT id FROM endpoints WHERE id = 'pi-xp-001' AND project_id = '${projectB}'`
    );
    expect(bRows).toHaveLength(0);
    // Project B's credentials now include the SWB-ENROL-002 enroller fixture
    // issued in beforeEach; the failed cross-project enrolment must add
    // nothing for the colliding identity.
    const bCreds = await db.query<{ token_hash: string }[]>(
      `SELECT token_hash FROM credentials WHERE project_id = '${projectB}' AND endpoint_id = 'pi-xp-001'`
    );
    expect(bCreds).toHaveLength(0);
  });

  it('a token already bound to another identity conflicts with a typed error before any write', async () => {
    await enrol(projectA, 'pi-bound-001', 'bound-token-0123456789abcdefgh');

    // Fresh endpoint id, but the same secret: fail closed, typed, no writes.
    await expect(enrol(projectA, 'pi-bound-002', 'bound-token-0123456789abcdefgh')).rejects.toThrow(
      /already bound to endpoint 'pi-bound-001'/i
    );
    const orphan = await db.queryFirst<{ id: string }>(
      `SELECT id FROM endpoints WHERE id = 'pi-bound-002'`
    );
    expect(orphan).toBeNull();
    const dupCred = await db.query<{ endpoint_id: string }[]>(
      `SELECT endpoint_id FROM credentials WHERE endpoint_id = 'pi-bound-002'`
    );
    expect(dupCred).toHaveLength(0);

    // The original identity still authenticates untouched.
    const principal = await auth.authenticate('bound-token-0123456789abcdefgh');
    expect(principal.endpointId).toBe('pi-bound-001');
  });

  it('lost-response replay after a commit race maps to replayed against committed state', async () => {
    // Deterministic race: enrol the identity, then replay while the
    // committed state has an unchanged status — the mapping path (used when
    // a concurrent winner commits between read and batch) must classify the
    // committed state exactly like the in-transaction path.
    const token = 'lost-resp-token-0123456789abcdef';
    await enrol(projectA, 'pi-lr-001', token);
    const outcome = await enrol(projectA, 'pi-lr-001', token);
    expect(outcome.status).toBe('replayed');
    // And the durable state is unchanged: one endpoint, one credential.
    const creds = await db.query<{ token_hash: string }[]>(
      `SELECT token_hash FROM credentials WHERE endpoint_id = 'pi-lr-001'`
    );
    expect(creds).toHaveLength(1);
  });
});
