import { Hono } from 'hono';
import { AuthService, sha256 } from '../auth/auth-service.js';
import { SwitchboardService } from '../core/service.js';
import { SwitchboardError } from '../core/errors.js';
import { requireAccessManage, requireAdmin, requireOp } from '../core/authorize.js';
import { MetricsCollector } from '../core/metrics.js';
import { renderDashboardHtml } from './dashboard.js';
import {
  MAX_AGGREGATE_BATCH_BYTES,
  MAX_BODY_BYTES,
  MAX_BATCH_MESSAGES,
  CreateEndpointSchema,
  EnrolEndpointSchema,
  CreateChannelSchema,
  AccessSetSchema,
  AccessGetSchema,
  AccessListSchema,
  AccessRevokeSchema,
  StewardConsentSchema,
  EnrolmentElectionSchema,
  EnrolRequestSchema,
  EnrolRedeemSchema,
} from '../core/schema.js';
import type { AuthPrincipal } from '../core/types.js';
import { acceptsProtocol, PROTOCOL_HEADER, PROTOCOL_INFO } from '../operations/control.js';
import { runHousekeeping } from '../operations/housekeeping.js';
import { BudgetManager } from '../operations/budget.js';
import { WorkService } from '../work/work-service.js';

export interface AppDependencies {
  authService: AuthService;
  service: SwitchboardService;
  metrics?: MetricsCollector;
  rateLimitMaxPerMinute?: number;
  paused?: boolean;
  readiness?: () => Promise<boolean>;
  // SWB-PLUG-001 R1: only runtimes that mount the legacy SSE MCP handler
  // (Node self-hosted) may advertise it; the Worker mounts only /mcp.
  legacySseRoutes?: boolean;
}

