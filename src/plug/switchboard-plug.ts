import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SwitchboardClient,
  createClientStorage,
  type ClientStorage,
} from '../client/switchboard-client.js';
import type {
  OutgoingMessageInput,
  AckInput,
  StatusUpdateInput,
  SyncResponse,
  MessageEnvelope,
  StoredReceipt,
  AckReceipt,
  EndpointStatusRecord,
  BoardSummary,
  Priority,
  RecipientType,
  EndpointState,
  ClockInResult,
  ClockOutResult,
} from '../core/types.js';
import { resolvePlugConfig, savePlugConfigFile, type PlugConfig, type ResolvedPlugConfig } from './config.js';
import {
  dispatchReceipt,
  intentionToEnvelope,
  resolveTarget as resolveFrontTarget,
  type DispatchReceipt,
  type Intention,
  type Resolution,
} from '../front-of-house.js';
import { getAntigravityCapabilities, type AntigravityCapabilities } from '../adapters/antigravity/capabilities.js';

export interface CompactMessageHeader {
  id: string;
  senderId: string;
  recipientId: string;
  recipientType: RecipientType;
  kind: string;
  subject: string;
  priority: Priority;
  serverCreatedAt: number;
  deliverySequence: number;
  isRead: boolean;
  isAcknowledged: boolean;
  replyToId?: string | null;
  threadId?: string | null;
}

export interface PlugIdentifyResult {
  role: string;
  endpointId: string;
  projectId: string;
  host: string;
  serverUrl: string;
  protocolVersion: number;
  storagePath: string;
  storageType: 'sqlite' | 'file' | 'memory';
  hasToken: boolean;
  tokenSha256?: string;
  stats: {
    outboxCount: number;
    inboxCount: number;
    unreadCount: number;
    pendingAckCount: number;
    consecutiveFailures: number;
    lastError?: string;
    cursor?: string;
  };
  status?: {
    state: EndpointState;
    description?: string | null;
  };
  capabilities: AntigravityCapabilities;
}

export class SwitchboardPlug {
  public readonly config: ResolvedPlugConfig;
  public readonly client: SwitchboardClient;
  private storage: ClientStorage;

  constructor(options?: Partial<PlugConfig>, storage?: ClientStorage) {
    this.config = resolvePlugConfig(options);
    this.storage = storage ?? createClientStorage(this.config.storagePath);
    this.client = new SwitchboardClient({
      baseUrl: this.config.baseUrl,
      token: this.config.token || '',
      endpointId: this.config.endpointId,
      storage: this.storage,
      timeoutMs: this.config.timeoutMs,
      autoFlushUrgent: this.config.autoFlushUrgent,
    });
  }

  /**
   * Return agent identity, host facts, and local mailbox stats
   */
  identify(): PlugIdentifyResult {
    const stats = this.client.getStats();
    const tokenSha256 = this.config.token
      ? crypto.createHash('sha256').update(this.config.token).digest('hex')
      : undefined;
    const isSqlite = this.config.storagePath.endsWith('.sqlite') || this.config.storagePath.endsWith('.db');
    return {
      role: `${this.config.endpointId}/plug`,
      endpointId: this.config.endpointId,
      projectId: this.config.projectId,
      host: `Antigravity 2.29.0 (${process.platform})`,
      serverUrl: this.config.baseUrl,
      protocolVersion: 1,
      storagePath: this.config.storagePath,
      storageType: isSqlite ? 'sqlite' : 'file',
      hasToken: this.config.hasToken,
      tokenSha256,
      stats,
      capabilities: getAntigravityCapabilities(),
    };
  }

