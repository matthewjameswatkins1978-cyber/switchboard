import { describe, it, expect, beforeEach } from 'vitest';
import { SqliteAdapter } from '../../src/db/sqlite-adapter.js';
import { initializeSchema } from '../../src/db/schema.js';
import { AuthService } from '../../src/auth/auth-service.js';
import { SwitchboardService } from '../../src/core/service.js';
import { createSwitchboardApp } from '../../src/http/app.js';
import { DEFAULT_TIMINGS, isPresenceStale } from '../../src/core/timings.js';

/**
 * TERRORBATS final qualification for SWB-TERRORBATS-ALPHA-002 (Lucy's six
 * server findings). Same discipline as the CLOCK-IN-001 campaign: real
 * in-memory SQLite, the real HTTP app, public surfaces wherever an attacker
 * or a buggy client would act. A pass means the repaired invariant HELD.
 *
 * Qualified invariants:
 *  B1. Truthful assignability: a write-only agent is never assignable, on
 *      any surface, before or after permission changes; revoking read drops
 *      it out of the pool immediately.
 *  B2. Receiving is declared AND proven: an explicit receiving:false
 *      downgrades even a fully-scoped agent.
 *  B3. Role gate: observers/admins are never assignable regardless of scope.
 *  B4. Active work ownership survives reconnect: clock-in never downgrades
 *      busy/blocked/waiting back to available.
 *  B5. Presence economy: the stale threshold (900s) dominates the worst
 *      advised sync gap (idle 180s x budget multiplier 3.0 = 540s); healthy
 *      idle agents stay assignable, crashed agents leave the pool.
 *  B6. Clock-out economy: the outstanding-work report is bounded (cap 100)
 *      and walks only unacked rows.
 *  B7. Response-loss resilience: re-presenting the exact redeemed
 *      identity+token replays the enrolled state and mints nothing.
 *  B8. Abandoned-request recovery: a lost request token can never strand an
 *      agent; re-requesting supersedes the stale pending row.
 *  B9. Failed-redemption recovery: a conflicted redeem consumes nothing and
 *      the request stays redeemable with a fresh token.
 */