export function createSwitchboardApp(deps: AppDependencies) {
  const app = new Hono();
  const auth = deps.authService;
  const svc = deps.service;
  const db = svc.database;
  const work = new WorkService(db);
  const metrics = deps.metrics ?? MetricsCollector.getInstance();
  const rateLimitMax = deps.rateLimitMaxPerMinute ?? 600; // 600 req/min default

  // Emergency brake applies before authorization and DB work, including MCP routes.
  // It rejects work; it never deletes accepted deliveries or changes credentials.
  app.use('*', async (c, next) => {
    const path = c.req.path;
    const discovery = path === '/api/v1/discovery';
    if (deps.paused && path !== '/health' && !discovery) {
      c.header('Retry-After', '120');
      return c.json({ error: { code: 'UNAVAILABLE', message: 'Service paused by operator' } }, 503);
    }
    if (path.startsWith('/api/v1/') && !discovery && !acceptsProtocol(c.req.header(PROTOCOL_HEADER))) {
      return c.json({ error: { code: 'UNSUPPORTED_PROTOCOL', message: 'Unsupported Switchboard protocol', supported: PROTOCOL_INFO.supported } }, 400);
    }
    await next();
    return undefined;
  });

  // In-memory rate limiting per principal
  const requestCounts = new Map<string, { count: number; resetAt: number }>();

  // Error handling middleware
  app.onError((err, c) => {
    if (err instanceof SwitchboardError) {
      if (err.retryAfterSeconds) {
        c.header('Retry-After', String(err.retryAfterSeconds));
      }
      return c.json(err.toJSON(), err.statusCode as any);
    }

    // Zod or other error
    if (err && (err as any).name === 'ZodError') {
      return c.json(
        {
          error: {
            code: 'INVALID_INPUT',
            message: 'Validation failed',
            details: (err as any).errors,
          },
        },
        400
      );
    }

    console.error('Unhandled server error:', err);
    return c.json(
      {
        error: {
          code: 'INTERNAL_ERROR',
          message: err.message ?? 'An unexpected internal error occurred',
        },
      },
      500
    );
  });

  // Health endpoint (public read-only)
  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      version: '0.1.0',
      mode: deps.paused ? 'paused' : 'running',
      time: Date.now(),
    });
  });

  // Discovery endpoint
  app.get('/api/v1/discovery', (c) => {
    return c.json({
      name: 'Switchboard',
      version: '0.1.0',
      protocol: PROTOCOL_INFO,
      mode: deps.paused ? 'paused' : 'running',
      capabilities: {
        messaging: true,
        batchSync: true,
        acknowledgements: true,
        presence: true,
        channels: true,
        exportRestore: true,
        mcp: true,
      },
      limits: {
        maxInlineBodyBytes: MAX_BODY_BYTES,
        maxBatchMessages: MAX_BATCH_MESSAGES,
        maxAggregateBatchBytes: MAX_AGGREGATE_BATCH_BYTES,
      },
      serverTime: Date.now(),
      // SWB-PLUG-001: one machine-readable connection descriptor on the
      // existing public discovery endpoint — no second discovery mechanism.
      connection: {
        health: '/health',
        discovery: '/api/v1/discovery',
        identity: '/api/v1/auth/identity',
        readiness: '/api/v1/readiness',
        enrolment: {
          request: 'POST /api/v1/enrol/request',
          poll: 'GET /api/v1/enrol/request',
          redeem: 'POST /api/v1/enrol/redeem',
          clockIn: 'POST /api/v1/clock-in',
        },
        mcp: deps.legacySseRoutes
          ? { streamableHttp: '/mcp', sse: '/mcp/sse', messages: '/mcp/messages' }
          : { streamableHttp: '/mcp' },
        http: '/api/v1',
        authentication: 'Authorization: Bearer <endpoint-token>',
        protocolHeader: PROTOCOL_HEADER,
        doctor: 'sb doctor, or SwitchboardClient.doctor()',
        guide: 'CONNECT.md',
      },
    });
  });

  // Helper auth extractor
  async function requirePrincipal(c: any): Promise<AuthPrincipal> {
    const authHeader = c.req.header('Authorization');
    if (!authHeader) {
      throw new SwitchboardError('UNAUTHORIZED', 'Missing Authorization header');
    }
    const principal = await auth.authenticate(authHeader);

    // Rate limit check
    const now = Date.now();
    const key = `${principal.projectId}:${principal.endpointId}`;
    const windowRecord = requestCounts.get(key);

    if (!windowRecord || now > windowRecord.resetAt) {
      requestCounts.set(key, { count: 1, resetAt: now + 60000 });
    } else {
      windowRecord.count++;
      if (windowRecord.count > rateLimitMax) {
        throw new SwitchboardError('THROTTLED', 'Rate limit exceeded', {
          retryAfterSeconds: Math.ceil((windowRecord.resetAt - now) / 1000),
        });
      }
    }

    return principal;
  }

  // Authenticated readiness is separate from cheap public liveness. No background polling.
  app.get('/api/v1/readiness', async (c) => {
    try {
      await requirePrincipal(c);
    } catch (error) {
      if (error instanceof SwitchboardError) throw error;
      return c.json({ status: 'unavailable', ready: false }, 503);
    }
    let ready = false;
    try { ready = (await deps.readiness?.()) === true; } catch { /* no sensitive error details */ }
    c.header('Cache-Control', 'no-store');
    return c.json({ status: ready ? 'ready' : 'unavailable', ready }, ready ? 200 : 503);
  });

  // Authenticated self-identity: proves the caller binding (endpoint, project,
  // role, scopes) and the authoritative credential expiry for THIS bearer.
  // Reconciliation aid: re-presenting a candidate bearer here returns 200 when
  // that exact credential is provisioned and active, 401 otherwise. Emits no
  // token material or hashes.
  app.get('/api/v1/auth/identity', async (c) => {
    const authHeader = c.req.header('Authorization');
    if (!authHeader) {
      throw new SwitchboardError('UNAUTHORIZED', 'Missing Authorization header');
    }
    const identity = await auth.describeCaller(authHeader);
    c.header('Cache-Control', 'no-store');
    return c.json(identity);
  });

  // Work Board Human-facing Dashboard
  app.get('/board', async (c) => {
    try {
      const principal = await requirePrincipal(c);
      const board = await svc.getBoard(principal);
      const html = renderDashboardHtml(board, metrics.getSnapshot());
      return c.html(html);
    } catch (err: any) {
      if (err instanceof SwitchboardError && err.code === 'UNAUTHORIZED') {
        return c.text('Unauthorized: Provide Bearer token in Authorization header', 401);
      }
      throw err;
    }
  });

  // Metrics endpoint (authenticated)
  app.get('/metrics', async (c) => {
    const authHeader = c.req.header('Authorization');
    if (!authHeader) {
      throw new SwitchboardError('UNAUTHORIZED', 'Missing Authorization header for metrics');
    }
    await auth.authenticate(authHeader);
    return c.json(metrics.getSnapshot());
  });

  // Core API Routes
  app.post('/api/v1/messages', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    const receipt = await svc.sendMessage(principal, body);
    return c.json(receipt, 201);
  });

  app.post('/api/v1/sync', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    const response = await svc.sync(principal, body);
    return c.json(response);
  });

  app.get('/api/v1/inbox', async (c) => {
    const principal = await requirePrincipal(c);
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? undefined : /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN;
    const offsetRaw = c.req.query('offset');
    const offset = offsetRaw === undefined ? undefined : /^\d+$/.test(offsetRaw) ? Number(offsetRaw) : NaN;
    // SWB-ECON-SERVER-001: optional watermark. `since_cursor` is the opaque
    // token `sync` returns; `since_sequence` is the same watermark as an
    // integer. Either switches the read to the bounded incremental path; neither
    // changes the legacy limit/offset/total behaviour.
    const sinceSequenceRaw = c.req.query('since_sequence');
    const sinceSequence = sinceSequenceRaw === undefined ? undefined : /^\d+$/.test(sinceSequenceRaw) ? Number(sinceSequenceRaw) : NaN;
    const sinceCursor = c.req.query('since_cursor') ?? undefined;
    const inbox = await svc.getInbox(principal, { limit, offset, sinceSequence, sinceCursor });
    return c.json(inbox);
  });

  app.post('/api/v1/acknowledgements', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    const acks = Array.isArray(body)
      ? body
      : Array.isArray(body?.acknowledgements)
        ? body.acknowledgements
        : [body];
    const receipts = await svc.acknowledge(principal, acks);
    return c.json({ receipts });
  });

  app.get('/api/v1/messages/:id', async (c) => {
    const principal = await requirePrincipal(c);
    const id = c.req.param('id');
    const senderId = c.req.query('senderId');
    const msg = await svc.getMessage(principal, id, senderId);
    return c.json(msg);
  });

  app.get('/api/v1/threads/:id', async (c) => {
    const principal = await requirePrincipal(c);
    const threadId = c.req.param('id');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
    const thread = await svc.getThread(principal, threadId, limit);
    return c.json({ threadId, messages: thread });
  });

  app.get('/api/v1/endpoints', async (c) => {
    const principal = await requirePrincipal(c);
    const endpoints = await svc.listEndpoints(principal);
    return c.json({ endpoints });
  });

  app.get('/api/v1/endpoints/:id/status', async (c) => {
    const principal = await requirePrincipal(c);
    const id = c.req.param('id');
    const status = await svc.getStatus(principal, id);
    return c.json(status);
  });

  app.put('/api/v1/status', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    const updated = await svc.updateStatus(principal, body);
    return c.json(updated);
  });

  app.get('/api/v1/board', async (c) => {
    const principal = await requirePrincipal(c);
    const board = await svc.getBoard(principal);
    return c.json(board);
  });

  // Work lifecycle (SWB-SWEEP-001). Additive: existing messaging routes are unchanged.
  app.get('/api/v1/work', async (c) => {
    const principal = await requirePrincipal(c);
    const limitParam = c.req.query('limit');
    return c.json(
      await work.list(principal, {
        state: c.req.query('state') || undefined,
        includeArchived: c.req.query('includeArchived') === 'true',
        limit: limitParam ? Number(limitParam) : undefined,
        cursor: c.req.query('cursor') || undefined,
      })
    );
  });

  app.post('/api/v1/work', async (c) => {
    const principal = await requirePrincipal(c);
    return c.json(await work.commission(principal, await c.req.json()), 201);
  });

  app.get('/api/v1/work-board', async (c) => {
    const principal = await requirePrincipal(c);
    return c.json(await work.board(principal));
  });

  app.post('/api/v1/work/related', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json().catch(() => ({}));
    return c.json(await work.relatedWork(principal, body));
  });

  app.get('/api/v1/work/:id', async (c) => {
    const principal = await requirePrincipal(c);
    return c.json(await work.get(principal, c.req.param('id')));
  });

  const workActions: Record<
    string,
    (principal: AuthPrincipal, body: Record<string, unknown>, workId: string) => Promise<unknown>
  > = {
    claim: (principal, body, workId) => work.claim(principal, { ...body, workId }),
    transitions: (principal, body, workId) => work.transition(principal, { ...body, workId }),
    resolve: (principal, body, workId) => work.resolve(principal, { ...body, workId }),
    supersede: (principal, body, workId) => work.supersede(principal, { ...body, workId }),
    stop: (principal, body, workId) => work.requestStop(principal, { ...body, workId }),
    'stop-handoff': (principal, body, workId) => work.recordStopHandoff(principal, { ...body, workId }),
    transfer: (principal, body, workId) => work.transfer(principal, { ...body, workId }),
    'release-proposal': (principal, body, workId) => work.proposeRelease(principal, { ...body, workId }),
    reopen: (principal, body, workId) => work.reopen(principal, { ...body, workId }),
    archive: (principal, body, workId) => work.archive(principal, { ...body, workId }),
    reconcile: (principal, body, workId) => work.resolveReconciliation(principal, { ...body, workId }),
    'transfer-commission': (principal, body, workId) => work.transferCommissionership(principal, { ...body, workId }),
  };

  app.post('/api/v1/work/:id/:action', async (c) => {
    const principal = await requirePrincipal(c);
    const action = workActions[c.req.param('action')];
    if (!action) {
      throw new SwitchboardError('NOT_FOUND', `Unknown work action '${c.req.param('action')}'`);
    }
    const body = await c.req.json().catch(() => ({}));
    return c.json(await action(principal, body, c.req.param('id')));
  });

  app.post('/api/v1/export', async (c) => {
    const principal = await requirePrincipal(c);
    const data = await svc.exportData(principal);
    return c.json(data);
  });

  app.post('/api/v1/import', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    const res = await svc.importData(principal, body);
    return c.json(res);
  });

  // Admin / Channel management
  app.post('/api/v1/channels', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    const parsed = CreateChannelSchema.parse(body);
    await svc.createChannel(principal, parsed.id, parsed.name, parsed.members ?? []);
    return c.json({ channelId: parsed.id, status: 'created' }, 201);
  });

  app.post('/api/v1/channels/:id/members', async (c) => {
    const principal = await requirePrincipal(c);
    const channelId = c.req.param('id');
    const body = await c.req.json();
    if (!body.endpointId) {
      throw new SwitchboardError('INVALID_INPUT', 'endpointId is required');
    }
    await svc.addChannelMember(principal, channelId, body.endpointId);
    return c.json({ channelId, memberId: body.endpointId, status: 'added' });
  });

  app.post('/api/v1/admin/endpoints', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'registerEndpoint');
    requireOp(principal, 'registerEndpoint');
    const body = await c.req.json();
    const parsed = CreateEndpointSchema.parse(body);
    await auth.registerEndpoint(principal.projectId, parsed.id, parsed.name, parsed.role, { createOnly: parsed.create_only === true });
    return c.json({ endpointId: parsed.id, status: 'registered' }, 201);
  });

  app.post('/api/v1/admin/tokens', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'issueToken');
    requireOp(principal, 'issueToken');
    const body = await c.req.json();
    if (!body.endpointId || !body.token) {
      throw new SwitchboardError('INVALID_INPUT', 'endpointId and token are required');
    }
    await auth.issueToken(
      principal.projectId,
      body.endpointId,
      body.token,
      body.scopes ?? ['read', 'write'],
      body.expiresInMs
    );
    return c.json({ endpointId: body.endpointId, status: 'issued' }, 201);
  });

  // SWB-ENROL-001: machine-enroller authority. A credential carrying the
  // 'enroll' scope may create NEW agent endpoints in its own project with a
  // client-generated token at fixed ['read','write'] scopes. Never admin:
  // existing identities are untouched (CONFLICT), scopes are not caller
  // selectable, no expiry is set, and the presented token is only ever
  // hashed (never logged, never returned).
  app.post('/api/v1/enrol', async (c) => {
    const principal = await requirePrincipal(c);
    // SWB-ENROL-002: dual authority, resolved in the domain layer from durable
    // state inside the enrolment transaction — the issued 'enroll' scope, or
    // an active owner election for THIS authenticated endpoint. requireOp
    // alone would wrongly exclude a legitimately elected enroller, and no
    // body-supplied identity is ever consulted.
    await auth.requireEnrolAuthority(principal);
    const body = await c.req.json();
    const parsed = EnrolEndpointSchema.parse(body);
    const result = await auth.enrollEndpoint(
      principal,
      parsed.id,
      parsed.name,
      parsed.token
    );
    return c.json(result, result.status === 'replayed' ? 200 : 201);
  });

  // ── SWB-CLOCK-IN-001: universal self-enrolment ─────────────────────────
  //
  // Joining from any compatible client without an existing credential:
  //   1. POST /api/v1/enrol/request   — unauthenticated, named request. The
  //      request token is returned ONCE; a pending request carries zero
  //      access. Bounded: per-project pending cap enforced in the service.
  //   2. GET  /api/v1/enrol/request   — poll with the X-Enrol-Token header.
  //      Returns the request's decision state; no secrets are re-revealed.
  //   3. Admin list/decide            — owner approves or denies BY NAME,
  //      never touching a secret. Decisions are final and never expire.
  //   4. POST /api/v1/enrol/redeem    — the approved agent completes with its
  //      request token (single-use proof) plus its own client-generated
  //      login token. Identity starts offline: enrolled is NOT ready.
  //
  // These routes are intentionally reachable without a bearer; the protocol
  // gate, pause brake and rate limiting still apply, and no message path is
  // opened by a pending or newly redeemed request until it clocks in.
  app.post('/api/v1/enrol/request', async (c) => {
    const body = await c.req.json();
    const parsed = EnrolRequestSchema.parse(body);
    const result = await auth.createEnrolmentRequest(parsed);
    return c.json({ requestId: result.requestId, requestToken: result.requestToken, status: 'pending' }, 201);
  });

  app.get('/api/v1/enrol/request', async (c) => {
    const requestToken = c.req.header('X-Enrol-Token');
    if (!requestToken) {
      throw new SwitchboardError('UNAUTHORIZED', 'X-Enrol-Token header is required to poll an enrolment request');
    }
    const result = await auth.pollEnrolmentRequest(requestToken);
    return c.json(result);
  });

  app.get('/api/v1/admin/enrolment-requests', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'listEnrolmentRequests');
    const requests = await auth.listEnrolmentRequests(principal.projectId);
    return c.json({ requests });
  });

  app.post('/api/v1/admin/enrolment-requests/:id/decide', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'decideEnrolmentRequest');
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      throw new SwitchboardError('INVALID_INPUT', 'Enrolment request id must be a positive integer');
    }
    const body = await c.req.json();
    const decision = body?.decision;
    if (decision !== 'approve' && decision !== 'deny') {
      throw new SwitchboardError('INVALID_INPUT', "decision must be 'approve' or 'deny'");
    }
    const result = await auth.decideEnrolmentRequest(principal, id, decision);
    return c.json(result);
  });

  app.post('/api/v1/enrol/redeem', async (c) => {
    const body = await c.req.json();
    const parsed = EnrolRedeemSchema.parse(body);
    const result = await auth.redeemEnrolmentRequest(parsed);
    return c.json(result, 201);
  });

  // SWB-CLOCK-IN-001: presence is announced, not assumed. Clock-in makes an
  // enrolled identity receiving-and-assignable; clock-out withdraws ONLY
  // availability while preserving credentials, grants and mailbox contents.
  // Both reuse the standard status path, so lifecycle guards (suspended/
  // retired) apply and every transition is audited like updateStatus.
  app.post('/api/v1/clock-in', async (c) => {
    const principal = await requirePrincipal(c);
    requireOp(principal, 'clockIn');
    // ALPHA-002: the clock-in act is the client's receive-route
    // announcement. A client that has NOT established a receive route
    // downgrades it explicitly with {"receiving": false}; the server still
    // independently requires a live 'read'-scoped credential.
    const body = await c.req.json().catch(() => ({}));
    const receiving = body?.receiving;
    if (receiving !== undefined && typeof receiving !== 'boolean') {
      throw new SwitchboardError('INVALID_INPUT', 'receiving must be a boolean when provided');
    }
    const result = await svc.clockIn(principal, receiving === undefined ? undefined : { receiving });
    return c.json(result);
  });

  app.post('/api/v1/clock-out', async (c) => {
    const principal = await requirePrincipal(c);
    requireOp(principal, 'clockOut');
    const body = await c.req.json().catch(() => ({}));
    const note = body?.note;
    if (note !== undefined && (typeof note !== 'string' || note.length > 512)) {
      throw new SwitchboardError('INVALID_INPUT', 'note must be a string of at most 512 characters');
    }
    const result = await svc.clockOut(principal, note);
    return c.json(result);
  });

  // Credential rotation: self-service is least-privilege, admin retains full
  // power. A non-admin caller may only renew the credential it presents
  // (oldToken must equal the authenticating bearer) and may never escalate
  // beyond its authenticated scopes. Omitting oldToken would retire every
  // other generation of the endpoint, so it is admin-only.
  app.post('/api/v1/auth/rotate', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    if (!body.newToken) {
      throw new SwitchboardError('INVALID_INPUT', 'newToken is required for credential rotation');
    }
    const targetEndpointId = body.endpointId ?? principal.endpointId;
    const isAdmin = principal.role === 'admin';
    if (targetEndpointId !== principal.endpointId) {
      // Rotating another endpoint's credential is an admin operation:
      // requires admin role AND the explicitly issued admin scope.
      // Self-service renewal stays governed by the presented-credential
      // and no-escalation rules below.
      requireAdmin(principal, 'rotateToken');
      requireOp(principal, 'rotateToken');
    }
    let scopes: string[];
    if (body.scopes !== undefined) {
      if (!Array.isArray(body.scopes) || !body.scopes.every((s: unknown) => typeof s === 'string')) {
        throw new SwitchboardError('INVALID_INPUT', 'scopes must be an array of strings');
      }
      scopes = body.scopes;
    } else {
      scopes = isAdmin ? ['read', 'write'] : [...principal.scopes];
    }
    if (!isAdmin) {
      if (scopes.some((s) => !principal.scopes.includes(s))) {
        throw new SwitchboardError(
          'FORBIDDEN',
          'Self-service rotation may not escalate beyond authenticated scopes'
        );
      }
      if (!body.oldToken) {
        throw new SwitchboardError(
          'INVALID_INPUT',
          'oldToken is required for self-service rotation'
        );
      }
      const presented = (c.req.header('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
      if (!presented || (await sha256(body.oldToken)) !== (await sha256(presented))) {
        throw new SwitchboardError(
          'FORBIDDEN',
          'Self-service rotation may only renew the presented credential'
        );
      }
    }
    const result = await auth.rotateToken(principal.projectId, targetEndpointId, body.newToken, {
      oldToken: body.oldToken,
      gracePeriodMs: body.gracePeriodMs,
      scopes,
      newExpiresInMs: body.expiresInMs,
    });
    return c.json(result);
  });

  // Housekeeping
  app.post('/api/v1/admin/housekeeping', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'housekeeping');
    requireOp(principal, 'housekeeping');
    const body = await c.req.json().catch(() => ({}));
    const report = await runHousekeeping(db, {
      projectId: principal.projectId,
      retentionDays: body.retentionDays,
      deadLetterAgeDays: body.deadLetterAgeDays,
      auditLogRetentionDays: body.auditLogRetentionDays,
    });
    return c.json(report);
  });

  // Endpoint retirement (admin only; enforced in the service layer)
  // =========================================================================
  // ACCESS-001-SWB: separate admin consent capability. Recording or
  // withdrawing steward consent is an explicit OWNER action on an admin
  // credential — deliberately separate from the conversational access
  // operations so ordinary access changes can never grant authority.
  // =========================================================================
  app.post('/api/v1/admin/access/steward-consent', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'approveStewardConsent');
    requireOp(principal, 'approveStewardConsent');
    const body = await c.req.json();
    const parsed = StewardConsentSchema.parse(body);
    return c.json(await auth.approveStewardConsent(principal, { identityId: parsed.identity_id, requestId: parsed.request_id }), 200);
  });

  app.delete('/api/v1/admin/access/steward-consent/:id', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'clearStewardConsent');
    requireOp(principal, 'clearStewardConsent');
    return c.json(await auth.clearStewardConsent(principal, c.req.param('id')), 200);
  });

  // SWB-ENROL-002: separate owner enrolment election. Same admin-credential
  // approval surface as steward consent, but its own bit: recording it never
  // sets steward consent, holding steward consent never yields enrolment
  // authority, and it stays in force until explicitly withdrawn.
  app.post('/api/v1/admin/access/enrolment-election', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'electEnrolment');
    requireOp(principal, 'electEnrolment');
    const body = await c.req.json();
    const parsed = EnrolmentElectionSchema.parse(body);
    return c.json(
      await auth.electEnrolment(principal, {
        identityId: parsed.identity_id,
        requestId: parsed.request_id,
      }),
      200
    );
  });

  app.delete('/api/v1/admin/access/enrolment-election/:id', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'clearEnrolmentElection');
    requireOp(principal, 'clearEnrolmentElection');
    return c.json(await auth.clearEnrolmentElection(principal, c.req.param('id')), 200);
  });

  // =========================================================================
  // ACCESS-001-SWB: conversational access administration. HTTP and MCP
  // funnel through the same domain checks (requireOp + requireAccessManage);
  // the actor is ALWAYS the authenticated transport principal — a
  // caller-supplied actor field is never proof of authority.
  // =========================================================================
  app.post('/api/v1/access/set', async (c) => {
    const principal = await requirePrincipal(c);
    requireOp(principal, 'accessSet');
    requireAccessManage(principal, 'accessSet');
    const body = await c.req.json();
    const parsed = AccessSetSchema.parse(body);
    const receipt = await auth.accessSet(principal, {
      identityId: parsed.identity_id,
      grants: parsed.grants,
      mode: parsed.mode,
      requestId: parsed.request_id,
      expectedRevision: parsed.expected_revision,
    });
    return c.json(receipt, 200);
  });

  app.post('/api/v1/access/get', async (c) => {
    const principal = await requirePrincipal(c);
    requireOp(principal, 'accessGet');
    requireAccessManage(principal, 'accessGet');
    const body = await c.req.json();
    const parsed = AccessGetSchema.parse(body);
    return c.json(await auth.accessGet(principal, parsed.identity_id), 200);
  });

  app.post('/api/v1/access/list', async (c) => {
    const principal = await requirePrincipal(c);
    requireOp(principal, 'accessList');
    requireAccessManage(principal, 'accessList');
    const body = await c.req.json().catch(() => ({}));
    const parsed = AccessListSchema.parse(body ?? {});
    return c.json(await auth.accessList(principal, parsed.identity_id), 200);
  });

  app.post('/api/v1/access/revoke', async (c) => {
    const principal = await requirePrincipal(c);
    requireOp(principal, 'accessRevoke');
    requireAccessManage(principal, 'accessRevoke');
    const body = await c.req.json();
    const parsed = AccessRevokeSchema.parse(body);
    const receipt = await auth.accessRevoke(principal, {
      identityId: parsed.identity_id,
      scope: parsed.scope,
      requestId: parsed.request_id,
      expectedRevision: parsed.expected_revision,
    });
    return c.json(receipt, 200);
  });

  app.post('/api/v1/admin/endpoints/:id/retire', async (c) => {
    const principal = await requirePrincipal(c);
    const targetEndpointId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const result = await svc.retireEndpoint(principal, targetEndpointId, body.reason);
    return c.json(result);
  });

  // Endpoint suspension (admin or self; enforced in the service layer).
  // Suspension is credential-plane: authenticate() rejects tokens of
  // suspended endpoints with SUSPENDED until reactivation.
  app.post('/api/v1/admin/endpoints/:id/suspend', async (c) => {
    const principal = await requirePrincipal(c);
    const targetEndpointId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const result = await svc.suspendEndpoint(principal, targetEndpointId, body.reason);
    return c.json(result);
  });

  // Endpoint reactivation (admin only; enforced in the service layer)
  app.post('/api/v1/admin/endpoints/:id/reactivate', async (c) => {
    const principal = await requirePrincipal(c);
    const targetEndpointId = c.req.param('id');
    const result = await svc.reactivateEndpoint(principal, targetEndpointId);
    return c.json(result);
  });

  // Dead-letter management
  app.get('/api/v1/dead-letters', async (c) => {
    const principal = await requirePrincipal(c);
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
    const offset = c.req.query('offset') ? Number(c.req.query('offset')) : undefined;
    const result = await svc.getDeadLetters(principal, { limit, offset });
    return c.json(result);
  });

  app.post('/api/v1/dead-letters/requeue', async (c) => {
    const principal = await requirePrincipal(c);
    const body = await c.req.json();
    if (body.deliveryId === undefined) {
      throw new SwitchboardError('INVALID_INPUT', 'deliveryId is required');
    }
    const result = await svc.requeueDeadLetter(principal, body.deliveryId);
    return c.json(result);
  });

  // Backups
  app.post('/api/v1/admin/backups', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'createScheduledBackup');
    requireOp(principal, 'createScheduledBackup');
    const backup = await svc.createScheduledBackup(principal.projectId);
    return c.json(backup, 201);
  });

  app.get('/api/v1/admin/backups', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'listBackups');
    requireOp(principal, 'listBackups');
    const backups = await svc.listBackups(principal);
    return c.json({ backups });
  });

  app.post('/api/v1/admin/backups/:id/restore', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'restoreFromBackup');
    requireOp(principal, 'restoreFromBackup');
    const backupId = c.req.param('id');
    const result = await svc.restoreFromBackup(principal, backupId);
    return c.json(result);
  });

  app.post('/api/v1/admin/backups/restore-file', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'importData');
    requireOp(principal, 'importData');
    const body = await c.req.json();
    const result = await svc.importData(principal, body);
    return c.json(result);
  });

  // Budget
  app.get('/api/v1/budget', async (c) => {
    const principal = await requirePrincipal(c);
    const report = await BudgetManager.getInstance().getReport(db, principal.projectId);
    return c.json(report);
  });

  app.put('/api/v1/admin/budget', async (c) => {
    const principal = await requirePrincipal(c);
    requireAdmin(principal, 'setBudgetLimits');
    const body = await c.req.json();
    await BudgetManager.getInstance().setLimits(db, principal.projectId, body);
    const report = await BudgetManager.getInstance().getReport(db, principal.projectId);
    return c.json(report);
  });

  return app;
}