  /**
   * Query inbox with progressive disclosure (compact headers by default)
   */
  async getInbox(options?: {
    unreadOnly?: boolean;
    limit?: number;
    offset?: number;
    syncFirst?: boolean;
  }): Promise<{
    messages: CompactMessageHeader[];
    total: number;
    unread: number;
  }> {
    if (options?.syncFirst && this.config.hasToken) {
      try {
        await this.client.sync();
      } catch (err) {
        console.warn('[SwitchboardPlug] Pre-inbox sync failed:', (err as Error).message);
      }
    }

    let all = this.client.getInbox();
    const unreadCount = this.client.getUnreadInbox().length;

    if (options?.unreadOnly) {
      all = all.filter((m) => !this.client.isRead(m.id));
    }

    // Sort newest first by serverCreatedAt/deliverySequence
    all.sort((a, b) => b.deliverySequence - a.deliverySequence);

    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? 32;
    const paged = all.slice(offset, offset + limit);

    const headers: CompactMessageHeader[] = paged.map((m) => ({
      id: m.id,
      senderId: m.senderId,
      recipientId: m.recipientId,
      recipientType: m.recipientType,
      kind: m.kind,
      subject: m.subject,
      priority: m.priority,
      serverCreatedAt: m.serverCreatedAt,
      deliverySequence: m.deliverySequence,
      isRead: this.client.isRead(m.id),
      isAcknowledged: this.client.isAcknowledged(m.senderId, m.id),
      replyToId: m.replyToId,
      threadId: m.threadId,
    }));

    return {
      messages: headers,
      total: all.length,
      unread: unreadCount,
    };
  }

  /**
   * Read full message envelope by ID and mark read locally
   */
  readMessage(messageId: string): MessageEnvelope {
    const msg = this.client.getMessage(messageId);
    if (!msg) {
      throw new Error(`Message not found in local inbox: ${messageId}`);
    }
    this.client.markRead(messageId);
    return msg;
  }

  /**
   * Send an addressed message to an endpoint or channel
   */
  async sendMessage(options: {
    to: string;
    recipientType?: RecipientType;
    subject: string;
    payload: unknown;
    kind?: string;
    priority?: Priority;
    threadId?: string | null;
    replyToId?: string | null;
    evidenceRefs?: string[] | null;
    id?: string;
    immediate?: boolean;
  }): Promise<{ message: OutgoingMessageInput; receipt?: StoredReceipt }> {
    const msg = this.client.createMessage({
      recipientType: options.recipientType ?? 'endpoint',
      recipientId: options.to,
      subject: options.subject,
      payload: options.payload,
      kind: options.kind,
      priority: options.priority,
      threadId: options.threadId,
      replyToId: options.replyToId,
      evidenceRefs: options.evidenceRefs,
      id: options.id,
    });

    if (options.immediate && this.config.hasToken) {
      const receipt = await this.client.sendMessageDirect(msg);
      return { message: msg, receipt };
    }

    this.client.queueMessage(msg);

    if (msg.priority === 'urgent' && this.config.hasToken) {
      try {
        await this.client.sync();
      } catch {
        // queued for next retry
      }
    }

    return { message: msg };
  }

  /**
   * Send a correlated reply to a received message
   */
  async reply(options: {
    replyToId: string;
    subject?: string;
    payload: unknown;
    kind?: string;
    priority?: Priority;
    evidenceRefs?: string[] | null;
    id?: string;
    immediate?: boolean;
  }): Promise<{ message: OutgoingMessageInput; receipt?: StoredReceipt }> {
    const original = this.client.getMessage(options.replyToId);
    if (!original) {
      throw new Error(`Cannot reply: original message ${options.replyToId} not found in inbox`);
    }

    const replyMsg = this.client.createReply(options.replyToId, {
      subject: options.subject,
      payload: options.payload,
      kind: options.kind,
      priority: options.priority,
      evidenceRefs: options.evidenceRefs,
      id: options.id,
    });

    if (options.immediate && this.config.hasToken) {
      const receipt = await this.client.sendMessageDirect(replyMsg);
      return { message: replyMsg, receipt };
    }

    this.client.queueMessage(replyMsg);

    if (replyMsg.priority === 'urgent' && this.config.hasToken) {
      try {
        await this.client.sync();
      } catch {
        // queued for retry
      }
    }

    return { message: replyMsg };
  }