describe('TERRORBATS: SWB-TERRORBATS-ALPHA-002 qualification campaign', () => {
  let db: SqliteAdapter;
  let authService: AuthService;
  let service: SwitchboardService;
  let app: ReturnType<typeof createSwitchboardApp>;

  const projectId = 'proj-alpha2';
  const adminToken = 'alpha2-admin-token-000000001';

  beforeEach(async () => {
    db = new SqliteAdapter(':memory:');
    await initializeSchema(db);
    authService = new AuthService(db);
    service = new SwitchboardService(db);

    await authService.createProject(projectId, 'Alpha Two');
    await authService.registerEndpoint(projectId, 'admin', 'Alpha Two Admin', 'admin');
    await authService.issueToken(projectId, 'admin', adminToken, [
      'read',
      'write',
      'dispatch',
      'admin',
    ]);

    app = createSwitchboardApp({ authService, service });
  });

  async function request(
    method: string,
    path: string,
    token: string | null,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...extraHeaders,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await app.fetch(
      new Request(`http://localhost:3000${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    );
    return { status: res.status, body: (await res.json()) as any };
  }

  /** Full self-enrolment path: request -> approve -> redeem. */
  async function enrolAgent(endpointId: string, token: string) {
    const created = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId,
      name: endpointId,
    });
    expect(created.status).toBe(201);
    const decided = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
      adminToken,
      { decision: 'approve' }
    );
    expect(decided.status).toBe(200);
    const redeemed = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token,
    });
    expect(redeemed.status).toBe(201);
    return redeemed;
  }

  async function boardRecord(endpointId: string) {
    const board = await request('GET', '/api/v1/board', adminToken);
    expect(board.status).toBe(200);
    return board.body.endpoints.find((e: any) => e.endpointId === endpointId);
  }

  async function seedDeliveries(endpointId: string, unacked: number, acked: number) {
    for (let i = 0; i < unacked + acked; i++) {
      const id = `m-${endpointId}-${i}`;
      await db.execute(
        `INSERT INTO messages
         (id, sender_id, project_id, recipient_type, recipient_id, kind, subject, payload,
          payload_hash, envelope_hash, priority, created_at)
         VALUES (?, 'admin', ?, 'endpoint', ?, 'notification', 'seed', '{}', 'h', 'e', 'normal', ?)`,
        [id, projectId, endpointId, Date.now()]
      );
      await db.execute(
        `INSERT INTO message_deliveries
         (project_id, message_id, sender_id, recipient_id, sequence, status, delivered_at)
         VALUES (?, ?, 'admin', ?, ?, ?, ?)`,
        [
          projectId,
          id,
          endpointId,
          i + 1,
          i < acked ? 'ACKNOWLEDGED' : 'STORED',
          Date.now(),
        ]
      );
    }
  }

  it('B1: a write-only agent is never assignable, and read-scope changes are reflected live', async () => {
    await authService.registerEndpoint(projectId, 'write-only-agent', 'Write Only', 'agent');
    await authService.issueToken(projectId, 'write-only-agent', 'write-only-tok-00000001', ['write']);

    const clockIn = await request('POST', '/api/v1/clock-in', 'write-only-tok-00000001', {});
    expect(clockIn.status).toBe(200);
    expect(clockIn.body.state).toBe('available');
    expect(clockIn.body.receiving).toBe(false);
    expect(clockIn.body.assignable).toBe(false);

    // No surface reports it as assignable or receiving despite fresh presence.
    const record = await boardRecord('write-only-agent');
    expect(record.state).toBe('available');
    expect(record.isStale).toBe(false);
    expect(record.receiving).toBe(false);
    expect(record.assignable).toBe(false);
    const status = await request('GET', '/api/v1/endpoints/write-only-agent/status', adminToken);
    expect(status.body.assignable).toBe(false);
    expect(status.body.receiving).toBe(false);

    // Permission change AFTER clock-in: granting a read-scoped credential
    // does NOT silently flip readiness — the announcement recorded at
    // clock-in no longer matched reality, so a fresh clock-in is required.
    await authService.issueToken(projectId, 'write-only-agent', 'write-read-tok-00000001', [
      'read',
      'write',
    ]);
    const afterGrant = await boardRecord('write-only-agent');
    expect(afterGrant.receiving).toBe(false);
    expect(afterGrant.assignable).toBe(false);

    // Fresh announcement with a live read credential: assignable.
    const reclock = await request('POST', '/api/v1/clock-in', 'write-read-tok-00000001', {});
    expect(reclock.status).toBe(200);
    expect(reclock.body.receiving).toBe(true);
    expect(reclock.body.assignable).toBe(true);
    expect((await boardRecord('write-only-agent')).assignable).toBe(true);

    // Revoking every live read credential drops it out of the pool
    // immediately, on every surface, without any client action.
    await db.execute(
      `UPDATE credentials SET revoked = 1 WHERE endpoint_id = 'write-only-agent' AND scopes LIKE '%read%'`
    );
    const afterRevoke = await boardRecord('write-only-agent');
    expect(afterRevoke.receiving).toBe(false);
    expect(afterRevoke.assignable).toBe(false);
    const statusAfterRevoke = await request(
      'GET',
      '/api/v1/endpoints/write-only-agent/status',
      adminToken
    );
    expect(statusAfterRevoke.body.assignable).toBe(false);
  });

  it('B2: an explicit receiving:false downgrades even a fully-scoped agent', async () => {
    await enrolAgent('modest-agent-1', 'modest-tok-000000000001');

    const downgraded = await request('POST', '/api/v1/clock-in', 'modest-tok-000000000001', {
      receiving: false,
    });
    expect(downgraded.status).toBe(200);
    expect(downgraded.body.receiving).toBe(false);
    expect(downgraded.body.assignable).toBe(false);
    expect((await boardRecord('modest-agent-1')).assignable).toBe(false);

    // Re-announcing readiness restores it.
    const restored = await request('POST', '/api/v1/clock-in', 'modest-tok-000000000001', {});
    expect(restored.body.receiving).toBe(true);
    expect(restored.body.assignable).toBe(true);

    // Non-boolean receiving fails closed without side effects.
    const bad = await request('POST', '/api/v1/clock-in', 'modest-tok-000000000001', {
      receiving: 'yes',
    });
    expect(bad.status).toBe(400);
    expect((await boardRecord('modest-agent-1')).assignable).toBe(true);
  });

  it('B3: observers and admins are never assignable regardless of scope or freshness', async () => {
    const clockIn = await request('POST', '/api/v1/clock-in', adminToken, {});
    expect(clockIn.status).toBe(200);
    expect(clockIn.body.state).toBe('available');
    expect(clockIn.body.receiving).toBe(true); // has read scope
    expect(clockIn.body.assignable).toBe(false); // role gate
    expect((await boardRecord('admin')).assignable).toBe(false);
  });

  it('B4: reconnect preserves active work — clock-in never downgrades busy/blocked/waiting', async () => {
    await enrolAgent('worker-agent-1', 'worker-tok-00000000001');

    // 'blocked' is not a settable presence state in the schema enum (zod
    // rejects it — verified); the settable working states are busy/waiting.
    for (const workingState of ['busy', 'waiting'] as const) {
      await request('POST', '/api/v1/clock-in', 'worker-tok-00000000001', {});
      const set = await request('PUT', '/api/v1/status', 'worker-tok-00000000001', {
        state: workingState,
        description: `working on ${workingState} task`,
      });
      expect(set.status).toBe(200);

      // The connection "drops" and the agent reconnects via clock-in.
      const reconnect = await request('POST', '/api/v1/clock-in', 'worker-tok-00000000001', {});
      expect(reconnect.status).toBe(200);
      expect(reconnect.body.state).toBe(workingState);
      expect(reconnect.body.assignable).toBe(false);
      const record = await boardRecord('worker-agent-1');
      expect(record.state).toBe(workingState);
      expect(record.assignable).toBe(false);
      // Presence was refreshed by the reconnect even though state held.
      expect(Date.now() - record.lastHeartbeatAt).toBeLessThan(5_000);
    }

    // Resolving the work returns the agent to the assignable pool.
    const resolve = await request('PUT', '/api/v1/status', 'worker-tok-00000000001', {
      state: 'available',
    });
    expect(resolve.status).toBe(200);
    expect((await boardRecord('worker-agent-1')).assignable).toBe(true);
  });

  it('B5: presence economy — healthy backoff-advised idle never goes stale; crashes do', async () => {
    // Worst-case advised gap: idle cadence under the harshest budget
    // multiplier stays far inside the stale threshold.
    expect(DEFAULT_TIMINGS.idleCadenceMs).toBe(180_000);
    expect(DEFAULT_TIMINGS.stalePresenceThresholdMs).toBe(900_000);
    expect(DEFAULT_TIMINGS.idleCadenceMs * 3.0).toBeLessThan(DEFAULT_TIMINGS.stalePresenceThresholdMs);

    await enrolAgent('idle-agent-1', 'idle-tok-000000000001');
    await request('POST', '/api/v1/clock-in', 'idle-tok-000000000001', {});
    expect((await boardRecord('idle-agent-1')).assignable).toBe(true);

    // An agent that last synced 700s ago (well past the old 180s threshold,
    // inside even a 540s advised gap plus margin) is STILL assignable.
    await db.execute(
      `UPDATE endpoint_status SET last_heartbeat_at = ?, updated_at = ?
       WHERE endpoint_id = 'idle-agent-1'`,
      [Date.now() - 700_000, Date.now() - 700_000]
    );
    const healthy = await boardRecord('idle-agent-1');
    expect(healthy.isStale).toBe(false);
    expect(healthy.state).toBe('available');
    expect(healthy.assignable).toBe(true);
    expect(isPresenceStale(Date.now() - 899_000, Date.now())).toBe(false);

    // A crashed agent (silent past the threshold) leaves the pool.
    await db.execute(
      `UPDATE endpoint_status SET last_heartbeat_at = ?, updated_at = ?
       WHERE endpoint_id = 'idle-agent-1'`,
      [Date.now() - 950_000, Date.now() - 950_000]
    );
    const crashed = await boardRecord('idle-agent-1');
    expect(crashed.isStale).toBe(true);
    expect(crashed.state).toBe('stale');
    expect(crashed.assignable).toBe(false);
  });

  it('B6: clock-out report is bounded and walks only unacked rows', async () => {
    await enrolAgent('mailbox-agent-1', 'mailbox-tok-0000000001');
    await request('POST', '/api/v1/clock-in', 'mailbox-tok-0000000001', {});
    await seedDeliveries('mailbox-agent-1', 150, 25);

    const out = await request('POST', '/api/v1/clock-out', 'mailbox-tok-0000000001', {
      note: 'end of shift',
    });
    expect(out.status).toBe(200);
    // Bounded: capped at 100 (100 means "at least 100"); acknowledged rows
    // are never counted as outstanding work.
    expect(out.body.unackedDeliveries).toBe(100);

    // Local plan-derived bound (labelled): the bounded count is an index
    // search scoped to this recipient — never a full-table scan — and the
    // LIMIT 101 caps the entries it walks regardless of mailbox size.
    const plan = await db.query<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt FROM (
         SELECT 1 FROM message_deliveries
         WHERE project_id = 'proj-alpha2' AND recipient_id = 'mailbox-agent-1'
           AND status != 'ACKNOWLEDGED' LIMIT 101
       )`
    );
    expect(
      plan.some(
        (p) =>
          /SEARCH message_deliveries USING (COVERING )?INDEX idx_deliveries_(recipient_status|unacked)/.test(
            p.detail
          ) && p.detail.includes('recipient_id=?')
      )
    ).toBe(true);
    expect(plan.some((p) => p.detail.startsWith('SCAN message_deliveries'))).toBe(false);

    // Small mailbox: exact count.
    await enrolAgent('small-mail-agent', 'small-mail-tok-0000001');
    await request('POST', '/api/v1/clock-in', 'small-mail-tok-0000001', {});
    await seedDeliveries('small-mail-agent', 3, 5);
    const small = await request('POST', '/api/v1/clock-out', 'small-mail-tok-0000001', {});
    expect(small.body.unackedDeliveries).toBe(3);
  });

  it('B7: a lost redeem response replays the enrolled state and mints nothing', async () => {
    // Full inline flow so the plaintext request token stays in hand.
    const created = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId: 'lost-agent-1',
      name: 'Lost Response',
    });
    expect(created.status).toBe(201);
    const decided = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
      adminToken,
      { decision: 'approve' }
    );
    expect(decided.status).toBe(200);
    const token = 'lost-resp-tok-0000000001';
    const firstRedeem = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token,
    });
    expect(firstRedeem.status).toBe(201);
    await request('POST', '/api/v1/clock-in', token, {});
    await request('POST', '/api/v1/clock-out', token, {});

    // The first 201 response was lost in transit; the agent re-presents the
    // exact same request token + client token.
    const replay = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token,
    });
    expect(replay.status).toBe(201);
    expect(replay.body).toMatchObject({
      endpointId: 'lost-agent-1',
      projectId,
      status: 'enrolled',
      clockInRequired: true,
    });
    // The replayed state is the identity's CURRENT durable state (offline
    // after the clock-out above), not a fabricated reset.
    expect(replay.body.state).toBe('offline');

    // Nothing was minted: one endpoint, one credential, one request row.
    expect(
      await db.query(`SELECT id FROM endpoints WHERE id = 'lost-agent-1'`)
    ).toHaveLength(1);
    const creds = await db.query<{ token_hash: string }>(
      `SELECT token_hash FROM credentials WHERE endpoint_id = 'lost-agent-1'`
    );
    expect(creds).toHaveLength(1);
    expect(
      await db.query(`SELECT id FROM enrolment_requests WHERE endpoint_id = 'lost-agent-1'`)
    ).toHaveLength(1);
  });

  it('B8: a lost request token never strands an agent — re-request supersedes', async () => {
    const first = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId: 'abandoned-agent-1',
      name: 'Abandoned',
    });
    expect(first.status).toBe(201);

    // The request token was lost. Re-requesting the same identity supersedes
    // the abandoned pending row instead of stranding behind it.
    const second = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId: 'abandoned-agent-1',
      name: 'Abandoned',
    });
    expect(second.status).toBe(201);
    expect(second.body.requestToken).not.toBe(first.body.requestToken);

    // Exactly one pending row; the superseded token is dead.
    const rows = await db.query<{ status: string }>(
      `SELECT status FROM enrolment_requests WHERE endpoint_id = 'abandoned-agent-1'`
    );
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(1);
    const dead = await request('GET', '/api/v1/enrol/request', null, undefined, {
      'x-enrol-token': first.body.requestToken,
    });
    expect(dead.status).toBe(404);

    // The new token completes the full flow.
    const list = await request('GET', '/api/v1/admin/enrolment-requests', adminToken);
    const pending = list.body.requests.find(
      (r: any) => r.endpointId === 'abandoned-agent-1' && r.status === 'pending'
    );
    const decided = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${pending.id}/decide`,
      adminToken,
      { decision: 'approve' }
    );
    expect(decided.status).toBe(200);
    const redeemed = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: second.body.requestToken,
      token: 'abandoned-tok-0000000001',
    });
    expect(redeemed.status).toBe(201);

    // A DENIED request also never blocks a legitimate re-request.
    const third = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId: 'denied-then-back-agent',
      name: 'Denied Then Back',
    });
    expect(third.status).toBe(201);
    const deny = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${third.body.requestId}/decide`,
      adminToken,
      { decision: 'deny' }
    );
    expect(deny.status).toBe(200);
    const reRequest = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId: 'denied-then-back-agent',
      name: 'Denied Then Back',
    });
    expect(reRequest.status).toBe(201);
  });

  it('B9: a failed redemption consumes nothing and the request stays redeemable', async () => {
    // Bind a token to another endpoint first, so redeeming with it conflicts.
    await authService.registerEndpoint(projectId, 'other-identity', 'Other', 'agent');
    await authService.issueToken(projectId, 'other-identity', 'other-tok-0000000000001', [
      'read',
      'write',
    ]);

    const created = await request('POST', '/api/v1/enrol/request', null, {
      projectId,
      endpointId: 'conflicted-agent-1',
      name: 'Conflicted',
    });
    expect(created.status).toBe(201);
    const approved = await request(
      'POST',
      `/api/v1/admin/enrolment-requests/${created.body.requestId}/decide`,
      adminToken,
      { decision: 'approve' }
    );
    expect(approved.status).toBe(200);

    // Redemption fails on the already-bound token: typed conflict, nothing
    // consumed.
    const failed = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token: 'other-tok-0000000000001',
    });
    expect(failed.status).toBe(409);
    const stillApproved = await db.queryFirst<{ status: string; redeemed_at: number | null }>(
      `SELECT status, redeemed_at FROM enrolment_requests WHERE id = ?`,
      [created.body.requestId]
    );
    expect(stillApproved?.status).toBe('approved');
    expect(stillApproved?.redeemed_at).toBeNull();

    // A fresh token redeems cleanly afterwards — no stranding.
    const recovered = await request('POST', '/api/v1/enrol/redeem', null, {
      requestToken: created.body.requestToken,
      token: 'conflicted-tok-00000000001',
    });
    expect(recovered.status).toBe(201);
    expect(recovered.body.endpointId).toBe('conflicted-agent-1');
  });
});
