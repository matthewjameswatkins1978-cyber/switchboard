export type Priority = 'urgent' | 'normal' | 'low';
export type RecipientType = 'endpoint' | 'channel';
export type DeliveryStatus = 'STORED' | 'RECEIVED' | 'ACKNOWLEDGED' | 'DEAD_LETTER';
export type EndpointState = 'available' | 'busy' | 'waiting' | 'stale' | 'offline' | 'retired' | 'suspended';
export type EndpointRole = 'agent' | 'service' | 'human' | 'admin' | 'observer';

export interface AuthPrincipal {
  endpointId: string;
  projectId: string;
  scopes: string[];
  role: EndpointRole;
  /**
   * ACCESS-001-SWB: true only for an owner-consented steward binding (the
   * OAuth consent flow approved by the owner for a designated steward
   * identity). Never set for bearer credentials; ordinary agents can never
   * self-elevate into access management.
   */
  steward?: boolean;
}

export interface StoredMessage {
  internalId?: number;
  id: string; // client-provided message_id (scoped to sender+project)
  senderId: string;
  projectId: string;
  recipientType: RecipientType;
  recipientId: string;
  kind: string;
  subject: string;
  payload: string; // JSON serialized string
  payloadHash: string; // SHA-256 of payload
  envelopeHash: string; // SHA-256 of full immutable envelope
  priority: Priority;
  threadId: string | null;
  replyToId: string | null;
  evidenceRefs: string[] | null;
  createdAt: number; // server epoch ms
}

export interface MessageEnvelope {
  id: string;
  senderId: string;
  projectId: string;
  recipientType: RecipientType;
  recipientId: string;
  kind: string;
  subject: string;
  payload: unknown;
  priority: Priority;
  threadId?: string | null;
  replyToId?: string | null;
  evidenceRefs?: string[] | null;
  serverCreatedAt: number;
  deliverySequence: number;
  deliveryStatus: DeliveryStatus;
  acknowledgedAt?: number | null;
  deadLetterReason?: string | null;
  deadLetterAt?: number | null;
}

export interface BackupRecord {
  id: string;
  projectId: string;
  version: string;
  checksumSha256: string;
  manifestJson?: string;
  createdAt: number;
  storageType?: 'local_external' | 'hosted_database';
}

export interface StoredReceipt {
  messageId: string;
  senderId: string;
  status: 'STORED';
  acceptedAt: number;
  recipientCount: number;
  isDuplicate?: boolean;
}

export interface AckReceipt {
  messageId: string;
  senderId: string;
  recipientId: string;
  status: 'ACKNOWLEDGED';
  acknowledgedAt: number;
}

export interface EndpointStatusRecord {
  endpointId: string;
  projectId: string;
  state: EndpointState;
  description: string | null;
  revision: number;
  lastHeartbeatAt: number;
  updatedAt: number;
  updatedBy: string;
  isStale?: boolean;
  /**
   * SWB-CLOCK-IN-001: identity role and computed readiness. Enrolled is NOT
   * ready: assignable is true only for agent identities whose announced state
   * is 'available' and whose presence is not stale. Undefined on pre-update
   * records and import payloads, so old consumers are unaffected.
   *
   * ALPHA-002 (truthful assignability): assignable additionally requires a
   * declared-and-accepted receive announcement (receiving) and a live
   * server-side credential carrying the 'read' scope — a write-only agent
   * or one that never established a receive route is never assignable.
   */
  role?: EndpointRole;
  assignable?: boolean;
  /**
   * ALPHA-002: true only when the identity's clock-in receive declaration
   * is accepted AND a live credential currently carries the 'read' scope.
   * Re-resolved from durable state on every read. Undefined on pre-update
   * records and import payloads.
   */
  receiving?: boolean;
}

/**
 * SWB-CLOCK-IN-001: clock-in establishes real availability. Enrolled or
 * connected is not ready — only an explicit clock-in (or the piggybacked
 * statusUpdate it replaces) makes an identity assignable. Receiving reports
 * the accepted receive readiness: the clock-in declaration AND a live
 * 'read'-scoped credential, re-resolved server-side (ALPHA-002).
 */
export interface ClockInResult {
  endpointId: string;
  projectId: string;
  state: EndpointState;
  receiving: boolean;
  assignable: boolean;
  clockedInAt: number;
}

/**
 * SWB-CLOCK-IN-001: clock-out preserves credentials and durable work. It
 * only withdraws availability (state 'offline'); tokens, grants and mailbox
 * contents are untouched, and the unacked-delivery count is returned so the
 * agent can drain before going quiet. Clocking out never expires anything.
 * ALPHA-002: the count is bounded — capped at 100; 100 means "at least 100".
 */
