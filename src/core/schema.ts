import { z } from 'zod';

export const MAX_BODY_BYTES = 32 * 1024; // 32 KiB
export const MAX_BATCH_MESSAGES = 32;
export const MAX_AGGREGATE_BATCH_BYTES = 256 * 1024; // 256 KiB

export const IdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_\-.:]+$/, 'ID must contain only alphanumeric, _, -, ., or : characters');

export const PrioritySchema = z.enum(['urgent', 'normal', 'low']).default('normal');

export const RecipientTypeSchema = z.enum(['endpoint', 'channel']);

export const EndpointStateSchema = z.enum(['available', 'busy', 'waiting', 'stale', 'offline', 'retired', 'suspended']);

export const EndpointRoleSchema = z.enum(['agent', 'service', 'human', 'admin', 'observer']);

export const OutgoingMessageInputSchema = z
  .object({
    id: IdSchema,
    recipientType: RecipientTypeSchema,
    recipientId: IdSchema,
    kind: z.string().min(1).max(128),
    subject: z.string().min(1).max(256),
    payload: z.unknown(),
    priority: PrioritySchema,
    threadId: IdSchema.nullable().optional(),
    replyToId: IdSchema.nullable().optional(),
    evidenceRefs: z.array(z.string().url().or(z.string().min(1).max(512))).max(16).optional(),
  })
  .refine(
    (val) => {
      const json = JSON.stringify(val.payload ?? null);
      return new TextEncoder().encode(json).length <= MAX_BODY_BYTES;
    },
    {
      message: `Payload exceeds maximum size of ${MAX_BODY_BYTES} bytes (32 KiB)`,
      path: ['payload'],
    }
  );

export const AckInputSchema = z.object({
  messageId: IdSchema,
  senderId: IdSchema,
  note: z.string().max(512).optional(),
});

export const StatusUpdateInputSchema = z.object({
  state: EndpointStateSchema,
  description: z.string().max(512).nullable().optional(),
  expectedRevision: z.number().int().min(1).optional(),
});

export const SyncRequestSchema = z
  .object({
    sinceCursor: z.string().optional(),
    limit: z.number().int().min(1).max(MAX_BATCH_MESSAGES).default(MAX_BATCH_MESSAGES),
    includeAcknowledged: z.boolean().default(false),
    outgoingMessages: z.array(OutgoingMessageInputSchema).max(MAX_BATCH_MESSAGES).optional(),
    acknowledgements: z.array(AckInputSchema).max(MAX_BATCH_MESSAGES).optional(),
    statusUpdate: StatusUpdateInputSchema.optional(),
  })
  .refine(
    (val) => {
      const json = JSON.stringify(val);
      return new TextEncoder().encode(json).length <= MAX_AGGREGATE_BATCH_BYTES;
    },
    {
      message: `Sync request exceeds aggregate limit of ${MAX_AGGREGATE_BATCH_BYTES} bytes (256 KiB)`,
    }
  );

export const CreateEndpointSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(128),
  role: EndpointRoleSchema.default('agent'),
  /** ACCESS-001-SWB: never overwrite or resurrect an existing identity. */
  create_only: z.boolean().optional(),
});

// ACCESS-001-SWB: conversational access administration payloads. No role or
// arbitrary scopes are caller-selectable: permissions are a non-empty subset
// of read/write, and the grant scope must equal the operator's own project.
export const AccessGrantInputSchema = z.object({
  scope: IdSchema,
  permissions: z.array(z.enum(['read', 'write'])).min(1).max(2),
});

export const AccessSetSchema = z.object({
  identity_id: IdSchema,
  grants: z.array(AccessGrantInputSchema).max(8),
  mode: z.enum(['exact', 'additive']).default('exact'),
  request_id: z.string().min(1).max(128),
  expected_revision: z.number().int().min(0).optional(),
});

export const AccessGetSchema = z.object({
  identity_id: IdSchema,
});

export const AccessListSchema = z.object({
  identity_id: IdSchema.optional(),
});

/** ACCESS-001-SWB: separate admin consent capability payload. */
export const StewardConsentSchema = z.object({
  identity_id: IdSchema,
  request_id: z.string().min(1).max(128),
});

export const AccessRevokeSchema = z.object({
  identity_id: IdSchema,
  scope: IdSchema.optional(),
  request_id: z.string().min(1).max(128),
  expected_revision: z.number().int().min(0).optional(),
});

export const EnrolEndpointSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(128),
  // Client-generated bearer credential; hashed at rest, never logged.
  token: z.string().min(16).max(256),
});

// SWB-CLOCK-IN-001: universal self-enrolment. An agent with no credential
// anywhere requests a slot by name; the owner approves; the agent completes
// enrolment with its single-use request token plus its own client-generated
// login token.
export const EnrolRequestSchema = z.object({
  projectId: z.string().min(1).max(128),
  endpointId: IdSchema,
  name: z.string().min(1).max(128),
  reason: z.string().max(512).optional(),
});

export const EnrolRedeemSchema = z.object({
  requestToken: z.string().min(16).max(256),
  token: z.string().min(16).max(256),
  name: z.string().min(1).max(128).optional(),
});

export const ClockOutSchema = z.object({
  note: z.string().max(512).optional(),
});

// SWB-ENROL-002: owner enrolment election. Reuses the steward-consent shape
// because it is the same owner approval action, but it is recorded in its own
// column and never changes consent_status. No expiry field exists by design:
// an election is durable until the owner explicitly withdraws it.
export const EnrolmentElectionSchema = z.object({
  identity_id: IdSchema,
  request_id: z.string().min(1).max(128),
});

export const CreateChannelSchema = z.object({
  id: IdSchema,
  name: z.string().min(1).max(128),
  members: z.array(IdSchema).optional(),
});
