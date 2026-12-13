import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { SwitchboardService } from '../core/service.js';
import type { AuthPrincipal } from '../core/types.js';
import { AuthService } from '../auth/auth-service.js';
import { SwitchboardError } from '../core/errors.js';
import { requireAccessManage, requireAdmin, requireOp } from '../core/authorize.js';
import { BudgetManager } from '../operations/budget.js';
import { WorkService } from '../work/work-service.js';
import { registerWorkTools } from '../work/mcp-tools.js';
import {
  dispatchReceipt,
  intentionToEnvelope,
  resolveTarget,
  type TargetHandle,
  type TargetSnapshot,
} from '../front-of-house.js';

export function createSwitchboardMcpServer(
  service: SwitchboardService,
  principal: AuthPrincipal,
  options: {
    audit?: (tool: string) => string;
    allowCredentialRotation?: boolean;
    authService?: AuthService;
  } = {},
): McpServer {
  const { audit } = options;
  const auditedResult = (tool: string, result: unknown) => {
    const content = [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }];
    if (!audit) return { content };
    const receipt = audit(tool);
    content.push({ type: 'text', text: 'Switchboard receipt ' + receipt });
    return { content, _meta: { 'switchboard/receipt': receipt } };
  };
  const server = new McpServer({
    name: 'switchboard',
    version: '0.1.0',
  });

  // 1. send_message
  server.tool(
    'send_message',
    {
      id: z.string().describe('Unique client idempotency ID'),
      recipient_type: z.enum(['endpoint', 'channel']),
      recipient_id: z.string().describe('Target endpoint ID or channel ID'),
      kind: z.string().describe('Namespaced versioned message kind (e.g. task.request.v1)'),
      subject: z.string().describe('Short summary of the message'),
      payload: z.string().describe('JSON string payload (max 32 KiB)'),
      priority: z.enum(['urgent', 'normal', 'low']).optional(),
      thread_id: z.string().optional(),
      reply_to_id: z.string().optional(),
      evidence_refs: z.array(z.string()).optional(),
    },
    async (params) => {
      let parsedPayload: unknown = null;
      try {
        parsedPayload = JSON.parse(params.payload);
      } catch {
        parsedPayload = params.payload;
      }

      const receipt = await service.sendMessage(principal, {
        id: params.id,
        recipientType: params.recipient_type,
        recipientId: params.recipient_id,
        kind: params.kind,
        subject: params.subject,
        payload: parsedPayload,
        priority: params.priority,
        threadId: params.thread_id,
        replyToId: params.reply_to_id,
        evidenceRefs: params.evidence_refs,
      });

      return auditedResult('send_message', receipt);
    }
  );

  // 2. sync
  server.tool(
    'sync',
    {
      since_cursor: z.string().optional().describe('Cursor from prior sync'),
      limit: z.number().int().min(1).max(32).optional(),
      include_acknowledged: z.boolean().optional(),
      outgoing_messages: z.string().optional().describe('JSON array of OutgoingMessageInput'),
      acknowledgements: z.string().optional().describe('JSON array of AckInput'),
      status_update: z.string().optional().describe('JSON StatusUpdateInput'),
    },
    async (params) => {
      let outgoingMessages = undefined;
      if (params.outgoing_messages) {
        try {
          outgoingMessages = JSON.parse(params.outgoing_messages);
        } catch {
          // invalid json handled by service
        }
      }

      let acks = undefined;
      if (params.acknowledgements) {
        try {
          acks = JSON.parse(params.acknowledgements);
        } catch {}
      }

      let statusUpdate = undefined;
      if (params.status_update) {
        try {
          statusUpdate = JSON.parse(params.status_update);
        } catch {}
      }

      const syncRes = await service.sync(principal, {
        sinceCursor: params.since_cursor,
        limit: params.limit,
        includeAcknowledged: params.include_acknowledged,
        outgoingMessages,
        acknowledgements: acks,
        statusUpdate,
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(syncRes, null, 2) }],
      };
    }
  );

  // 3. get_inbox
  server.tool(
    'get_inbox',
    {
      limit: z.number().int().min(1).max(32).optional(),
      offset: z.number().int().min(0).optional(),
      since_sequence: z.number().int().min(0).optional()
        .describe('Incremental watermark (exclusive delivery sequence): no COUNT, no OFFSET, bounded page'),
      since_cursor: z.string().optional()
        .describe('Incremental watermark as the opaque cursor returned by sync; decoded server-side'),
    },
    { readOnlyHint: true },
    async (params) => {
      const inbox = await service.getInbox(principal, {
        limit: params.limit,
        offset: params.offset,
        sinceSequence: params.since_sequence,
        sinceCursor: params.since_cursor,
      });
      return auditedResult('get_inbox', inbox);
    }
  );

  // 4. acknowledge
  server.tool(
    'acknowledge',
    {
      message_id: z.string().describe('Message ID to acknowledge'),
      sender_id: z.string().describe('Original sender ID'),
      note: z.string().optional(),
    },
    async (params) => {
      const receipts = await service.acknowledge(principal, [
        {
          messageId: params.message_id,
          senderId: params.sender_id,
          note: params.note,
        },
      ]);
      return auditedResult('acknowledge', receipts);
    }
  );

  // 5. get_message
  server.tool(
    'get_message',
    {
      message_id: z.string().describe('ID of message to retrieve'),
      sender_id: z.string().optional(),
    },
    async (params) => {
      const msg = await service.getMessage(principal, params.message_id, params.sender_id);
      return {
        content: [{ type: 'text', text: JSON.stringify(msg, null, 2) }],
      };
    }
  );

  // 6. get_thread
  server.tool(
    'get_thread',
    {
      thread_id: z.string().describe('Thread ID to fetch conversation for'),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async (params) => {
      const msgs = await service.getThread(principal, params.thread_id, params.limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(msgs, null, 2) }],
      };
    }
  );

  // 7. list_endpoints
  server.tool('list_endpoints', {}, { readOnlyHint: true }, async () => {
    const endpoints = await service.listEndpoints(principal);
    return auditedResult('list_endpoints', endpoints);
  });

  // 8. get_status
  server.tool(
    'get_status',
    {
      endpoint_id: z.string().describe('Endpoint ID to query'),
    },
    { readOnlyHint: true },
    async (params) => {
      const st = await service.getStatus(principal, params.endpoint_id);
      return auditedResult('get_status', st);
    }
  );

  // 9. update_status
  server.tool(
    'update_status',
    {
      state: z.enum(['available', 'busy', 'waiting', 'stale', 'offline']),
      description: z.string().optional(),
      expected_revision: z.number().int().optional(),
    },
    async (params) => {
      const updated = await service.updateStatus(principal, {
        state: params.state,
        description: params.description,
        expectedRevision: params.expected_revision,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }],
      };
    }
  );

  // 9b/9c. SWB-CLOCK-IN-001: clock_in / clock_out. Enrolled is NOT ready —
  // an identity announces real availability with clock_in (returns receiving
  // + assignable) and withdraws only availability with clock_out, which
  // preserves credentials, grants and mailbox contents and reports the
  // unacked-delivery count so the agent can drain before going quiet.
  server.tool(
    'clock_in',
    {
      receiving: z
        .boolean()
        .optional()
        .describe(
          'Declare whether this identity has an established receive route (default true). A client that has NOT established a receive route must pass false; the server independently requires a live read-scoped credential for assignability.'
        ),
    },
    async (params) => {
      const result = await service.clockIn(principal, { receiving: params.receiving });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  server.tool(
    'clock_out',
    {
      note: z.string().max(512).optional().describe('Optional reason recorded on the status trail'),
    },
    async (params) => {
      const result = await service.clockOut(principal, params.note);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // 10. get_board
  server.tool('get_board', {}, async () => {
    const board = await service.getBoard(principal);
    return {
      content: [{ type: 'text', text: JSON.stringify(board, null, 2) }],
    };
  });

  // 10b/10c. SWB-FRONT-001: front-of-house selector + intention dispatch.
  // Callers state a target name/id and an intention; resolution and envelope
  // mapping are the pure front-of-house module's job. Delivery still goes
  // through the existing gated service.sendMessage — authority, budgets and
  // recipient policy are unchanged, and a stored receipt proves only stored.
  const boardSnapshots = async (): Promise<TargetSnapshot[]> => {
    const board = await service.getBoard(principal);
    return board.endpoints.map((e) => ({
      endpointId: e.endpointId,
      projectId: e.projectId,
      state: e.state,
      receiving: e.receiving,
      assignable: e.assignable,
      lastHeartbeatAt: e.lastHeartbeatAt,
      isStale: e.isStale,
    }));
  };
  const refusalReceipt = (handle: TargetHandle | null, messageId: string, failureCode: string, nextAction: string, projectId: string) => ({
    stage: 'refused' as const,
    target: handle
      ? { endpointId: handle.endpointId, projectId: handle.projectId }
      : { endpointId: 'unresolved', projectId },
    messageId,
    jobId: null,
    attempt: null,
    failureCode,
    nextAction,
    doctorRef: null,
  });

  server.tool(
    'resolve_target',
    {
      endpoint_id: z.string().optional().describe('Exact endpoint ID to resolve'),
      name: z.string().optional().describe('Friendly name to resolve (exact, unique match only)'),
      project_id: z.string().optional().describe('Project scope to resolve within'),
      freshness_bound_ms: z.number().int().min(1).optional().describe('Max heartbeat age for a wake-capable handle'),
    },
    { readOnlyHint: true },
    async (params) => {
      const resolution = resolveTarget(
        {
          endpointId: params.endpoint_id,
          name: params.name,
          projectId: params.project_id,
          nowMs: Date.now(),
          freshnessBoundMs: params.freshness_bound_ms,
        },
        await boardSnapshots(),
      );
      return auditedResult('resolve_target', resolution);
    },
  );

  server.tool(
    'dispatch_intention',
    {
      intention: z.enum(['message', 'assign', 'continue', 'stop-work']).describe('What you want to accomplish; the desk chooses the typed envelope'),
      id: z.string().describe('Stable client idempotency ID for this dispatch'),
      endpoint_id: z.string().optional().describe('Exact target endpoint ID'),
      name: z.string().optional().describe('Friendly target name (exact, unique)'),
      subject: z.string().optional(),
      payload: z.string().optional().describe('JSON string payload (max 32 KiB)'),
      job_id: z.string().optional(),
      attempt_id: z.union([z.string(), z.number()]).optional().describe('Current attempt for continuation'),
      evidence_digest: z.string().optional().describe('sha256 hex of material evidence (continuation)'),
      reply_to_id: z.string().optional(),
      work_id: z.string().optional().describe('Work record for stop-work (record path via request_work_stop)'),
    },
    async (params) => {
      const resolution = resolveTarget(
        { endpointId: params.endpoint_id, name: params.name, nowMs: Date.now() },
        await boardSnapshots(),
      );
      if (!resolution.ok) {
        return auditedResult('dispatch_intention', {
          ...refusalReceipt(null, params.id, resolution.code, resolution.nextAction, principal.projectId),
          candidates: resolution.candidates,
          suggestions: resolution.suggestions,
        });
      }
      const handle = resolution.handle;
      let parsedPayload: unknown = undefined;
      if (params.payload !== undefined) {
        try { parsedPayload = JSON.parse(params.payload); } catch { parsedPayload = params.payload; }
      }
      const mapped = intentionToEnvelope({
        intention: params.intention,
        handle,
        messageId: params.id,
        subject: params.subject,
        payload: parsedPayload,
        jobId: params.job_id ?? null,
        attemptId: params.attempt_id ?? null,
        evidenceDigest: params.evidence_digest ?? null,
        replyToId: params.reply_to_id ?? null,
        workId: params.work_id ?? null,
      });
      if (!mapped.ok) {
        return auditedResult('dispatch_intention', refusalReceipt(handle, params.id, mapped.code, mapped.nextAction, principal.projectId));
      }
      try {
        const stored = await service.sendMessage(principal, { ...mapped.envelope, priority: 'normal' });
        const receipt = dispatchReceipt({
          stage: 'stored',
          handle,
          messageId: params.id,
          jobId: params.job_id ?? null,
        });
        return auditedResult('dispatch_intention', {
          ...receipt,
          stored,
          ...(mapped.workStop
            ? { workStop: { ...mapped.workStop, via: 'request_work_stop tool (operationId + expectedRevision required); dispatch_intention sent the steer message only' } }
            : {}),
        });
      } catch (err) {
        const code = err instanceof SwitchboardError ? err.code : 'UNAVAILABLE';
        const message = err instanceof Error ? err.message : String(err);
        return auditedResult('dispatch_intention', refusalReceipt(handle, params.id, code, message, principal.projectId));
      }
    },
  );

  // 11. get_budget
  server.tool('get_budget', {}, async () => {
    const report = await BudgetManager.getInstance().getReport(
      service.database,
      principal.projectId
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
    };
  });

  // OAuth grants must never mint independent, long-lived bearer credentials.
  if (options.allowCredentialRotation !== false) server.tool(
    'rotate_credential',
    {
      new_token: z.string().describe('New bearer token to issue'),
      old_token: z.string().optional().describe('Existing token being rotated (required: rotation must name the credential being replaced)'),
      grace_period_ms: z.number().int().optional().describe('Grace period in ms where old token remains valid'),
    },
    async (params) => {
      if (!params.old_token) {
        throw new SwitchboardError(
          'INVALID_INPUT',
          'old_token is required: rotation must name the credential being replaced'
        );
      }
      const auth = new AuthService(service.database);
      const result = await auth.rotateToken(principal.projectId, principal.endpointId, params.new_token, {
        oldToken: params.old_token,
        gracePeriodMs: params.grace_period_ms,
        // Least privilege: an MCP caller renews within its own scopes only.
        scopes: [...principal.scopes],
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // 13. get_dead_letters
  server.tool(
    'get_dead_letters',
    {
      limit: z.number().int().min(1).max(32).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async (params) => {
      const res = await service.getDeadLetters(principal, params);
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  // 14. requeue_dead_letter
  server.tool(
    'requeue_dead_letter',
    {
      delivery_id: z.number().int().describe('ID of dead-letter delivery to requeue'),
    },
    async (params) => {
      const res = await service.requeueDeadLetter(principal, params.delivery_id);
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  // 15. retire_endpoint
  server.tool(
    'retire_endpoint',
    {
      endpoint_id: z.string().describe('Endpoint ID to retire'),
      reason: z.string().optional().describe('Reason for retirement'),
    },
    async (params) => {
      const res = await service.retireEndpoint(principal, params.endpoint_id, params.reason);
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  // ACCESS-001-SWB: conversational access administration over MCP. Same
  // domain checks as the HTTP routes (requireOp + requireAccessManage);
  // the actor is the authenticated transport principal, never a
  // caller-supplied field. Provider-prefixed truthful descriptions.
  if (options.authService) {
    const auth = options.authService;
    server.tool('switchboard_enrolment_list', 'List pending requests or inspect one request and its decision receipt by id.', {
      request_id: z.number().int().positive().optional(),
    }, async ({ request_id }) => auditedResult('switchboard_enrolment_list',
      await auth.listEnrolmentRequests(principal, request_id, true)));
    server.tool('switchboard_enrolment_decide', 'Approve or deny an ordinary project enrolment after verifying its identity.', {
      request_id: z.number().int().positive(), decision: z.enum(['approve', 'deny']),
    }, async ({ request_id, decision }) => auditedResult('switchboard_enrolment_decide',
      await auth.decideEnrolmentRequest(principal, request_id, decision)));
    server.tool(
      'switchboard_access_set',
      {
        identity_id: z.string().describe('Stable target identity (endpoint id) in this project'),
        grants: z.array(z.object({ scope: z.string(), permissions: z.array(z.enum(['read', 'write'])) }))
          .describe('Desired grants; scope is the authorized project id'),
        mode: z.enum(['exact', 'additive']).default('exact').describe('exact: full desired set (empty revokes all); additive: merge only'),
        request_id: z.string().describe('Idempotency key; same id+payload replays, changed payload conflicts'),
        expected_revision: z.number().int().min(0).optional().describe('Optional optimistic concurrency check'),
      },
      async (params) => {
        requireOp(principal, 'accessSet');
        requireAccessManage(principal, 'accessSet');
        const receipt = await auth.accessSet(principal, {
          identityId: params.identity_id,
          grants: params.grants,
          mode: params.mode,
          requestId: params.request_id,
          expectedRevision: params.expected_revision,
        });
        return auditedResult('switchboard_access_set', receipt);
      }
    );
    server.tool(
      'switchboard_access_get',
      { identity_id: z.string().describe('Stable target identity (endpoint id)') },
      async (params) => {
        requireOp(principal, 'accessGet');
        requireAccessManage(principal, 'accessGet');
        return auditedResult('switchboard_access_get', await auth.accessGet(principal, params.identity_id));
      }
    );
    server.tool(
      'switchboard_access_list',
      { identity_id: z.string().optional().describe('Optional single identity; otherwise bounded list') },
      async (params) => {
        requireOp(principal, 'accessList');
        requireAccessManage(principal, 'accessList');
        return auditedResult('switchboard_access_list', await auth.accessList(principal, params.identity_id));
      }
    );
    server.tool(
      'switchboard_access_revoke',
      {
        identity_id: z.string().describe('Stable target identity (endpoint id)'),
        scope: z.string().optional().describe('Revoke one scope; omit to revoke ALL ordinary access'),
        request_id: z.string().describe('Idempotency key'),
        expected_revision: z.number().int().min(0).optional().describe('Optional optimistic concurrency check'),
      },
      async (params) => {
        requireOp(principal, 'accessRevoke');
        requireAccessManage(principal, 'accessRevoke');
        const receipt = await auth.accessRevoke(principal, {
          identityId: params.identity_id,
          scope: params.scope,
          requestId: params.request_id,
          expectedRevision: params.expected_revision,
        });
        return auditedResult('switchboard_access_revoke', receipt);
      }
    );
    // SWB-ENROL-002: the owner's separate enrolment election, mirrored over
    // MCP through the same domain authorization as HTTP. It is its own bit:
    // never steward consent, never expiring with inactivity, and it grants
    // only the narrow machine-enroller capability to one non-admin identity.
    server.tool(
      'switchboard_enrolment_election',
      {
        identity_id: z.string().describe('Existing active non-admin identity to elect as machine enroller'),
        request_id: z.string().describe('Idempotency key for this election'),
      },
      async (params) => {
        requireAdmin(principal, 'electEnrolment');
        requireOp(principal, 'electEnrolment');
        const receipt = await auth.electEnrolment(principal, {
          identityId: params.identity_id,
          requestId: params.request_id,
        });
        return auditedResult('switchboard_enrolment_election', receipt);
      }
    );
    server.tool(
      'switchboard_enrolment_election_clear',
      { identity_id: z.string().describe('Identity whose enrolment election should be withdrawn') },
      async (params) => {
        requireAdmin(principal, 'clearEnrolmentElection');
        requireOp(principal, 'clearEnrolmentElection');
        return auditedResult(
          'switchboard_enrolment_election_clear',
          await auth.clearEnrolmentElection(principal, params.identity_id)
        );
      }
    );
  }

  // Work-lifecycle coordination (SWB-SWEEP-001). Additive: messaging tools are unchanged.
  registerWorkTools(server, new WorkService(service.database), principal);

  // 16. suspend_endpoint (admin or self; domain layer enforces)
  server.tool(
    'suspend_endpoint',
    {
      endpoint_id: z.string().describe('Endpoint ID to suspend'),
      reason: z.string().optional().describe('Reason for suspension'),
    },
    async (params) => {
      const res = await service.suspendEndpoint(principal, params.endpoint_id, params.reason);
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  // 17. reactivate_endpoint (admin only; domain layer enforces)
  server.tool(
    'reactivate_endpoint',
    {
      endpoint_id: z.string().describe('Endpoint ID to reactivate'),
    },
    async (params) => {
      const res = await service.reactivateEndpoint(principal, params.endpoint_id);
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  return server;
}