  /**
   * Explicitly acknowledge a message
   */
  async acknowledge(options: {
    messageId: string;
    senderId?: string;
    note?: string;
    immediate?: boolean;
  }): Promise<{ acknowledged: boolean; receipt?: AckReceipt }> {
    let senderId = options.senderId;
    if (!senderId) {
      const msg = this.client.getMessage(options.messageId);
      if (!msg) {
        throw new Error(
          `Cannot determine senderId for message ${options.messageId}; message not found in local inbox. Provide senderId explicitly.`
        );
      }
      senderId = msg.senderId;
    }

    const ackInput: AckInput = {
      messageId: options.messageId,
      senderId,
      note: options.note,
    };

    if (options.immediate && this.config.hasToken) {
      const receipts = await this.client.acknowledgeDirect(ackInput);
      this.client.markRead(options.messageId);
      return { acknowledged: true, receipt: receipts[0] };
    }

    this.client.acknowledgeMessage(options.messageId, senderId, options.note);
    return { acknowledged: true };
  }

  /**
   * SWB-CLOCK-IN-001: announce availability. Enrolled is NOT ready — an
   * identity is receiving-and-assignable only after clocking in (or the
   * piggybacked statusUpdate the runtime already sends on sync).
   * ALPHA-003: the receive declaration is part of the clock-in contract —
   * pass { receiving: false } when no receive route is established.
   */
  async clockIn(options?: { receiving?: boolean }): Promise<ClockInResult> {
    if (!this.config.hasToken) {
      throw new Error('Authentication token not configured. Set SWITCHBOARD_TOKEN.');
    }
    return await this.client.clockInDirect(options);
  }

  /**
   * SWB-CLOCK-IN-001: withdraw availability only. Credentials, grants and
   * mailbox contents are preserved; returns the unacked-delivery count.
   */
  async clockOut(note?: string): Promise<ClockOutResult> {
    if (!this.config.hasToken) {
      throw new Error('Authentication token not configured. Set SWITCHBOARD_TOKEN.');
    }
    return await this.client.clockOutDirect(note);
  }

  /**
   * Trigger an immediate sync cycle
   */
  async sync(): Promise<SyncResponse> {
    if (!this.config.hasToken) {
      throw new Error('Authentication token not configured. Set SWITCHBOARD_TOKEN.');
    }
    return await this.client.sync();
  }

  /**
   * Update operational presence status
   */
  async updateStatus(options: {
    state: EndpointState;
    description?: string;
    immediate?: boolean;
  }): Promise<void> {
    const updateInput: StatusUpdateInput = {
      state: options.state,
      description: options.description ?? null,
    };

    if (options.immediate && this.config.hasToken) {
      await this.client.updateStatusDirect(updateInput);
      return;
    }

    this.client.setStatus(updateInput);
  }

  /**
   * Discover registered endpoints in the project
   */
  async listEndpoints(): Promise<EndpointStatusRecord[]> {
    if (!this.config.hasToken) {
      throw new Error('Authentication token not configured. Set SWITCHBOARD_TOKEN.');
    }
    return await this.client.listEndpointsDirect();
  }

  /**
   * Fetch board coordination overview
   */
  async getBoard(): Promise<BoardSummary> {
    if (!this.config.hasToken) {
      throw new Error('Authentication token not configured. Set SWITCHBOARD_TOKEN.');
    }
    return await this.client.getBoardDirect();
  }

  /**
   * SWB-FRONT-001: resolve a target name/id against the live board into a
   * verified handle (or an actionable refusal). Never guesses. A single
   * target string is tried as an exact id first, then as a friendly name.
   */
  async resolveTarget(query: {
    endpointId?: string;
    name?: string;
    projectId?: string;
    harness?: string;
    freshnessBoundMs?: number;
  }): Promise<Resolution> {
    const records = await this.listEndpoints();
    const snapshots = records.map((e) => ({
      endpointId: e.endpointId,
      projectId: e.projectId,
      state: e.state,
      receiving: e.receiving,
      assignable: e.assignable,
      lastHeartbeatAt: e.lastHeartbeatAt,
      isStale: e.isStale,
    }));
    const first = resolveFrontTarget({ ...query, nowMs: Date.now() }, snapshots);
    if (first.ok || first.code !== 'SWB.FRONT.NOT_FOUND' || !query.endpointId || query.name) return first;
    return resolveFrontTarget({ ...query, endpointId: undefined, name: query.endpointId, nowMs: Date.now() }, snapshots);
  }

