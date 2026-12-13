import type { DatabaseSession } from '../db/database.js';
import type {
  AuthPrincipal,
  OutgoingMessageInput,
  StoredReceipt,
  AckInput,
  AckReceipt,
  SyncRequest,
  SyncResponse,
  MessageEnvelope,
  StatusUpdateInput,
  EndpointStatusRecord,
  EndpointState,
  BoardSummary,
  ExportData,
  DeliveryStatus,
  ClockInResult,
  ClockOutResult,
  SyncItemError,
  BackupRecord,
} from './types.js';
import { SwitchboardError } from './errors.js';
import { requireOp, requireAdmin, hasScope } from './authorize.js';
import {
  MAX_BODY_BYTES,
  MAX_BATCH_MESSAGES,
  MAX_AGGREGATE_BATCH_BYTES,
  OutgoingMessageInputSchema,
  SyncRequestSchema,
  StatusUpdateInputSchema,
} from './schema.js';
import { sha256 } from '../auth/auth-service.js';
import { calculateRecommendedNextSync, isPresenceStale, DEFAULT_TIMINGS } from './timings.js';
import { MetricsCollector } from './metrics.js';
import { BudgetManager } from '../operations/budget.js';

/**
 * SWB-ECON-GOV-001: charge one inbox read at its real cost when the store
 * reports it (D1 does), otherwise at a labelled estimate of the rows the read
 * actually touched. Exactly one row update per read, independent of mailbox
 * size; nothing is written for presence, cursor position or acknowledgement.
 *
 * A module function rather than a method: the default-deny scope guard treats
 * every prototype method as a public operation, and this is not one.
 */
async function chargeInboxRead(
  db: DatabaseSession,
  principal: AuthPrincipal,
  estimatedRows: number,
  withAdvice = false
): Promise<{ recommendedNextPollMs: number } | undefined> {
  const metrics = db.takeQueryMetrics?.();
  const actual = metrics?.rowsRead;
  const delta = {
    requests: 1,
    rowsRead: metrics?.rowsReadEstimated ? Math.max(actual ?? 0, estimatedRows) : actual ?? estimatedRows,
    rowsReadEstimated: actual === undefined || metrics?.rowsReadEstimated === true,
  };
  const budget = BudgetManager.getInstance();
  if (!withAdvice) {
    await budget.recordUsage(db, principal.projectId, delta);
    return undefined;
  }
  return await budget.chargeAndAdvise(db, principal.projectId, delta);
}
import type { BackupStorage } from '../operations/backup-storage.js';
import { FileBackupStorage } from '../operations/backup-storage.js';

export async function computeEnvelopeHash(input: OutgoingMessageInput): Promise<string> {
  const canonical = JSON.stringify({
    recipientType: input.recipientType,
    recipientId: input.recipientId,
    kind: input.kind,
    subject: input.subject,
    payload: input.payload ?? null,
    priority: input.priority ?? 'normal',
    threadId: input.threadId ?? null,
    replyToId: input.replyToId ?? null,
    evidenceRefs: input.evidenceRefs ?? null,
  });
  return await sha256(canonical);
}

/**
 * Live, server-side receive gate (ALPHA-002): at least one unexpired,
 * unrevoked credential for this identity currently carries the 'read'
 * scope. Module-level so it is never mistaken for a public operation;
 * called on every assignability surface so permission changes after
 * clock-in are reflected without waiting for the next clock-in.
 */
async function hasLiveReadScope(
  db: DatabaseSession,
  projectId: string,
  endpointId: string,
  now = Date.now()
): Promise<boolean> {
  const rows = await db.query<{ scopes: string; revoked: number; expires_at: number | null }>(
    `SELECT scopes, revoked, expires_at FROM credentials
     WHERE project_id = ? AND endpoint_id = ? AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?)`,
    [projectId, endpointId, now]
  );
  return rows.some((r) => {
    try {
      return (JSON.parse(r.scopes) as string[]).includes('read');
    } catch {
      return false;
    }
  });
}

/**
 * Lifecycle transition guard shared by updateStatus and the sync inline
 * status path. Lifecycle states are set only through the suspend / retire
 * operations: presence updates may neither enter them nor leave them.
 * Returns a FORBIDDEN detail, or null when the transition is allowed.
 */
function statusTransitionError(
  current: string | null,
  next: string
): { code: 'FORBIDDEN'; message: string } | null {
  if (next === 'suspended' || next === 'retired') {
    return {
      code: 'FORBIDDEN',
      message: `Lifecycle state '${next}' cannot be set via status update; use the suspend/retire operations`,
    };
  }
  if (current === 'suspended') {
    return {
      code: 'FORBIDDEN',
      message: 'Endpoint is suspended; reactivate before updating status',
    };
  }
  if (current === 'retired') {
    return { code: 'FORBIDDEN', message: 'Endpoint is retired; status is terminal' };
  }
  return null;
}

function assertStatusTransition(current: string | null, next: string): void {
  const err = statusTransitionError(current, next);
  if (err) throw new SwitchboardError(err.code, err.message);
}

/**
 * Map one joined delivery row to the wire envelope.
 *
 * SWB-ECON-SERVER-001: extracted so the watermark path and the legacy offset
 * path cannot drift apart — both must return exactly the same envelope for the
 * same row, only the selection strategy differs.
 */
function toEnvelope(r: any): MessageEnvelope {
  let payload: unknown = null;
  try {
    payload = JSON.parse(r.payload);
  } catch {
    payload = r.payload;
  }
  return {
    id: r.id,
    senderId: r.sender_id,
    projectId: r.project_id,
    recipientType: r.recipient_type,
    recipientId: r.recipient_id,
    kind: r.kind,
    subject: r.subject,
    payload,
    priority: r.priority,
    threadId: r.thread_id,
    replyToId: r.reply_to_id,
    evidenceRefs: r.evidence_refs ? JSON.parse(r.evidence_refs) : null,
    serverCreatedAt: r.created_at,
    deliverySequence: r.sequence,
    deliveryStatus: r.status,
    acknowledgedAt: r.acknowledged_at,
  };
}

export class SwitchboardService {
  private db: DatabaseSession;
  private metrics: MetricsCollector;
  private backupStorage?: BackupStorage;

  constructor(
    db: DatabaseSession,
    metrics: MetricsCollector = MetricsCollector.getInstance(),
    backupStorage?: BackupStorage | null
  ) {
    this.db = db;
    this.metrics = metrics;
    if (backupStorage === null) {
      this.backupStorage = undefined;
    } else {
      this.backupStorage =
        backupStorage ??
        (typeof process !== 'undefined' && process.release?.name === 'node'
          ? new FileBackupStorage()
          : undefined);
    }
  }

  get database(): DatabaseSession {
    return this.db;
  }