export interface ClockOutResult {
  endpointId: string;
  projectId: string;
  state: EndpointState;
  unackedDeliveries: number;
  clockedOutAt: number;
}

export interface SyncRequest {
  sinceCursor?: string;
  limit?: number; // max 32
  includeAcknowledged?: boolean;
  outgoingMessages?: OutgoingMessageInput[];
  acknowledgements?: AckInput[];
  statusUpdate?: StatusUpdateInput;
}

export interface OutgoingMessageInput {
  id: string; // client idempotency key
  recipientType: RecipientType;
  recipientId: string;
  kind: string;
  subject: string;
  payload: unknown; // serialized JSON, max 32 KiB
  priority?: Priority;
  threadId?: string | null;
  replyToId?: string | null;
  evidenceRefs?: string[] | null;
}

export interface AckInput {
  messageId: string;
  senderId: string;
  note?: string;
}

export interface StatusUpdateInput {
  state: EndpointState;
  description?: string | null;
  expectedRevision?: number; // optimistic concurrency check
}

export interface SyncItemError {
  id: string;
  code: string;
  message: string;
}

export interface SyncResponse {
  storedReceipts: StoredReceipt[];
  acknowledgedReceipts: AckReceipt[];
  inboundMessages: MessageEnvelope[];
  errors: SyncItemError[];
  cursor: string;
  hasMore: boolean;
  serverTime: number;
  recommendedNextSyncMs: number;
}

export interface BoardSummary {
  projectId: string;
  serverTime: number;
  endpoints: EndpointStatusRecord[];
  unackedCount: number;
  recentMessages: MessageEnvelope[];
  recentErrors: Array<{ id: number; action: string; details: string; createdAt: number }>;
}

export interface ExportData {
  version: string;
  exportedAt: number;
  projectId: string;
  projects: Array<{ id: string; name: string; createdAt: number }>;
  endpoints: Array<{ id: string; projectId: string; name: string; role: EndpointRole; createdAt: number }>;
  channels: Array<{ id: string; projectId: string; name: string; createdAt: number }>;
  channelMembers: Array<{ channelId: string; endpointId: string; joinedAt: number }>;
  messages: StoredMessage[];
  deliveries: Array<{
    id: number;
    projectId: string;
    messageId: string;
    senderId: string;
    recipientId: string;
    channelId: string | null;
    sequence: number;
    status: DeliveryStatus;
    deliveredAt: number;
    receivedAt: number | null;
    acknowledgedAt: number | null;
    acknowledgementNote: string | null;
  }>;
  statuses: EndpointStatusRecord[];
  /**
   * Optional work-lifecycle records (SWB-SWEEP-001). Raw row shapes, kept
   * explicit so a backup stays interpretable without domain code. Absent in
   * pre-Sweep exports; import tolerates that and preserves work when present.
   */
  workItems?: Array<{
    projectId: string;
    id: string;
    state: string;
    resolutionReason: string | null;
    priority: Priority;
    objective: string;
    scopeRefs: string | null;
    acceptanceCriteria: string | null;
    evidenceRefs: string | null;
    dependsOn: string | null;
    commissionerId: string;
    commissionerRole: string;
    executorId: string | null;
    claimedAt: number | null;
    submittedAt: number | null;
    resolvedAt: number | null;
    resolvedBy: string | null;
    threadId: string | null;
    sourceMessageId: string | null;
    replacesWorkId: string | null;
    supersededByWorkId: string | null;
    stopRequestedAt: number | null;
    stopRequestedBy: string | null;
    stopReason: string | null;
    stopHandoffAt: number | null;
    reconciliationDeferred: number;
    archivedAt: number | null;
    revision: number;
    lastEventSeq: number;
    createdAt: number;
    updatedAt: number;
  }>;
  workEvents?: Array<{
    projectId: string;
    workId: string;
    seq: number;
    eventType: string;
    fromState: string | null;
    toState: string;
    actorId: string;
    actorRole: string;
    reason: string | null;
    note: string | null;
    evidenceRefs: string | null;
    operationId: string;
    expectedRevision: number | null;
    resultingRevision: number;
    resultingResolutionReason: string | null;
    operationHash: string | null;
    createdAt: number;
  }>;
  archivedMessages?: StoredMessage[];
  archivedDeliveries?: Array<{
    id: number;
    projectId: string;
    messageId: string;
    senderId: string;
    recipientId: string;
    channelId: string | null;
    sequence: number;
    status: DeliveryStatus;
    deliveredAt: number;
    receivedAt: number | null;
    acknowledgedAt: number | null;
    acknowledgementNote: string | null;
    deadLetterReason?: string | null;
    deadLetterAt?: number | null;
    archivedAt: number;
  }>;
  checksumSha256: string;
}