  /**
   * SWB-FRONT-001: dispatch by intention. Resolves the target, maps the
   * intention onto its typed envelope, and sends immediately; the returned
   * receipt claims only the evidenced stage (`stored` needs the server
   * receipt — a locally queued message is reported as refused, not stored).
   */
  async dispatchIntention(req: {
    intention: Intention;
    endpointId?: string;
    name?: string;
    id?: string;
    subject?: string;
    payload?: unknown;
    jobId?: string | null;
    attemptId?: string | number | null;
    evidenceDigest?: string | null;
    replyToId?: string | null;
    workId?: string | null;
  }): Promise<DispatchReceipt & { stored?: StoredReceipt; workStop?: { workId: string } }> {
    const messageId = req.id ?? this.client.generateMessageId('front');
    const resolution = await this.resolveTarget({ endpointId: req.endpointId, name: req.name });
    if (!resolution.ok) {
      return {
        stage: 'refused',
        target: { endpointId: req.endpointId ?? req.name ?? 'unresolved', projectId: this.config.projectId },
        messageId,
        jobId: req.jobId ?? null,
        attempt: null,
        failureCode: resolution.code,
        nextAction: resolution.nextAction,
        doctorRef: null,
      };
    }
    const handle = resolution.handle;
    const mapped = intentionToEnvelope({
      intention: req.intention,
      handle,
      messageId,
      subject: req.subject,
      payload: req.payload,
      jobId: req.jobId ?? null,
      attemptId: req.attemptId ?? null,
      evidenceDigest: req.evidenceDigest ?? null,
      replyToId: req.replyToId ?? null,
      workId: req.workId ?? null,
    });
    if (!mapped.ok) {
      return dispatchReceipt({ stage: 'refused', handle, messageId, jobId: req.jobId ?? null, failureCode: mapped.code, nextAction: mapped.nextAction });
    }
    try {
      const { receipt } = await this.sendMessage({
        to: mapped.envelope.recipientId,
        subject: mapped.envelope.subject,
        payload: mapped.envelope.payload,
        kind: mapped.envelope.kind,
        replyToId: mapped.envelope.replyToId,
        id: mapped.envelope.id,
        immediate: true,
      });
      if (!receipt) {
        return dispatchReceipt({
          stage: 'refused', handle, messageId, jobId: req.jobId ?? null,
          failureCode: 'SWB.FRONT.NO_CREDENTIAL',
          nextAction: 'no credential configured; a locally queued message is not a stored dispatch — configure SWITCHBOARD_TOKEN',
        });
      }
      return {
        ...dispatchReceipt({ stage: 'stored', handle, messageId, jobId: req.jobId ?? null }),
        stored: receipt,
        ...(mapped.workStop ? { workStop: mapped.workStop } : {}),
      };
    } catch (err) {
      return dispatchReceipt({
        stage: 'refused', handle, messageId, jobId: req.jobId ?? null,
        failureCode: 'SWB.FRONT.SEND_FAILED',
        nextAction: (err as Error).message,
      });
    }
  }

  // ── SWB-PLUG-001 P1: named-request enrolment (CONNECT.md flow) ────────
  // request → poll (bounded) → redeem with a client-generated credential →
  // store credential in the plug config file (outside any repo) → clock in
  // → doctor. The credential and request token are never printed or logged;
  // a pending enrolment persists in the config file so `sb enrol --resume`
  // completes it without re-requesting.