  /**
   * Encodes a numeric sequence into an opaque cursor string
   */
  encodeCursor(seq: number): string {
    const json = JSON.stringify({ seq, v: 1 });
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(json, 'utf8').toString('base64');
    }
    return btoa(json);
  }

  /**
   * Decodes an opaque cursor string into a numeric sequence
   */
  /**
   * Strict form for caller-supplied input: null instead of 0 when the value is
   * not a cursor this server could have issued. Accepts the opaque token and a
   * plain numeric string (the legacy tolerance), and nothing else.
   */
  decodeCursorStrict(cursorStr?: string): number | null {
    if (typeof cursorStr !== 'string' || cursorStr === '') return null;
    const valid = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    // Legacy callers may pass a decimal sequence; never coerce booleans,
    // null, fractional values, scientific notation or whitespace to zero.
    if (/^\d+$/.test(cursorStr)) {
      const sequence = Number(cursorStr);
      return valid(sequence) ? sequence : null;
    }
    try {
      const json = typeof Buffer !== 'undefined'
        ? Buffer.from(cursorStr, 'base64').toString('utf8')
        : atob(cursorStr);
      const parsed = JSON.parse(json) as { seq?: unknown; v?: unknown } | null;
      if (parsed?.v !== 1 || !valid(parsed.seq)) return null;
      return this.encodeCursor(parsed.seq) === cursorStr ? parsed.seq : null;
    } catch {
      return null;
    }
  }

  decodeCursor(cursorStr?: string): number {
    return this.decodeCursorStrict(cursorStr) ?? 0;
  }

  /**
   * Send a single message
   */
  async sendMessage(principal: AuthPrincipal, input: OutgoingMessageInput): Promise<StoredReceipt> {
    const start = Date.now();
    try {
      const validated = OutgoingMessageInputSchema.parse(input);
      requireOp(principal, 'sendMessage');
      const isUrgent = validated.priority === 'urgent';
      await BudgetManager.getInstance().enforceBudget(this.db, principal.projectId, isUrgent);

      const receipt = await this.db.transaction(async (tx) => {
        return await this.processSingleMessage(tx, principal, validated);
      });

      this.metrics.recordOperation({
        operation: 'send_message',
        outcome: 'success',
        durationMs: Date.now() - start,
        rowsWritten: receipt.recipientCount + 1,
      });

      await BudgetManager.getInstance().recordUsage(this.db, principal.projectId, {
        requests: 1,
        rowsWritten: receipt.recipientCount + 1,
      });

      return receipt;
    } catch (err: any) {
      this.metrics.recordOperation({
        operation: 'send_message',
        outcome: err instanceof SwitchboardError && err.code === 'CONFLICT' ? 'conflict' : 'error',
        durationMs: Date.now() - start,
      });
      throw err;
    }
  }

  private async processSingleMessage(
    tx: DatabaseSession,
    principal: AuthPrincipal,
    input: OutgoingMessageInput
  ): Promise<StoredReceipt> {
    const now = Date.now();
    const payloadStr = JSON.stringify(input.payload ?? null);
    const payloadBytes = new TextEncoder().encode(payloadStr).length;

    if (payloadBytes > MAX_BODY_BYTES) {
      throw new SwitchboardError(
        'PAYLOAD_TOO_LARGE',
        `Payload size (${payloadBytes} bytes) exceeds limit of ${MAX_BODY_BYTES} bytes`
      );
    }

    const payloadHash = await sha256(payloadStr);
    const envelopeHash = await computeEnvelopeHash(input);

    // 1. Check for existing message with (project_id, sender_id, id) for idempotency/conflict across active AND archived messages
    const existing = await tx.queryFirst<{
      id: string;
      payload_hash: string;
      envelope_hash: string;
      created_at: number;
    }>(
      `SELECT id, payload_hash, envelope_hash, created_at FROM messages
       WHERE project_id = ? AND sender_id = ? AND id = ?
       UNION ALL
       SELECT id, payload_hash, envelope_hash, created_at FROM archived_messages
       WHERE project_id = ? AND sender_id = ? AND id = ?`,
      [principal.projectId, principal.endpointId, input.id, principal.projectId, principal.endpointId, input.id]
    );

    if (existing) {
      if (existing.envelope_hash === envelopeHash) {
        // Idempotent duplicate: count deliveries across active and archived deliveries
        const countRow = await tx.queryFirst<{ cnt: number }>(
          `SELECT COUNT(*) as cnt FROM (
             SELECT id FROM message_deliveries
             WHERE project_id = ? AND sender_id = ? AND message_id = ?
             UNION ALL
             SELECT id FROM archived_deliveries
             WHERE project_id = ? AND sender_id = ? AND message_id = ?
           )`,
          [principal.projectId, principal.endpointId, input.id, principal.projectId, principal.endpointId, input.id]
        );
        this.metrics.recordDuplicateSuppressed();
        return {
          messageId: input.id,
          senderId: principal.endpointId,
          status: 'STORED',
          acceptedAt: existing.created_at,
          recipientCount: countRow?.cnt ?? 1,
          isDuplicate: true,
        };
      } else {
        // Conflict: same message ID reused with differing envelope content
        throw new SwitchboardError(
          'CONFLICT',
          `Message with id '${input.id}' already exists with differing envelope content`
        );
      }
    }

    // 2. Validate replyToId and visibility if provided (across active AND archived messages)
    if (input.replyToId) {
      const parent = await tx.queryFirst<{
        id: string;
        sender_id: string;
        recipient_type: string;
        recipient_id: string;
      }>(
        `SELECT id, sender_id, recipient_type, recipient_id FROM messages WHERE project_id = ? AND id = ?
         UNION ALL
         SELECT id, sender_id, recipient_type, recipient_id FROM archived_messages WHERE project_id = ? AND id = ?`,
        [principal.projectId, input.replyToId, principal.projectId, input.replyToId]
      );
      if (!parent) {
        throw new SwitchboardError(
          'NOT_FOUND',
          `Referenced reply_to_id message '${input.replyToId}' was not found in this project`
        );
      }

      let isVisible = false;
      if (parent.sender_id === principal.endpointId || parent.recipient_id === principal.endpointId) {
        isVisible = true;
      } else if (parent.recipient_type === 'channel') {
        const memberCheck = await tx.queryFirst<{ endpoint_id: string }>(
          `SELECT endpoint_id FROM channel_members WHERE channel_id = ? AND endpoint_id = ?`,
          [parent.recipient_id, principal.endpointId]
        );
        if (memberCheck) isVisible = true;
      }

      if (!isVisible) {
        throw new SwitchboardError(
          'FORBIDDEN',
          `Referenced reply_to_id message '${input.replyToId}' is not accessible to sender`
        );
      }
    }

    // 3. Resolve recipients
    let recipientEndpoints: string[] = [];
    let channelId: string | null = null;

    if (input.recipientType === 'endpoint') {
      const target = await tx.queryFirst<{ id: string }>(
        `SELECT id FROM endpoints WHERE project_id = ? AND id = ?`,
        [principal.projectId, input.recipientId]
      );
      if (!target) {
        throw new SwitchboardError(
          'NOT_FOUND',
          `Recipient endpoint '${input.recipientId}' not found in project '${principal.projectId}'`
        );
      }
      recipientEndpoints = [input.recipientId];
    } else if (input.recipientType === 'channel') {
      const channel = await tx.queryFirst<{ id: string }>(
        `SELECT id FROM channels WHERE project_id = ? AND id = ?`,
        [principal.projectId, input.recipientId]
      );
      if (!channel) {
        throw new SwitchboardError(
          'NOT_FOUND',
          `Channel '${input.recipientId}' not found in project '${principal.projectId}'`
        );
      }
      channelId = input.recipientId;

      // Verify sender is a member of the channel
      const senderMember = await tx.queryFirst<{ endpoint_id: string }>(
        `SELECT endpoint_id FROM channel_members WHERE channel_id = ? AND endpoint_id = ?`,
        [channelId, principal.endpointId]
      );
      if (!senderMember) {
        throw new SwitchboardError(
          'FORBIDDEN',
          `Sender '${principal.endpointId}' is not a member of channel '${channelId}'`
        );
      }

      // Atomic fanout resolution: resolve current members at acceptance time
      const members = await tx.query<{ endpoint_id: string }>(
        `SELECT endpoint_id FROM channel_members WHERE channel_id = ?`,
        [channelId]
      );
      recipientEndpoints = members.map((m) => m.endpoint_id);
    }

    // 4. Insert message
    await tx.execute(
      `INSERT INTO messages
       (id, sender_id, project_id, recipient_type, recipient_id, kind, subject,
        payload, payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id,
        principal.endpointId,
        principal.projectId,
        input.recipientType,
        input.recipientId,
        input.kind,
        input.subject,
        payloadStr,
        payloadHash,
        envelopeHash,
        input.priority ?? 'normal',
        input.threadId ?? null,
        input.replyToId ?? null,
        input.evidenceRefs ? JSON.stringify(input.evidenceRefs) : null,
        now,
      ]
    );

    // 5. Create durable delivery records for each recipient endpoint with monotonic sequence
    for (const recipientId of recipientEndpoints) {
      const seqRow = await tx.queryFirst<{ max_seq: number | null }>(
        `SELECT MAX(seq) as max_seq FROM (
           SELECT last_sequence as seq FROM endpoint_sequences
           WHERE project_id = ? AND recipient_id = ?
           UNION ALL
           SELECT MAX(sequence) as seq FROM message_deliveries
           WHERE project_id = ? AND recipient_id = ?
           UNION ALL
           SELECT MAX(sequence) as seq FROM archived_deliveries
           WHERE project_id = ? AND recipient_id = ?
         )`,
        [
          principal.projectId, recipientId,
          principal.projectId, recipientId,
          principal.projectId, recipientId,
        ]
      );
      const nextSeq = (seqRow?.max_seq ?? 0) + 1;

      await tx.execute(
        `INSERT INTO message_deliveries
         (project_id, message_id, sender_id, recipient_id, channel_id, sequence, status, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, 'STORED', ?)`,
        [principal.projectId, input.id, principal.endpointId, recipientId, channelId, nextSeq, now]
      );

      await tx.execute(
        `INSERT INTO endpoint_sequences (project_id, recipient_id, last_sequence)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id, recipient_id) DO UPDATE SET
           last_sequence = MAX(endpoint_sequences.last_sequence, excluded.last_sequence)`,
        [principal.projectId, recipientId, nextSeq]
      );
    }

    this.metrics.recordMessageAccepted(1);

    return {
      messageId: input.id,
      senderId: principal.endpointId,
      status: 'STORED',
      acceptedAt: now,
      recipientCount: recipientEndpoints.length,
    };
  }

  /**
   * Batch synchronization: outbox, acknowledgements, status update, and inbound delivery
   */
  async sync(principal: AuthPrincipal, request: SyncRequest): Promise<SyncResponse> {
    const start = Date.now();
    try {
      const validated = SyncRequestSchema.parse(request);
      // Empty string is the documented explicit reset used by SwitchboardClient.
      const fromSeq = validated.sinceCursor === undefined || validated.sinceCursor === ''
        ? 0 : this.decodeCursorStrict(validated.sinceCursor);
      if (fromSeq === null) {
        throw new SwitchboardError('INVALID_INPUT', 'sinceCursor is not a cursor this server issued');
      }
      const budgetReport = await BudgetManager.getInstance().getReport(this.db, principal.projectId);

      const result = await this.db.transaction(async (tx) => {
        const storedReceipts: StoredReceipt[] = [];
        const acknowledgedReceipts: AckReceipt[] = [];
        const errors: SyncItemError[] = [];

        // 1. Process outgoing messages (write scope; per-item denial keeps
        // the sync usable for read-only callers)
        if (validated.outgoingMessages && validated.outgoingMessages.length > 0) {
          for (const msg of validated.outgoingMessages) {
            if (!hasScope(principal, 'write')) {
              errors.push({
                id: msg.id,
                code: 'FORBIDDEN',
                message: `Operation 'sendMessage' requires 'write' scope`,
              });
              continue;
            }
            // Budget throttle only restricts non-urgent outgoing messages; inbound delivery and acks never blocked
            if (budgetReport.status === 'EXCEEDED_100' && msg.priority !== 'urgent') {
              errors.push({
                id: msg.id,
                code: 'THROTTLED',
                message: `Daily resource budget for project '${principal.projectId}' exceeded (${budgetReport.highestPercent}%). Throttling non-urgent operations.`,
              });
              continue;
            }
            try {
              const receipt = await this.processSingleMessage(tx, principal, msg);
              storedReceipts.push(receipt);
            } catch (err: any) {
              errors.push({
                id: msg.id,
                code: err instanceof SwitchboardError ? err.code : 'INVALID_INPUT',
                message: err.message ?? 'Failed to store message',
              });
            }
          }
        }

        // 2. Process acknowledgements (write scope; observers must not ack)
        if (validated.acknowledgements && validated.acknowledgements.length > 0) {
          for (const ack of validated.acknowledgements) {
            if (!hasScope(principal, 'write')) {
              errors.push({
                id: ack.messageId,
                code: 'FORBIDDEN',
                message: `Operation 'acknowledge' requires 'write' scope`,
              });
              continue;
            }
            const now = Date.now();
            const delivery = await tx.queryFirst<{ id: number; status: DeliveryStatus }>(
              `SELECT id, status FROM message_deliveries
               WHERE project_id = ? AND recipient_id = ? AND sender_id = ? AND message_id = ?`,
              [principal.projectId, principal.endpointId, ack.senderId, ack.messageId]
            );

            if (delivery) {
              if (delivery.status !== 'ACKNOWLEDGED') {
                await tx.execute(
                  `UPDATE message_deliveries
                   SET status = 'ACKNOWLEDGED', acknowledged_at = ?, acknowledgement_note = ?
                   WHERE id = ?`,
                  [now, ack.note ?? null, delivery.id]
                );
                this.metrics.recordDeliveryAcknowledged();
              }
              acknowledgedReceipts.push({
                messageId: ack.messageId,
                senderId: ack.senderId,
                recipientId: principal.endpointId,
                status: 'ACKNOWLEDGED',
                acknowledgedAt: now,
              });
            } else {
              errors.push({
                id: ack.messageId,
                code: 'NOT_FOUND',
                message: `Delivery record not found for message '${ack.messageId}' from '${ack.senderId}'`,
              });
            }
          }
        }

        // 3. Process status update or piggybacked heartbeat
        const now = Date.now();
        let effectiveStatus: { state: EndpointState; updated_at: number } | undefined;
        if (validated.statusUpdate) {
          StatusUpdateInputSchema.parse(validated.statusUpdate);
          if (!hasScope(principal, 'write')) {
            errors.push({
              id: principal.endpointId,
              code: 'FORBIDDEN',
              message: `Operation 'updateStatus' requires 'write' scope`,
            });
          } else {
            const currentStatus = await tx.queryFirst<{ revision: number; state: string }>(
              `SELECT revision, state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
              [principal.endpointId, principal.projectId]
            );

            const transitionError = statusTransitionError(
              currentStatus?.state ?? null,
              validated.statusUpdate.state
            );
            if (
              validated.statusUpdate.expectedRevision !== undefined &&
              currentStatus &&
              currentStatus.revision !== validated.statusUpdate.expectedRevision
            ) {
              errors.push({
                id: principal.endpointId,
                code: 'CONFLICT',
                message: `Status revision conflict: current revision is ${currentStatus.revision}, expected ${validated.statusUpdate.expectedRevision}`,
              });
            } else if (transitionError) {
              errors.push({
                id: principal.endpointId,
                code: transitionError.code,
                message: transitionError.message,
              });
            } else {
              await tx.execute(
                `INSERT INTO endpoint_status
                 (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
                 VALUES (?, ?, ?, ?, 1, ?, ?, ?)
                 ON CONFLICT(endpoint_id) DO UPDATE SET
                   state = excluded.state,
                   description = excluded.description,
                   revision = endpoint_status.revision + 1,
                   last_heartbeat_at = excluded.last_heartbeat_at,
                   updated_at = excluded.updated_at,
                   updated_by = excluded.updated_by`,
                [
                  principal.endpointId,
                  principal.projectId,
                  validated.statusUpdate.state,
                  validated.statusUpdate.description ?? null,
                  now,
                  now,
                  principal.endpointId,
                ]
              );
              effectiveStatus = { state: validated.statusUpdate.state, updated_at: now };
            }
          }
        }

        // 4. Retrieve inbound messages (read scope; a credential without it
        // completes the sync with an empty inbox and a synthetic error)
        const canRead = hasScope(principal, 'read');
        const limit = Math.min(validated.limit ?? MAX_BATCH_MESSAGES, MAX_BATCH_MESSAGES);

        // Monotonic sequence query
        let querySql = `
          SELECT
            m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
            m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
            m.evidence_refs, m.created_at,
            d.sequence, d.status, d.acknowledged_at
          FROM message_deliveries d
          JOIN messages m ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
          WHERE d.project_id = ? AND d.recipient_id = ? AND d.sequence > ?
        `;

        if (!validated.includeAcknowledged) {
          querySql += ` AND d.status != 'ACKNOWLEDGED'`;
        }

        querySql += ` ORDER BY d.sequence ASC LIMIT ?`;

        const rows = canRead
          ? await tx.query<any>(querySql, [
              principal.projectId,
              principal.endpointId,
              fromSeq,
              limit + 1, // +1 to check hasMore
            ])
          : [];

        let hasMore = rows.length > limit;
        const pageRows = rows.slice(0, limit);

        let maxSeqSeen = fromSeq;
        let aggregateBytes = 0;
        const inboundMessages: MessageEnvelope[] = [];
        let hasUrgentInbound = false;

        for (const r of pageRows) {
          let payload: unknown = null;
          try {
            payload = JSON.parse(r.payload);
          } catch {
            payload = r.payload;
          }

          let evidenceRefs: string[] | null = null;
          if (r.evidence_refs) {
            try {
              evidenceRefs = JSON.parse(r.evidence_refs);
            } catch {
              evidenceRefs = null;
            }
          }

          const envelope: MessageEnvelope = {
            id: r.id,
            senderId: r.sender_id,
            projectId: r.project_id,
            recipientType: r.recipient_type,
            recipientId: r.recipient_id,
            kind: r.kind,
            subject: r.subject,
            payload,
            priority: r.priority,
            threadId: r.thread_id,
            replyToId: r.reply_to_id,
            evidenceRefs,
            serverCreatedAt: r.created_at,
            deliverySequence: r.sequence,
            deliveryStatus: r.status,
            acknowledgedAt: r.acknowledged_at,
          };

          const envBytes = new TextEncoder().encode(JSON.stringify(envelope)).length;
          if (aggregateBytes + envBytes > MAX_AGGREGATE_BATCH_BYTES && inboundMessages.length > 0) {
            // More rows remain even when the SQL page was shorter than limit.
            hasMore = true;
            break;
          }

          aggregateBytes += envBytes;
          inboundMessages.push(envelope);
          if (r.sequence > maxSeqSeen) {
            maxSeqSeen = r.sequence;
          }
          if (r.priority === 'urgent') {
            hasUrgentInbound = true;
          }
        }

        // Check if urgent outgoing occurred
        const hasUrgentOutbound = validated.outgoingMessages?.some((m) => m.priority === 'urgent');

        // Check current endpoint state
        const statusRecord = effectiveStatus ?? await tx.queryFirst<{ state: EndpointState; updated_at: number }>(
          `SELECT state, updated_at FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
          [principal.endpointId, principal.projectId]
        );

        const baseRecommendedNextSyncMs = calculateRecommendedNextSync({
          endpointState: statusRecord?.state ?? 'available',
          awaitingResponseStartMs: statusRecord?.state === 'waiting' ? statusRecord.updated_at : undefined,
          hasUrgentActivity: hasUrgentInbound || hasUrgentOutbound,
          hasUnreadMessages: inboundMessages.length > 0,
          now,
        });

        const recommendedNextSyncMs = Math.round(
          baseRecommendedNextSyncMs * budgetReport.cadenceMultiplier
        );

        // Coalesce passive heartbeats, without consuming the next poll's freshness margin.
        // Explicit status changes still persist immediately, including during fast polling.
        if (!effectiveStatus) {
          const minAge = Math.min(DEFAULT_TIMINGS.heartbeatIntervalMs,
            Math.max(0, DEFAULT_TIMINGS.stalePresenceThresholdMs - recommendedNextSyncMs - 5000));
          await tx.execute(
            `UPDATE endpoint_status SET last_heartbeat_at = ?
             WHERE endpoint_id = ? AND project_id = ? AND last_heartbeat_at <= ?`,
            [now, principal.endpointId, principal.projectId, now - minAge]
          );
        }

        const nextCursor = this.encodeCursor(maxSeqSeen);

        if (!canRead) {
          errors.push({
            id: 'inbound',
            code: 'FORBIDDEN',
            message: `Operation 'sync/inbound' requires 'read' scope`,
          });
        }

        return {
          storedReceipts,
          acknowledgedReceipts,
          inboundMessages,
          errors,
          cursor: nextCursor,
          hasMore,
          serverTime: now,
          recommendedNextSyncMs,
        };
      });

      // Prefer the store's own rows_read for this request; fall back to the
      // inbound count as a labelled estimate rather than claiming zero cost.
      const queryMetrics = this.db.takeQueryMetrics?.();
      const syncRowsRead = queryMetrics?.rowsReadEstimated
        ? Math.max(queryMetrics.rowsRead ?? 0, result.inboundMessages.length)
        : queryMetrics?.rowsRead ?? result.inboundMessages.length;
      const syncRowsReadEstimated = queryMetrics?.rowsRead === undefined || queryMetrics.rowsReadEstimated === true;

      this.metrics.recordOperation({
        operation: 'sync',
        outcome: 'success',
        durationMs: Date.now() - start,
        rowsRead: syncRowsRead,
        rowsWritten: result.storedReceipts.length + result.acknowledgedReceipts.length,
      });

      await BudgetManager.getInstance().recordUsage(this.db, principal.projectId, {
        requests: 1,
        rowsRead: syncRowsRead,
        rowsReadEstimated: syncRowsReadEstimated,
        rowsWritten: result.storedReceipts.length + result.acknowledgedReceipts.length,
      });

      return result;
    } catch (err: any) {
      this.metrics.recordOperation({
        operation: 'sync',
        outcome: 'error',
        durationMs: Date.now() - start,
      });
      throw err;
    }
  }

  /**
   * Bounded read-only view of unacknowledged deliveries
   */
  async getInbox(
    principal: AuthPrincipal,
    options?: { limit?: number; offset?: number; sinceSequence?: number; sinceCursor?: string }
  ): Promise<{
    deliveries: MessageEnvelope[];
    total: number | null;
    hasMore?: boolean;
    nextSince?: number;
    nextCursor?: string;
    /** Present only when the window is under pressure; a floor on client cadence. */
    advice?: { recommendedNextPollMs: number };
  }> {
    requireOp(principal, 'getInbox');
    const limit = options?.limit ?? MAX_BATCH_MESSAGES;
    const offset = options?.offset ?? 0;
    const validInteger = (n: number) => Number.isSafeInteger(n) && n >= 0;
    if (!validInteger(limit) || limit < 1 || limit > MAX_BATCH_MESSAGES ||
        !validInteger(offset) ||
        (options?.sinceSequence !== undefined && !validInteger(options.sinceSequence))) {
      throw new SwitchboardError('INVALID_INPUT', 'limit, offset or since_sequence is outside the allowed integer range');
    }
    // An explicit valid integer wins. A malformed supplied watermark must
    // never silently select the expensive legacy full-mailbox read.
    const watermark = options?.sinceSequence ??
      (options?.sinceCursor === undefined ? null : this.decodeCursorStrict(options.sinceCursor));
    if (options?.sinceSequence === undefined && options?.sinceCursor !== undefined && watermark === null) {
      throw new SwitchboardError('INVALID_INPUT', 'since_cursor is not a cursor this server issued');
    }

    // SWB-ECON-SERVER-001: bounded incremental pull for routine polling.
    //
    // A watermark read is constant-cost: no COUNT and no OFFSET, one bounded
    // range walk over idx_deliveries_recipient_seq, and only the rows actually
    // returned are touched. `limit + 1` is fetched so `hasMore` is proven
    // rather than inferred from a full page.
    //
    // `since_cursor` is the same opaque token `sync` returns, decoded with the
    // existing decodeCursor (which also tolerates a numeric string), so clients
    // that already persist a cursor need no change. An explicit integer
    // `sinceSequence` wins when both are supplied.
    if (watermark !== null) {
      const page = await this.db.query<any>(
        `SELECT
           m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
           m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
           m.evidence_refs, m.created_at,
           d.sequence, d.status, d.acknowledged_at
         FROM message_deliveries d
         JOIN messages m ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
         WHERE d.project_id = ? AND d.recipient_id = ? AND d.status != 'ACKNOWLEDGED' AND d.sequence > ?
         ORDER BY d.sequence ASC
         LIMIT ?`,
        [principal.projectId, principal.endpointId, watermark, limit + 1]
      );

      const hasMore = page.length > limit;
      const bounded = hasMore ? page.slice(0, limit) : page;
      const deliveries = bounded.map(toEnvelope);
      // Last-seen, never max-sequence: a bounded page must not advance the
      // caller past rows it did not receive. An empty page leaves the
      // watermark exactly where the caller put it.
      const nextSince = deliveries.length > 0
        ? Number(bounded[bounded.length - 1].sequence)
        : watermark;

      // Charge the routine read at its real cost: one row update, and the
      // number charged comes from the store rather than the page size.
      const advice = await chargeInboxRead(
        this.db,
        principal,
        deliveries.length + (hasMore ? 1 : 0),
        true
      );

      return {
        deliveries,
        total: null,
        hasMore,
        nextSince,
        nextCursor: this.encodeCursor(nextSince),
        ...(advice ? { advice } : {}),
      };
    }

    const totalRow = await this.db.queryFirst<{ cnt: number }>(
      `SELECT COUNT(*) as cnt FROM message_deliveries
       WHERE project_id = ? AND recipient_id = ? AND status != 'ACKNOWLEDGED'`,
      [principal.projectId, principal.endpointId]
    );

    const rows = await this.db.query<any>(
      `SELECT
         m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
         m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
         m.evidence_refs, m.created_at,
         d.sequence, d.status, d.acknowledged_at
       FROM message_deliveries d
       JOIN messages m ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
       WHERE d.project_id = ? AND d.recipient_id = ? AND d.status != 'ACKNOWLEDGED'
       ORDER BY d.sequence ASC
       LIMIT ? OFFSET ?`,
      [principal.projectId, principal.endpointId, limit, offset]
    );

    const deliveries: MessageEnvelope[] = rows.map(toEnvelope);

    // The legacy explicit read still pays for the COUNT it asked for, so charge
    // the counted rows rather than the page. This is the operator/back-compat
    // path; the routine path is the watermark branch above.
    await chargeInboxRead(this.db, principal, Math.max(totalRow?.cnt ?? 0, rows.length));

    return {
      deliveries,
      total: totalRow?.cnt ?? 0,
    };
  }


  /**
   * Explicit acknowledgement of deliveries (repeat-safe)
   */
  async acknowledge(principal: AuthPrincipal, acks: AckInput[]): Promise<AckReceipt[]> {
    const start = Date.now();
    try {
      requireOp(principal, 'acknowledge');
      const results = await this.db.transaction(async (tx) => {
        const receipts: AckReceipt[] = [];
        const now = Date.now();

        for (const ack of acks) {
          const delivery = await tx.queryFirst<{ id: number; status: DeliveryStatus }>(
            `SELECT id, status FROM message_deliveries
             WHERE project_id = ? AND recipient_id = ? AND sender_id = ? AND message_id = ?`,
            [principal.projectId, principal.endpointId, ack.senderId, ack.messageId]
          );

          if (!delivery) {
            throw new SwitchboardError(
              'NOT_FOUND',
              `Delivery not found for message '${ack.messageId}' from sender '${ack.senderId}'`
            );
          }

          if (delivery.status !== 'ACKNOWLEDGED') {
            await tx.execute(
              `UPDATE message_deliveries
               SET status = 'ACKNOWLEDGED', acknowledged_at = ?, acknowledgement_note = ?
               WHERE id = ?`,
              [now, ack.note ?? null, delivery.id]
            );
            this.metrics.recordDeliveryAcknowledged();
          }

          receipts.push({
            messageId: ack.messageId,
            senderId: ack.senderId,
            recipientId: principal.endpointId,
            status: 'ACKNOWLEDGED',
            acknowledgedAt: now,
          });
        }

        return receipts;
      });

      this.metrics.recordOperation({
        operation: 'acknowledge',
        outcome: 'success',
        durationMs: Date.now() - start,
        rowsWritten: results.length,
      });

      return results;
    } catch (err: any) {
      this.metrics.recordOperation({
        operation: 'acknowledge',
        outcome: 'error',
        durationMs: Date.now() - start,
      });
      throw err;
    }
  }

  /**
   * Get authorized message by ID
   */
  async getMessage(
    principal: AuthPrincipal,
    messageId: string,
    senderId?: string
  ): Promise<MessageEnvelope> {
    requireOp(principal, 'getMessage');
    let sql = `
      SELECT
        m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
        m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
        m.evidence_refs, m.created_at,
        d.sequence, d.status, d.acknowledged_at
      FROM messages m
      LEFT JOIN message_deliveries d
        ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
        AND d.recipient_id = ?
      WHERE m.project_id = ? AND m.id = ?
    `;

    const queryParams: any[] = [principal.endpointId, principal.projectId, messageId];
    if (senderId) {
      sql += ` AND m.sender_id = ?`;
      queryParams.push(senderId);
    }

    let row = await this.db.queryFirst<any>(sql, queryParams);
    if (!row) {
      let archSql = `
        SELECT
          m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
          m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
          m.evidence_refs, m.created_at,
          d.sequence, d.status, d.acknowledged_at
        FROM archived_messages m
        LEFT JOIN archived_deliveries d
          ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
          AND d.recipient_id = ?
        WHERE m.project_id = ? AND m.id = ?
      `;
      const archParams: any[] = [principal.endpointId, principal.projectId, messageId];
      if (senderId) {
        archSql += ` AND m.sender_id = ?`;
        archParams.push(senderId);
      }
      row = await this.db.queryFirst<any>(archSql, archParams);
    }
    if (!row) {
      throw new SwitchboardError('NOT_FOUND', `Message '${messageId}' not found`);
    }

    // Verify visibility: principal must be sender, recipient, or member of channel
    if (row.sender_id !== principal.endpointId && row.recipient_id !== principal.endpointId) {
      if (row.recipient_type === 'channel') {
        const isMember = await this.db.queryFirst<{ channel_id: string }>(
          `SELECT channel_id FROM channel_members WHERE channel_id = ? AND endpoint_id = ?`,
          [row.recipient_id, principal.endpointId]
        );
        if (!isMember) {
          throw new SwitchboardError('FORBIDDEN', 'Access to channel message denied');
        }
      } else {
        throw new SwitchboardError('FORBIDDEN', 'Access to message denied');
      }
    }

    let payload: unknown = null;
    try {
      payload = JSON.parse(row.payload);
    } catch {
      payload = row.payload;
    }

    return {
      id: row.id,
      senderId: row.sender_id,
      projectId: row.project_id,
      recipientType: row.recipient_type,
      recipientId: row.recipient_id,
      kind: row.kind,
      subject: row.subject,
      payload,
      priority: row.priority,
      threadId: row.thread_id,
      replyToId: row.reply_to_id,
      evidenceRefs: row.evidence_refs ? JSON.parse(row.evidence_refs) : null,
      serverCreatedAt: row.created_at,
      deliverySequence: row.sequence ?? 0,
      deliveryStatus: row.status ?? 'STORED',
      acknowledgedAt: row.acknowledged_at,
    };
  }

  /**
   * Get thread messages
   */
  async getThread(
    principal: AuthPrincipal,
    threadId: string,
    limit = 50
  ): Promise<MessageEnvelope[]> {
    requireOp(principal, 'getThread');
    const rows = await this.db.query<any>(
      `SELECT
         m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
         m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
         m.evidence_refs, m.created_at,
         d.sequence, d.status, d.acknowledged_at
       FROM messages m
       LEFT JOIN message_deliveries d
         ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
         AND d.recipient_id = ?
       WHERE m.project_id = ? AND (m.thread_id = ? OR m.id = ?)
       ORDER BY m.created_at ASC
       LIMIT ?`,
      [principal.endpointId, principal.projectId, threadId, threadId, limit]
    );

    return rows.map((r) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        payload = r.payload;
      }
      return {
        id: r.id,
        senderId: r.sender_id,
        projectId: r.project_id,
        recipientType: r.recipient_type,
        recipientId: r.recipient_id,
        kind: r.kind,
        subject: r.subject,
        payload,
        priority: r.priority,
        threadId: r.thread_id,
        replyToId: r.reply_to_id,
        evidenceRefs: r.evidence_refs ? JSON.parse(r.evidence_refs) : null,
        serverCreatedAt: r.created_at,
        deliverySequence: r.sequence ?? 0,
        deliveryStatus: r.status ?? 'STORED',
        acknowledgedAt: r.acknowledged_at,
      };
    });
  }

  /**
   * List endpoints in project and check stale presence.
   *
   * ALPHA-002 (truthful assignability): an identity appears assignable only
   * when it holds ALL of — agent role, available state, fresh presence, a
   * declared-and-accepted receive announcement (endpoint_status.receiving,
   * set by clock-in) and a live server-side credential carrying the 'read'
   * scope. The scope check re-resolves durable credential state on every
   * read, so permission changes after clock-in take effect immediately.
   */
  async listEndpoints(principal: AuthPrincipal): Promise<EndpointStatusRecord[]> {
    requireOp(principal, 'listEndpoints');
    const rows = await this.db.query<any>(
      `SELECT e.id as endpoint_id, e.project_id, e.role, s.state, s.description,
              s.revision, s.last_heartbeat_at, s.updated_at, s.updated_by, s.receiving
       FROM endpoints e
       LEFT JOIN endpoint_status s ON e.id = s.endpoint_id AND e.project_id = s.project_id
       WHERE e.project_id = ?
       ORDER BY e.id ASC`,
      [principal.projectId]
    );

    const credRows = await this.db.query<{ endpoint_id: string; scopes: string }>(
      `SELECT endpoint_id, scopes FROM credentials
       WHERE project_id = ? AND revoked = 0 AND (expires_at IS NULL OR expires_at > ?)`,
      [principal.projectId, Date.now()]
    );
    const liveReadScopes = new Set<string>();
    for (const c of credRows) {
      try {
        if ((JSON.parse(c.scopes) as string[]).includes('read')) liveReadScopes.add(c.endpoint_id);
      } catch {
        // unparseable scope grant proves nothing — fail closed
      }
    }

    const now = Date.now();
    return rows.map((r) => {
      const lastHb = r.last_heartbeat_at ?? r.updated_at ?? 0;
      const stale = isPresenceStale(lastHb, now);
      const state = stale && r.state !== 'offline' ? 'stale' : r.state ?? 'available';
      const receiving = Boolean(r.receiving) && liveReadScopes.has(r.endpoint_id);
      return {
        endpointId: r.endpoint_id,
        projectId: r.project_id,
        role: r.role,
        assignable: r.role === 'agent' && state === 'available' && !stale && receiving,
        receiving,
        state,
        description: r.description ?? null,
        revision: r.revision ?? 1,
        lastHeartbeatAt: lastHb,
        updatedAt: r.updated_at ?? now,
        updatedBy: r.updated_by ?? r.endpoint_id,
        isStale: stale,
      };
    });
  }

  /**
   * Get single endpoint status. Assignability uses the same full gate as
   * listEndpoints (role + available + fresh presence + declared receiving +
   * live 'read' credential), so a single-endpoint view can never disagree
   * with the board.
   */
  async getStatus(principal: AuthPrincipal, endpointId: string): Promise<EndpointStatusRecord> {
    requireOp(principal, 'getStatus');
    const row = await this.db.queryFirst<any>(
      `SELECT s.endpoint_id, s.project_id, s.state, s.description, s.revision,
              s.last_heartbeat_at, s.updated_at, s.updated_by, s.receiving, e.role
       FROM endpoint_status s
       JOIN endpoints e ON e.id = s.endpoint_id AND e.project_id = s.project_id
       WHERE s.endpoint_id = ? AND s.project_id = ?`,
      [endpointId, principal.projectId]
    );

    if (!row) {
      throw new SwitchboardError('NOT_FOUND', `Endpoint '${endpointId}' status not found`);
    }

    const now = Date.now();
    const stale = isPresenceStale(row.last_heartbeat_at, now);
    const receiving = Boolean(row.receiving) && (await hasLiveReadScope(this.db, principal.projectId, endpointId, now));

    return {
      endpointId: row.endpoint_id,
      projectId: row.project_id,
      role: row.role,
      state: stale && row.state !== 'offline' ? 'stale' : row.state,
      description: row.description,
      revision: row.revision,
      lastHeartbeatAt: row.last_heartbeat_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      isStale: stale,
      receiving,
      assignable: row.role === 'agent' && row.state === 'available' && !stale && receiving,
    };
  }

  /**
   * Update latest status snapshot with optimistic concurrency check
   */
  async updateStatus(
    principal: AuthPrincipal,
    input: StatusUpdateInput
  ): Promise<EndpointStatusRecord> {
    const validated = StatusUpdateInputSchema.parse(input);
    requireOp(principal, 'updateStatus');
    const now = Date.now();

    await this.db.transaction(async (tx) => {
      const existing = await tx.queryFirst<{ revision: number; state: string }>(
        `SELECT revision, state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
        [principal.endpointId, principal.projectId]
      );
      assertStatusTransition(existing?.state ?? null, validated.state);

      if (
        validated.expectedRevision !== undefined &&
        existing &&
        existing.revision !== validated.expectedRevision
      ) {
        throw new SwitchboardError(
          'CONFLICT',
          `Revision conflict: expected ${validated.expectedRevision}, current is ${existing.revision}`
        );
      }

      await tx.execute(
        `INSERT INTO endpoint_status
         (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(endpoint_id) DO UPDATE SET
           state = excluded.state,
           description = excluded.description,
           revision = endpoint_status.revision + 1,
           last_heartbeat_at = excluded.last_heartbeat_at,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        [
          principal.endpointId,
          principal.projectId,
          validated.state,
          validated.description ?? null,
          now,
          now,
          principal.endpointId,
        ]
      );
    });

    return await this.getStatus(principal, principal.endpointId);
  }

  /**
   * SWB-CLOCK-IN-001 + ALPHA-002: clock-in establishes real availability.
   * Reuses the standard status path so lifecycle guards apply (suspended or
   * retired identities cannot clock in). Two Alpha-002 corrections:
   *
   * 1. Active work is preserved. Reconnecting must never overwrite busy,
   *    blocked or waiting states while an assignment is unresolved; the
   *    reconnect refreshes presence and keeps the working state. Only
   *    offline, absent or stale presence transitions to available.
   * 2. Receiving readiness is declared AND proven. The clock-in act is the
   *    client's receive-route announcement (a client that has NOT
   *    established a receive route downgrades it with receiving:false),
   *    and the server independently requires a live credential with 'read'
   *    scope — an authenticated identity alone is not evidence of
   *    readiness, and a write-only credential can never receive.
   */
  async clockIn(principal: AuthPrincipal, input?: { receiving?: boolean }): Promise<ClockInResult> {
    requireOp(principal, 'clockIn');
    const declared = input?.receiving !== false;
    const hasReadScope = await hasLiveReadScope(this.db, principal.projectId, principal.endpointId);
    const receiving = declared && hasReadScope;

    const now = Date.now();
    const result = await this.db.transaction(async (tx) => {
      const existing = await tx.queryFirst<{ state: string | null }>(
        `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
        [principal.endpointId, principal.projectId]
      );
      const lifecycle = statusTransitionError(existing?.state ?? null, 'available');
      if (lifecycle) throw new SwitchboardError(lifecycle.code, lifecycle.message);
      const activeWork =
        existing?.state === 'busy' || existing?.state === 'blocked' || existing?.state === 'waiting';
      const state = activeWork ? (existing!.state as EndpointState) : 'available';
      const description = activeWork ? 'Reconnected; active work preserved' : 'Clocked in';
      await tx.execute(
        `INSERT INTO endpoint_status
         (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by, receiving)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(endpoint_id) DO UPDATE SET
           state = excluded.state,
           description = excluded.description,
           revision = endpoint_status.revision + 1,
           last_heartbeat_at = excluded.last_heartbeat_at,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by,
           receiving = excluded.receiving`,
        [
          principal.endpointId,
          principal.projectId,
          state,
          description,
          now,
          now,
          principal.endpointId,
          receiving ? 1 : 0,
        ]
      );
      return state;
    });

    return {
      endpointId: principal.endpointId,
      projectId: principal.projectId,
      state: result,
      receiving,
      assignable: principal.role === 'agent' && result === 'available' && receiving,
      clockedInAt: now,
    };
  }

  /**
   * SWB-CLOCK-IN-001: clock-out withdraws availability only. Credentials,
   * access grants and durable work are preserved — no expiry, no revocation.
   * Returns the unacked-delivery count so the agent can drain its mailbox
   * before going quiet; deliveries continue to accumulate for a clocked-out
   * identity and are received on its next clock-in.
   */
  async clockOut(principal: AuthPrincipal, note?: string): Promise<ClockOutResult> {
    requireOp(principal, 'clockOut');
    const status = await this.updateStatus(principal, {
      state: 'offline',
      description: note ? `Clocked out: ${note}` : 'Clocked out',
    });
    // Bounded count (ALPHA-002): a heavy mailbox must not turn clock-out
    // into a full-table scan. The value is capped at 100 — 100 means "at
    // least 100 outstanding deliveries".
    const unacked = await this.db.queryFirst<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT 1 FROM message_deliveries
         WHERE project_id = ? AND recipient_id = ? AND status != 'ACKNOWLEDGED'
         LIMIT 101
       )`,
      [principal.projectId, principal.endpointId]
    );
    return {
      endpointId: principal.endpointId,
      projectId: principal.projectId,
      state: status.state,
      unackedDeliveries: Math.min(unacked?.cnt ?? 0, 100),
      clockedOutAt: Date.now(),
    };
  }

  /**
   * Get coordination board overview
   */
  async getBoard(principal: AuthPrincipal): Promise<BoardSummary> {
    requireOp(principal, 'getBoard');
    const endpoints = await this.listEndpoints(principal);

    const unackedRow = await this.db.queryFirst<{ cnt: number }>(
      `SELECT COUNT(*) as cnt FROM message_deliveries
       WHERE project_id = ? AND status != 'ACKNOWLEDGED'`,
      [principal.projectId]
    );

    const recentRows = await this.db.query<any>(
      `SELECT
         m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
         m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
         m.evidence_refs, m.created_at,
         d.sequence, d.status, d.acknowledged_at
       FROM messages m
       LEFT JOIN message_deliveries d
         ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
       WHERE m.project_id = ?
       ORDER BY m.created_at DESC
       LIMIT 20`,
      [principal.projectId]
    );

    const recentMessages: MessageEnvelope[] = recentRows.map((r) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        payload = r.payload;
      }
      return {
        id: r.id,
        senderId: r.sender_id,
        projectId: r.project_id,
        recipientType: r.recipient_type,
        recipientId: r.recipient_id,
        kind: r.kind,
        subject: r.subject,
        payload,
        priority: r.priority,
        threadId: r.thread_id,
        replyToId: r.reply_to_id,
        evidenceRefs: r.evidence_refs ? JSON.parse(r.evidence_refs) : null,
        serverCreatedAt: r.created_at,
        deliverySequence: r.sequence ?? 0,
        deliveryStatus: r.status ?? 'STORED',
        acknowledgedAt: r.acknowledged_at,
      };
    });

    const errorRows = await this.db.query<any>(
      `SELECT id, action, details, created_at FROM audit_log
       WHERE project_id = ? AND action LIKE '%error%'
       ORDER BY id DESC LIMIT 10`,
      [principal.projectId]
    );

    return {
      projectId: principal.projectId,
      serverTime: Date.now(),
      endpoints,
      unackedCount: unackedRow?.cnt ?? 0,
      recentMessages,
      recentErrors: errorRows.map((e) => ({
        id: e.id,
        action: e.action,
        details: e.details,
        createdAt: e.created_at,
      })),
    };
  }

  /**
   * Export all data for project with checksum
   */
  async exportData(principal: AuthPrincipal): Promise<ExportData> {
    requireOp(principal, 'exportData');
    const projects = await this.db.query<any>(`SELECT id, name, created_at FROM projects WHERE id = ?`, [
      principal.projectId,
    ]);
    const endpoints = await this.db.query<any>(
      `SELECT id, project_id, name, role, created_at FROM endpoints WHERE project_id = ?`,
      [principal.projectId]
    );
    const channels = await this.db.query<any>(
      `SELECT id, project_id, name, created_at FROM channels WHERE project_id = ?`,
      [principal.projectId]
    );
    const channelMembers = await this.db.query<any>(
      `SELECT cm.channel_id, cm.endpoint_id, cm.joined_at
       FROM channel_members cm
       JOIN channels c ON cm.channel_id = c.id
       WHERE c.project_id = ?`,
      [principal.projectId]
    );
    const messages = await this.db.query<any>(
      `SELECT id, sender_id, project_id, recipient_type, recipient_id, kind, subject,
              payload, payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs, created_at
       FROM messages WHERE project_id = ? ORDER BY internal_id ASC`,
      [principal.projectId]
    );
    const deliveries = await this.db.query<any>(
      `SELECT id, project_id, message_id, sender_id, recipient_id, channel_id,
              sequence, status, delivered_at, received_at, acknowledged_at, acknowledgement_note
       FROM message_deliveries WHERE project_id = ? ORDER BY id ASC`,
      [principal.projectId]
    );
    const statuses = await this.db.query<any>(
      `SELECT endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by
       FROM endpoint_status WHERE project_id = ?`,
      [principal.projectId]
    );
    const archivedMessages = await this.db.query<any>(
      `SELECT id, sender_id, project_id, recipient_type, recipient_id, kind, subject,
              payload, payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs, created_at, archived_at
       FROM archived_messages WHERE project_id = ?`,
      [principal.projectId]
    );
    const workItems = await this.db.query<any>(
      `SELECT project_id, id, state, resolution_reason, priority, objective, scope_refs,
              acceptance_criteria, evidence_refs, depends_on, commissioner_id, commissioner_role,
              executor_id, claimed_at, submitted_at, resolved_at, resolved_by, thread_id,
              source_message_id, replaces_work_id, superseded_by_work_id, stop_requested_at,
              stop_requested_by, stop_reason, stop_handoff_at, reconciliation_deferred,
              archived_at, revision, last_event_seq, created_at, updated_at
       FROM work_items WHERE project_id = ? ORDER BY created_at ASC, id ASC`,
      [principal.projectId]
    ).catch(() => []);
    const workEvents = await this.db.query<any>(
      `SELECT project_id, work_id, seq, event_type, from_state, to_state, actor_id,
              actor_role, reason, note, evidence_refs, operation_id, expected_revision,
              resulting_revision, resulting_resolution_reason, operation_hash, created_at
       FROM work_events WHERE project_id = ? ORDER BY work_id ASC, seq ASC`,
      [principal.projectId]
    ).catch(() => []);
    const archivedDeliveries = await this.db.query<any>(
      `SELECT id, project_id, message_id, sender_id, recipient_id, channel_id,
              sequence, status, delivered_at, received_at, acknowledged_at, acknowledgement_note,
              dead_letter_reason, dead_letter_at, archived_at
       FROM archived_deliveries WHERE project_id = ?`,
      [principal.projectId]
    );

    const exportPayload: Omit<ExportData, 'checksumSha256'> = {
      version: '0.1.0',
      exportedAt: Date.now(),
      projectId: principal.projectId,
      projects: projects.map((p) => ({ id: p.id, name: p.name, createdAt: p.created_at })),
      endpoints: endpoints.map((e) => ({
        id: e.id,
        projectId: e.project_id,
        name: e.name,
        role: e.role,
        createdAt: e.created_at,
      })),
      channels: channels.map((c) => ({ id: c.id, projectId: c.project_id, name: c.name, createdAt: c.created_at })),
      channelMembers: channelMembers.map((cm) => ({
        channelId: cm.channel_id,
        endpointId: cm.endpoint_id,
        joinedAt: cm.joined_at,
      })),
      messages: messages.map((m) => ({
        id: m.id,
        senderId: m.sender_id,
        projectId: m.project_id,
        recipientType: m.recipient_type,
        recipientId: m.recipient_id,
        kind: m.kind,
        subject: m.subject,
        payload: m.payload,
        payloadHash: m.payload_hash,
        envelopeHash: m.envelope_hash ?? m.payload_hash,
        priority: m.priority,
        threadId: m.thread_id,
        replyToId: m.reply_to_id,
        evidenceRefs: m.evidence_refs ? JSON.parse(m.evidence_refs) : null,
        createdAt: m.created_at,
      })),
      deliveries: deliveries.map((d) => ({
        id: d.id,
        projectId: d.project_id,
        messageId: d.message_id,
        senderId: d.sender_id,
        recipientId: d.recipient_id,
        channelId: d.channel_id,
        sequence: d.sequence,
        status: d.status,
        deliveredAt: d.delivered_at,
        receivedAt: d.received_at,
        acknowledgedAt: d.acknowledged_at,
        acknowledgementNote: d.acknowledgement_note,
      })),
      statuses: statuses.map((s) => ({
        endpointId: s.endpoint_id,
        projectId: s.project_id,
        state: s.state,
        description: s.description,
        revision: s.revision,
        lastHeartbeatAt: s.last_heartbeat_at,
        updatedAt: s.updated_at,
        updatedBy: s.updated_by,
      })),
      workItems: workItems.map((w) => ({
        projectId: w.project_id,
        id: w.id,
        state: w.state,
        resolutionReason: w.resolution_reason ?? null,
        priority: w.priority,
        objective: w.objective,
        scopeRefs: w.scope_refs ?? null,
        acceptanceCriteria: w.acceptance_criteria ?? null,
        evidenceRefs: w.evidence_refs ?? null,
        dependsOn: w.depends_on ?? null,
        commissionerId: w.commissioner_id,
        commissionerRole: w.commissioner_role,
        executorId: w.executor_id ?? null,
        claimedAt: w.claimed_at ?? null,
        submittedAt: w.submitted_at ?? null,
        resolvedAt: w.resolved_at ?? null,
        resolvedBy: w.resolved_by ?? null,
        threadId: w.thread_id ?? null,
        sourceMessageId: w.source_message_id ?? null,
        replacesWorkId: w.replaces_work_id ?? null,
        supersededByWorkId: w.superseded_by_work_id ?? null,
        stopRequestedAt: w.stop_requested_at ?? null,
        stopRequestedBy: w.stop_requested_by ?? null,
        stopReason: w.stop_reason ?? null,
        stopHandoffAt: w.stop_handoff_at ?? null,
        reconciliationDeferred: Number(w.reconciliation_deferred ?? 0),
        archivedAt: w.archived_at ?? null,
        revision: Number(w.revision),
        lastEventSeq: Number(w.last_event_seq),
        createdAt: Number(w.created_at),
        updatedAt: Number(w.updated_at),
      })),
      workEvents: workEvents.map((e) => ({
        projectId: e.project_id,
        workId: e.work_id,
        seq: Number(e.seq),
        eventType: e.event_type,
        fromState: e.from_state ?? null,
        toState: e.to_state,
        actorId: e.actor_id,
        actorRole: e.actor_role,
        reason: e.reason ?? null,
        note: e.note ?? null,
        evidenceRefs: e.evidence_refs ?? null,
        operationId: e.operation_id,
        expectedRevision: e.expected_revision ?? null,
        resultingRevision: Number(e.resulting_revision),
        resultingResolutionReason: e.resulting_resolution_reason ?? null,
        operationHash: e.operation_hash ?? null,
        createdAt: Number(e.created_at),
      })),
      archivedMessages: archivedMessages.map((m) => ({
        id: m.id,
        senderId: m.sender_id,
        projectId: m.project_id,
        recipientType: m.recipient_type,
        recipientId: m.recipient_id,
        kind: m.kind,
        subject: m.subject,
        payload: m.payload,
        payloadHash: m.payload_hash,
        envelopeHash: m.envelope_hash ?? m.payload_hash,
        priority: m.priority,
        threadId: m.thread_id,
        replyToId: m.reply_to_id,
        evidenceRefs: m.evidence_refs ? JSON.parse(m.evidence_refs) : null,
        createdAt: m.created_at,
        archivedAt: m.archived_at,
      })),
      archivedDeliveries: archivedDeliveries.map((d) => ({
        id: d.id,
        projectId: d.project_id,
        messageId: d.message_id,
        senderId: d.sender_id,
        recipientId: d.recipient_id,
        channelId: d.channel_id,
        sequence: d.sequence,
        status: d.status,
        deliveredAt: d.delivered_at,
        receivedAt: d.received_at,
        acknowledgedAt: d.acknowledged_at,
        acknowledgementNote: d.acknowledgement_note,
        deadLetterReason: d.dead_letter_reason,
        deadLetterAt: d.dead_letter_at,
        archivedAt: d.archived_at,
      })),
    };

    const checksum = await sha256(JSON.stringify(exportPayload));
    return {
      ...exportPayload,
      checksumSha256: checksum,
    };
  }

  /**
   * Import data and restore state with integrity verification
   */
  async importData(principal: AuthPrincipal, data: ExportData): Promise<{ importedCount: number }> {
    requireAdmin(principal, 'importData');
    requireOp(principal, 'importData');
    const { checksumSha256, ...dataWithoutChecksum } = data;
    const computedChecksum = await sha256(JSON.stringify(dataWithoutChecksum));

    if (checksumSha256 !== computedChecksum) {
      throw new SwitchboardError(
        'INVALID_INPUT',
        'Data integrity failure: checksum mismatch during import'
      );
    }

    if (data.projectId !== principal.projectId && principal.role !== 'admin') {
      throw new SwitchboardError(
        'FORBIDDEN',
        `Cannot import data for project '${data.projectId}' under project '${principal.projectId}'`
      );
    }

    let count = 0;
    await this.db.transaction(async (tx) => {
      // 1. Projects
      for (const p of data.projects) {
        await tx.execute(
          `INSERT OR REPLACE INTO projects (id, name, created_at) VALUES (?, ?, ?)`,
          [p.id, p.name, p.createdAt]
        );
      }

      // 2. Endpoints
      for (const e of data.endpoints) {
        await tx.execute(
          `INSERT OR REPLACE INTO endpoints (id, project_id, name, role, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          [e.id, e.projectId, e.name, e.role, e.createdAt]
        );
      }

      // 3. Channels
      for (const c of data.channels) {
        await tx.execute(
          `INSERT OR REPLACE INTO channels (id, project_id, name, created_at)
           VALUES (?, ?, ?, ?)`,
          [c.id, c.projectId, c.name, c.createdAt]
        );
      }

      // 4. Channel Members
      for (const cm of data.channelMembers) {
        await tx.execute(
          `INSERT OR REPLACE INTO channel_members (channel_id, endpoint_id, joined_at)
           VALUES (?, ?, ?)`,
          [cm.channelId, cm.endpointId, cm.joinedAt]
        );
      }

      // 5. Messages
      for (const m of data.messages) {
        await tx.execute(
          `INSERT OR REPLACE INTO messages
           (id, sender_id, project_id, recipient_type, recipient_id, kind, subject,
            payload, payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            m.id,
            m.senderId,
            m.projectId,
            m.recipientType,
            m.recipientId,
            m.kind,
            m.subject,
            m.payload,
            m.payloadHash,
            m.envelopeHash ?? m.payloadHash,
            m.priority,
            m.threadId ?? null,
            m.replyToId ?? null,
            m.evidenceRefs ? JSON.stringify(m.evidenceRefs) : null,
            m.createdAt,
          ]
        );
        count++;
      }

      // 6. Deliveries
      for (const d of data.deliveries) {
        await tx.execute(
          `INSERT OR REPLACE INTO message_deliveries
           (id, project_id, message_id, sender_id, recipient_id, channel_id, sequence, status, delivered_at, received_at, acknowledged_at, acknowledgement_note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            d.id,
            d.projectId,
            d.messageId,
            d.senderId,
            d.recipientId,
            d.channelId ?? null,
            d.sequence,
            d.status,
            d.deliveredAt,
            d.receivedAt ?? null,
            d.acknowledgedAt ?? null,
            d.acknowledgementNote ?? null,
          ]
        );
      }

      // 7. Statuses
      for (const s of data.statuses) {
        await tx.execute(
          `INSERT OR REPLACE INTO endpoint_status
           (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            s.endpointId,
            s.projectId,
            s.state,
            s.description ?? null,
            s.revision,
            s.lastHeartbeatAt,
            s.updatedAt,
            s.updatedBy,
          ]
        );
      }

      // 8. Archived Messages
      if (data.archivedMessages) {
        for (const m of data.archivedMessages) {
          await tx.execute(
            `INSERT OR REPLACE INTO archived_messages
             (id, sender_id, project_id, recipient_type, recipient_id, kind, subject,
              payload, payload_hash, envelope_hash, priority, thread_id, reply_to_id, evidence_refs, created_at, archived_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              m.id,
              m.senderId,
              m.projectId,
              m.recipientType,
              m.recipientId,
              m.kind,
              m.subject,
              m.payload,
              m.payloadHash,
              m.envelopeHash ?? m.payloadHash,
              m.priority,
              m.threadId ?? null,
              m.replyToId ?? null,
              m.evidenceRefs ? JSON.stringify(m.evidenceRefs) : null,
              m.createdAt,
              (m as any).archivedAt ?? m.createdAt,
            ]
          );
          count++;
        }
      }

      // 9. Archived Deliveries
      if (data.archivedDeliveries) {
        for (const d of data.archivedDeliveries) {
          await tx.execute(
            `INSERT OR REPLACE INTO archived_deliveries
             (id, project_id, message_id, sender_id, recipient_id, channel_id, sequence, status, delivered_at, received_at, acknowledged_at, acknowledgement_note, dead_letter_reason, dead_letter_at, archived_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              d.id,
              d.projectId,
              d.messageId,
              d.senderId,
              d.recipientId,
              d.channelId ?? null,
              d.sequence,
              d.status,
              d.deliveredAt,
              d.receivedAt ?? null,
              d.acknowledgedAt ?? null,
              d.acknowledgementNote ?? null,
              d.deadLetterReason ?? null,
              d.deadLetterAt ?? null,
              d.archivedAt ?? d.deliveredAt,
            ]
          );
        }
      }

      // 10. Work items and their receipt history (INSERT OR REPLACE keeps this
      // import idempotent; rows already present with identical keys are kept).
      // Pre-Sweep exports omit these arrays and restore cleanly without them.
      if (data.workItems) {
        for (const w of data.workItems) {
          await tx.execute(
            `INSERT OR REPLACE INTO work_items
             (project_id, id, state, resolution_reason, priority, objective, scope_refs,
              acceptance_criteria, evidence_refs, depends_on, commissioner_id, commissioner_role,
              executor_id, claimed_at, submitted_at, resolved_at, resolved_by, thread_id,
              source_message_id, replaces_work_id, superseded_by_work_id, stop_requested_at,
              stop_requested_by, stop_reason, stop_handoff_at, reconciliation_deferred,
              archived_at, revision, last_event_seq, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              w.projectId, w.id, w.state, w.resolutionReason ?? null, w.priority, w.objective,
              w.scopeRefs ?? null, w.acceptanceCriteria ?? null, w.evidenceRefs ?? null,
              w.dependsOn ?? null, w.commissionerId, w.commissionerRole, w.executorId ?? null,
              w.claimedAt ?? null, w.submittedAt ?? null, w.resolvedAt ?? null, w.resolvedBy ?? null,
              w.threadId ?? null, w.sourceMessageId ?? null, w.replacesWorkId ?? null,
              w.supersededByWorkId ?? null, w.stopRequestedAt ?? null, w.stopRequestedBy ?? null,
              w.stopReason ?? null, w.stopHandoffAt ?? null, w.reconciliationDeferred ?? 0,
              w.archivedAt ?? null, w.revision, w.lastEventSeq, w.createdAt, w.updatedAt,
            ]
          );
          count++;
        }
      }
      if (data.workEvents) {
        for (const e of data.workEvents) {
          await tx.execute(
            `INSERT OR REPLACE INTO work_events
             (project_id, work_id, seq, event_type, from_state, to_state, actor_id,
              actor_role, reason, note, evidence_refs, operation_id, expected_revision,
              resulting_revision, resulting_resolution_reason, operation_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              e.projectId, e.workId, e.seq, e.eventType, e.fromState ?? null, e.toState,
              e.actorId, e.actorRole, e.reason ?? null, e.note ?? null, e.evidenceRefs ?? null,
              e.operationId, e.expectedRevision ?? null, e.resultingRevision,
              e.resultingResolutionReason ?? null, e.operationHash ?? null, e.createdAt,
            ]
          );
        }
      }

      // 11. Synchronize monotonic endpoint sequences watermark
      await tx.execute(
        `INSERT INTO endpoint_sequences (project_id, recipient_id, last_sequence)
         SELECT project_id, recipient_id, MAX(sequence)
         FROM (
           SELECT project_id, recipient_id, sequence FROM message_deliveries WHERE project_id = ?
           UNION ALL
           SELECT project_id, recipient_id, sequence FROM archived_deliveries WHERE project_id = ?
         )
         GROUP BY project_id, recipient_id
         ON CONFLICT(project_id, recipient_id) DO UPDATE SET
           last_sequence = MAX(endpoint_sequences.last_sequence, excluded.last_sequence)`,
        [data.projectId, data.projectId]
      );
    });

    return { importedCount: count };
  }

  /**
   * Helper to create a channel and add initial members
   */
  async createChannel(
    principal: AuthPrincipal,
    channelId: string,
    name: string,
    initialMembers: string[] = []
  ): Promise<void> {
    requireOp(principal, 'createChannel');
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      await tx.execute(
        `INSERT INTO channels (id, project_id, name, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
        [channelId, principal.projectId, name, now]
      );

      // Add creator as member
      const membersToAdd = Array.from(new Set([principal.endpointId, ...initialMembers]));
      for (const memberId of membersToAdd) {
        await tx.execute(
          `INSERT OR IGNORE INTO channel_members (channel_id, endpoint_id, joined_at)
           VALUES (?, ?, ?)`,
          [channelId, memberId, now]
        );
      }
    });
  }

  /**
   * Add a member to an existing channel
   */
  async addChannelMember(
    principal: AuthPrincipal,
    channelId: string,
    endpointId: string
  ): Promise<void> {
    requireOp(principal, 'addChannelMember');
    const channel = await this.db.queryFirst<{ id: string }>(
      `SELECT id FROM channels WHERE id = ? AND project_id = ?`,
      [channelId, principal.projectId]
    );
    if (!channel) {
      throw new SwitchboardError('NOT_FOUND', `Channel '${channelId}' not found`);
    }

    const endpoint = await this.db.queryFirst<{ id: string }>(
      `SELECT id FROM endpoints WHERE id = ? AND project_id = ?`,
      [endpointId, principal.projectId]
    );
    if (!endpoint) {
      throw new SwitchboardError('NOT_FOUND', `Endpoint '${endpointId}' not found`);
    }

    await this.db.execute(
      `INSERT OR IGNORE INTO channel_members (channel_id, endpoint_id, joined_at)
       VALUES (?, ?, ?)`,
      [channelId, endpointId, Date.now()]
    );
  }

  /**
   * Bounded view of dead-lettered deliveries
   */
  async getDeadLetters(
    principal: AuthPrincipal,
    options?: { limit?: number; offset?: number }
  ): Promise<{ deadLetters: MessageEnvelope[]; total: number }> {
    requireOp(principal, 'getDeadLetters');
    const limit = Math.min(options?.limit ?? MAX_BATCH_MESSAGES, MAX_BATCH_MESSAGES);
    const offset = options?.offset ?? 0;

    let totalSql = `SELECT COUNT(*) as cnt FROM message_deliveries WHERE project_id = ? AND status = 'DEAD_LETTER'`;
    let querySql = `
      SELECT
        m.id, m.sender_id, m.project_id, m.recipient_type, m.recipient_id,
        m.kind, m.subject, m.payload, m.priority, m.thread_id, m.reply_to_id,
        m.evidence_refs, m.created_at,
        d.sequence, d.status, d.acknowledged_at, d.dead_letter_reason, d.dead_letter_at
      FROM message_deliveries d
      JOIN messages m ON d.project_id = m.project_id AND d.sender_id = m.sender_id AND d.message_id = m.id
      WHERE d.project_id = ? AND d.status = 'DEAD_LETTER'
    `;
    const params: unknown[] = [principal.projectId];
    if (principal.role !== 'admin') {
      totalSql += ` AND (recipient_id = ? OR sender_id = ?)`;
      querySql += ` AND (d.recipient_id = ? OR d.sender_id = ?)`;
      params.push(principal.endpointId, principal.endpointId);
    }

    const totalRow = await this.db.queryFirst<{ cnt: number }>(totalSql, params);

    querySql += ` ORDER BY d.sequence DESC LIMIT ? OFFSET ?`;
    const queryParams = [...params, limit, offset];
    const rows = await this.db.query<any>(querySql, queryParams);

    const deadLetters: MessageEnvelope[] = rows.map((r) => {
      let payload: unknown = null;
      try {
        payload = JSON.parse(r.payload);
      } catch {
        payload = r.payload;
      }
      return {
        id: r.id,
        senderId: r.sender_id,
        projectId: r.project_id,
        recipientType: r.recipient_type,
        recipientId: r.recipient_id,
        kind: r.kind,
        subject: r.subject,
        payload,
        priority: r.priority,
        threadId: r.thread_id,
        replyToId: r.reply_to_id,
        evidenceRefs: r.evidence_refs ? JSON.parse(r.evidence_refs) : null,
        serverCreatedAt: r.created_at,
        deliverySequence: r.sequence,
        deliveryStatus: r.status,
        acknowledgedAt: r.acknowledged_at,
        deadLetterReason: r.dead_letter_reason,
        deadLetterAt: r.dead_letter_at,
      };
    });

    return {
      deadLetters,
      total: totalRow?.cnt ?? 0,
    };
  }

  /**
   * Requeue a dead-lettered delivery for redelivery
   */
  async requeueDeadLetter(
    principal: AuthPrincipal,
    deliveryId: number | string
  ): Promise<{ success: boolean; deliveryId: number; status: 'STORED' }> {
    requireOp(principal, 'requeueDeadLetter');
    const delivery = await this.db.queryFirst<{
      id: number;
      project_id: string;
      sender_id: string;
      recipient_id: string;
      status: string;
    }>(
      `SELECT id, project_id, sender_id, recipient_id, status FROM message_deliveries WHERE id = ? AND project_id = ?`,
      [deliveryId, principal.projectId]
    );

    if (!delivery) {
      throw new SwitchboardError('NOT_FOUND', `Delivery '${deliveryId}' not found`);
    }

    if (delivery.status !== 'DEAD_LETTER') {
      throw new SwitchboardError(
        'INVALID_INPUT',
        `Delivery '${deliveryId}' is in status '${delivery.status}', cannot requeue unless DEAD_LETTER`
      );
    }

    if (
      principal.role !== 'admin' &&
      principal.endpointId !== delivery.sender_id &&
      principal.endpointId !== delivery.recipient_id
    ) {
      throw new SwitchboardError('FORBIDDEN', 'Permission denied to requeue this delivery');
    }

    const now = Date.now();
    await this.db.execute(
      `UPDATE message_deliveries
       SET status = 'STORED', dead_letter_reason = NULL, dead_letter_at = NULL, delivered_at = ?
       WHERE id = ? AND project_id = ?`,
      [now, deliveryId, principal.projectId]
    );

    return {
      success: true,
      deliveryId: Number(deliveryId),
      status: 'STORED',
    };
  }

  /**
   * Retire an endpoint and clean up its active resources
   */
  async retireEndpoint(
    principal: AuthPrincipal,
    targetEndpointId: string,
    reason?: string
  ): Promise<{ endpointId: string; status: 'retired' }> {
    requireAdmin(principal, 'retireEndpoint');
    requireOp(principal, 'retireEndpoint');

    const endpoint = await this.db.queryFirst<{ id: string; project_id: string }>(
      `SELECT id, project_id FROM endpoints WHERE id = ? AND project_id = ?`,
      [targetEndpointId, principal.projectId]
    );
    if (!endpoint) {
      throw new SwitchboardError('NOT_FOUND', `Endpoint '${targetEndpointId}' not found`);
    }

    const now = Date.now();
    const retireReason = reason ?? 'Endpoint retired';

    await this.db.transaction(async (tx) => {
      // 1. Update endpoint status
      await tx.execute(
        `UPDATE endpoint_status
         SET state = 'retired', description = ?, updated_at = ?, updated_by = ?
         WHERE endpoint_id = ? AND project_id = ?`,
        [retireReason, now, principal.endpointId, targetEndpointId, principal.projectId]
      );

      // 2. Revoke all credentials for the endpoint
      await tx.execute(
        `UPDATE credentials SET revoked = 1 WHERE endpoint_id = ? AND project_id = ?`,
        [targetEndpointId, principal.projectId]
      );

      // 3. Remove channel memberships
      await tx.execute(
        `DELETE FROM channel_members WHERE endpoint_id = ?`,
        [targetEndpointId]
      );

      // 4. Dead-letter pending deliveries
      await tx.execute(
        `UPDATE message_deliveries
         SET status = 'DEAD_LETTER', dead_letter_reason = ?, dead_letter_at = ?
         WHERE recipient_id = ? AND project_id = ? AND status = 'STORED'`,
        [retireReason, now, targetEndpointId, principal.projectId]
      );
    });

    return {
      endpointId: targetEndpointId,
      status: 'retired',
    };
  }

  /**
   * Suspend an endpoint: credential-plane enforcement (authenticate rejects
   * tokens of suspended endpoints with SUSPENDED) with presence reflecting
   * the state. An admin may suspend any endpoint; a non-admin may suspend
   * only itself. Suspension is reversible via reactivateEndpoint;
   * credentials are NOT revoked, so reactivation restores service without
   * reissuance. Retired endpoints cannot be suspended (terminal).
   */
  async suspendEndpoint(
    principal: AuthPrincipal,
    targetEndpointId: string,
    reason?: string
  ): Promise<EndpointStatusRecord> {
    requireOp(principal, 'suspendEndpoint');
    const isAdmin = principal.role === 'admin';
    if (!isAdmin && principal.endpointId !== targetEndpointId) {
      throw new SwitchboardError('FORBIDDEN', 'Permission denied to suspend another endpoint');
    }

    const endpoint = await this.db.queryFirst<{ id: string }>(
      `SELECT id FROM endpoints WHERE id = ? AND project_id = ?`,
      [targetEndpointId, principal.projectId]
    );
    if (!endpoint) {
      throw new SwitchboardError('NOT_FOUND', `Endpoint '${targetEndpointId}' not found`);
    }

    const now = Date.now();
    const description = reason ?? 'Endpoint suspended';
    await this.db.transaction(async (tx) => {
      const current = await tx.queryFirst<{ state: string }>(
        `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
        [targetEndpointId, principal.projectId]
      );
      if (current?.state === 'retired') {
        throw new SwitchboardError(
          'FORBIDDEN',
          'Endpoint is retired; a retired endpoint cannot be suspended'
        );
      }
      await tx.execute(
        `INSERT INTO endpoint_status
         (endpoint_id, project_id, state, description, revision, last_heartbeat_at, updated_at, updated_by)
         VALUES (?, ?, 'suspended', ?, 1, ?, ?, ?)
         ON CONFLICT(endpoint_id) DO UPDATE SET
           state = 'suspended',
           description = excluded.description,
           revision = endpoint_status.revision + 1,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        [targetEndpointId, principal.projectId, description, now, now, principal.endpointId]
      );
    });

    return await this.getStatus(principal, targetEndpointId);
  }

  /**
   * Reactivate a suspended endpoint. Admin only: self-reactivation would
   * defeat the purpose of suspension. Retired endpoints are terminal and
   * cannot be reactivated. Reactivating a non-suspended endpoint is a
   * no-op returning current status.
   */
  async reactivateEndpoint(
    principal: AuthPrincipal,
    targetEndpointId: string
  ): Promise<EndpointStatusRecord> {
    requireAdmin(principal, 'reactivateEndpoint');
    requireOp(principal, 'reactivateEndpoint');
    const current = await this.db.queryFirst<{ state: string }>(
      `SELECT state FROM endpoint_status WHERE endpoint_id = ? AND project_id = ?`,
      [targetEndpointId, principal.projectId]
    );
    if (!current) {
      throw new SwitchboardError('NOT_FOUND', `Endpoint '${targetEndpointId}' not found`);
    }
    if (current.state === 'retired') {
      throw new SwitchboardError(
        'FORBIDDEN',
        'Endpoint is retired; reactivation is not permitted'
      );
    }
    if (current.state !== 'suspended') {
      return await this.getStatus(principal, targetEndpointId);
    }
    const now = Date.now();
    await this.db.execute(
      `UPDATE endpoint_status
       SET state = 'available', description = ?, revision = revision + 1,
           last_heartbeat_at = ?, updated_at = ?, updated_by = ?
       WHERE endpoint_id = ? AND project_id = ?`,
      ['Endpoint reactivated', now, now, principal.endpointId, targetEndpointId, principal.projectId]
    );
    return await this.getStatus(principal, targetEndpointId);
  }

  /**
   * Create a scheduled or manual backup with full integrity manifest.
   *
   * Note on Hosting Profiles:
   * - In self-hosted Node.js: backups are persisted externally to local filesystem storage
   *   via FileBackupStorage ('local_external'), providing true out-of-band disaster recovery.
   * - In Cloudflare Workers / D1: backups are recorded into the primary D1 database
   *   table 'backups' ('hosted_database'). Independent hosted disaster recovery outside D1
   *   requires external object storage (e.g. Cloudflare R2), which has not yet been demonstrated.
   *   Until demonstrated, hosted backups remain within primary storage or via admin file export/import.
   */
  async createScheduledBackup(projectId: string): Promise<BackupRecord> {
    const exportData = await this.exportData({
      endpointId: 'system',
      projectId,
      scopes: ['admin'],
      role: 'admin',
    });

    const backupId = `bk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const manifestJson = JSON.stringify(exportData);
    const storageType = this.backupStorage ? 'local_external' : 'hosted_database';

    const record: BackupRecord = {
      id: backupId,
      projectId,
      version: exportData.version,
      checksumSha256: exportData.checksumSha256,
      manifestJson,
      createdAt: now,
      storageType,
    };

    // 1. Primary database table backup
    await this.db.execute(
      `INSERT INTO backups (id, project_id, version, checksum_sha256, manifest_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [backupId, projectId, exportData.version, exportData.checksumSha256, manifestJson, now]
    );

    // 2. Recoverable external backup outside primary database
    if (this.backupStorage) {
      try {
        await this.backupStorage.saveBackup(record);
      } catch (err) {
        console.warn('[Switchboard] External backup save warning:', err);
      }
    }

    return record;
  }

  /**
   * List recorded backups for project across DB and external storage
   */
  async listBackups(principal: AuthPrincipal): Promise<BackupRecord[]> {
    requireAdmin(principal, 'listBackups');
    requireOp(principal, 'listBackups');
    const rows = await this.db.query<{
      id: string;
      project_id: string;
      version: string;
      checksum_sha256: string;
      created_at: number;
    }>(
      `SELECT id, project_id, version, checksum_sha256, created_at
       FROM backups WHERE project_id = ? ORDER BY created_at DESC`,
      [principal.projectId]
    );

    const map = new Map<string, BackupRecord>();
    for (const r of rows) {
      map.set(r.id, {
        id: r.id,
        projectId: r.project_id,
        version: r.version,
        checksumSha256: r.checksum_sha256,
        createdAt: r.created_at,
        storageType: 'hosted_database',
      });
    }

    // Merge external backups outside primary database
    if (this.backupStorage) {
      try {
        const external = await this.backupStorage.listBackups(principal.projectId);
        for (const ext of external) {
          map.set(ext.id, {
            ...ext,
            storageType: 'local_external',
          });
        }
      } catch {
        // Fall back to DB backups
      }
    }

    return Array.from(map.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * Restore database state from a backup (supports DB record or external backup file)
   */
  async restoreFromBackup(
    principal: AuthPrincipal,
    backupId: string
  ): Promise<{ importedCount: number; backupId: string }> {
    requireAdmin(principal, 'restoreFromBackup');
    requireOp(principal, 'restoreFromBackup');

    let manifestJson: string | null = null;
    const row = await this.db.queryFirst<{ manifest_json: string }>(
      `SELECT manifest_json FROM backups WHERE id = ? AND project_id = ?`,
      [backupId, principal.projectId]
    );

    if (row) {
      manifestJson = row.manifest_json;
    } else if (this.backupStorage) {
      // Check external backup storage outside primary database
      const ext = await this.backupStorage.loadBackup(backupId, principal.projectId);
      if (ext?.manifestJson) {
        manifestJson = ext.manifestJson;
      }
    }

    if (!manifestJson) {
      throw new SwitchboardError(
        'NOT_FOUND',
        `Backup '${backupId}' not found in database or external storage`
      );
    }

    const parsed: ExportData = JSON.parse(manifestJson);
    const result = await this.importData(principal, parsed);

    return {
      importedCount: result.importedCount,
      backupId,
    };
  }
}