  private async enrolFetch(path: string, init: { method: string; body?: unknown; enrolToken?: string; authToken?: string }): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { 'X-Switchboard-Protocol': '1' };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.enrolToken) headers['X-Enrol-Token'] = init.enrolToken;
    if (init.authToken) headers.Authorization = `Bearer ${init.authToken}`;
    const res = await fetch(`${this.config.baseUrl}${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  }

  async requestEnrolment(input: { projectId: string; endpointId: string; name: string; reason?: string }): Promise<{ requestId: number; requestToken: string }> {
    const { status, body } = await this.enrolFetch('/api/v1/enrol/request', { method: 'POST', body: input });
    if (status !== 201 || typeof body.requestToken !== 'string' || typeof body.requestId !== 'number') {
      const msg = typeof body.error === 'object' && body.error !== null ? (body.error as Record<string, unknown>).message : undefined;
      throw new Error(`enrolment request failed (HTTP ${status})${typeof msg === 'string' ? `: ${msg}` : ''}`);
    }
    return { requestId: body.requestId, requestToken: body.requestToken };
  }

  async pollEnrolment(requestToken: string): Promise<Record<string, unknown>> {
    const { status, body } = await this.enrolFetch('/api/v1/enrol/request', { method: 'GET', enrolToken: requestToken });
    if (status !== 200) throw new Error(`enrolment poll failed (HTTP ${status})`);
    return body;
  }

  private async redeemAndFinish(pending: { requestToken: string; token: string; endpointId: string; projectId: string }): Promise<Record<string, unknown>> {
    const redeemed = await this.enrolFetch('/api/v1/enrol/redeem', {
      method: 'POST',
      body: { requestToken: pending.requestToken, token: pending.token },
    });
    if (redeemed.status !== 201) {
      const msg = typeof redeemed.body.error === 'object' && redeemed.body.error !== null ? (redeemed.body.error as Record<string, unknown>).message : undefined;
      throw new Error(`enrolment redeem failed (HTTP ${redeemed.status})${typeof msg === 'string' ? `: ${msg}` : ''}`);
    }
    const configPath = savePlugConfigFile({
      token: pending.token,
      endpointId: pending.endpointId,
      projectId: pending.projectId,
      enrolPending: undefined,
    } as Partial<PlugConfig>);
    const client = new SwitchboardClient({
      baseUrl: this.config.baseUrl,
      token: pending.token,
      endpointId: pending.endpointId,
      storage: this.storage,
      timeoutMs: this.config.timeoutMs,
    });
    const clockIn = await client.clockInDirect({});
    return {
      status: 'enrolled',
      endpointId: pending.endpointId,
      projectId: pending.projectId,
      configPath,
      clockIn,
      // Transport doctor (sb doctor) lands with PR #25; clock-in readback is
      // this slice's verification until the stack integrates.
      verifyNext: 'sb doctor',
    };
  }

  private async waitForApproval(requestToken: string, waitMs: number): Promise<Record<string, unknown>> {
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      const polled = await this.pollEnrolment(requestToken);
      if (polled.status !== 'pending' || Date.now() >= deadline) return polled;
      await new Promise((r) => setTimeout(r, Math.min(2_000, deadline - Date.now())));
    }
  }

  /**
   * Start (or resume, when `resume` is set) named-request enrolment.
   * With `waitMs: 0` this makes one request + one poll; approval normally
   * needs an admin decision in between, after which `--resume` finishes.
   */
  async enrol(input: {
    projectId?: string;
    endpointId?: string;
    name?: string;
    reason?: string;
    waitMs?: number;
    resume?: boolean;
  }): Promise<Record<string, unknown>> {
    if (input.resume) {
      // Read the resolved config file directly: loadPlugConfigFile drops
      // unknown keys (including enrolPending) by design.
      let file: Record<string, unknown> = {};
      try {
        file = JSON.parse(fs.readFileSync(this.config.configPath, 'utf8')) as Record<string, unknown>;
      } catch {
        file = {};
      }
      const pending = file.enrolPending as { requestToken: string; token: string; endpointId: string; projectId: string; requestId: number } | undefined;
      if (!pending?.requestToken || !pending?.token) {
        throw new Error('no pending enrolment in plug config; run sb enrol --project <id> --endpoint <id> --name "<name>" first');
      }
      const polled = await this.waitForApproval(pending.requestToken, input.waitMs ?? 0);
      if (polled.status !== 'approved') {
        return { status: String(polled.status ?? 'pending'), requestId: pending.requestId, endpointId: pending.endpointId, projectId: pending.projectId };
      }
      return this.redeemAndFinish({ requestToken: pending.requestToken, token: pending.token, endpointId: pending.endpointId, projectId: pending.projectId });
    }
    if (!input.projectId || !input.endpointId || !input.name) {
      throw new Error('enrol requires --project, --endpoint and --name');
    }
    const token = crypto.randomBytes(32).toString('hex');
    const { requestId, requestToken } = await this.requestEnrolment({
      projectId: input.projectId,
      endpointId: input.endpointId,
      name: input.name,
      reason: input.reason,
    });
    savePlugConfigFile({
      enrolPending: { requestToken, token, endpointId: input.endpointId, projectId: input.projectId, requestId, name: input.name },
    } as unknown as Partial<PlugConfig>);
    const polled = await this.waitForApproval(requestToken, input.waitMs ?? 0);
    if (polled.status !== 'approved') {
      return { status: String(polled.status ?? 'pending'), requestId, endpointId: input.endpointId, projectId: input.projectId, nextAction: 'ask an admin (role admin + admin scope) to approve, then run: sb enrol --resume' };
    }
    return this.redeemAndFinish({ requestToken, token, endpointId: input.endpointId, projectId: input.projectId });
  }

  /**
   * P1 delegated enrolment: mint a new identity through the elected machine
   * enroller (`POST /api/v1/enrol`, server-side `requireEnrolAuthority`).
   * The enroller credential is read from its file (never printed, never
   * stored in plug config); the new identity's own credential is generated
   * here, saved to plug config (unless `save: false`), and clocked in.
   * Enrolment stays within the enroller's project — the returned
   * `projectId` is server truth, not the local config's assumption.
   */
  async enrolViaEnroller(input: {
    endpointId: string;
    name: string;
    enrollerTokenFile?: string;
    save?: boolean;
  }): Promise<Record<string, unknown>> {
    const tokenFile = input.enrollerTokenFile
      ?? process.env.SWITCHBOARD_ENROLLER_TOKEN_FILE
      ?? path.join(os.homedir(), '.pi', 'switchboard', 'enroller.token');
    let enrollerToken = '';
    try {
      enrollerToken = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      throw new Error(`enroller credential not found at ${tokenFile}; create it via the elected-enroller bootstrap (see CONNECT.md) or pass --enroller-token-file`);
    }
    if (!enrollerToken) throw new Error(`enroller credential file ${tokenFile} is empty`);
    const token = crypto.randomBytes(32).toString('hex');
    const { status, body } = await this.enrolFetch('/api/v1/enrol', {
      method: 'POST',
      authToken: enrollerToken,
      body: { id: input.endpointId, name: input.name, token },
    });
    if (status !== 201) {
      const msg = typeof body.error === 'object' && body.error !== null ? (body.error as Record<string, unknown>).message : undefined;
      throw new Error(`delegated enrolment failed (HTTP ${status})${typeof msg === 'string' ? `: ${msg}` : ''}`);
    }
    const projectId = typeof body.projectId === 'string' ? body.projectId : this.config.projectId;
    let configPath: string | undefined;
    if (input.save !== false) {
      configPath = savePlugConfigFile({ token, endpointId: input.endpointId, projectId });
    }
    const client = new SwitchboardClient({
      baseUrl: this.config.baseUrl,
      token,
      endpointId: input.endpointId,
      storage: this.storage,
      timeoutMs: this.config.timeoutMs,
    });
    const clockIn = await client.clockInDirect({});
    return {
      status: 'enrolled',
      via: 'machine-enroller',
      endpointId: typeof body.endpointId === 'string' ? body.endpointId : input.endpointId,
      projectId,
      scopes: body.scopes,
      ...(configPath ? { configPath } : {}),
      clockIn,
      verifyNext: 'sb doctor',
    };
  }

  /**
   * Start an adaptive background daemon
   */
  startDaemon(options?: {
    onMessage?: (msg: MessageEnvelope) => void | Promise<void>;
    stopSignal?: AbortSignal;
  }): () => void {
    if (!this.config.hasToken) {
      throw new Error('Authentication token not configured. Set SWITCHBOARD_TOKEN.');
    }
    return this.client.startAutonomousSync(options?.onMessage, {
      stopSignal: options?.stopSignal,
    });
  }
}
