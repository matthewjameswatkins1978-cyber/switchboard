import { D1Adapter } from '../db/d1-adapter.js';
import { AuthService, effectiveConsentScopes, resolveCanonicalAccess } from '../auth/auth-service.js';
import { SwitchboardService } from '../core/service.js';
import { createSwitchboardApp } from '../http/app.js';
import { mountWebMcpRoutes } from '../mcp/mcp-web-handler.js';
import { checkReadiness, isPausedSetting } from '../operations/control.js';
import { runHousekeeping } from '../operations/housekeeping.js';

import { routeChatGptOAuth, type ChatGptOAuthEnv } from '../auth/chatgpt-oauth.js';
import { serveWebMcp } from '../mcp/mcp-web-handler.js';
import type { DurableObjectState, KVNamespace } from '@cloudflare/workers-types';
import { OAuthRecords, retireArbitraryExpiry, retirementFailureLog } from '../auth/oauth-records.js';
import { rotateOAuthToken } from '../auth/oauth-refresh.js';

export interface Env extends ChatGptOAuthEnv {
  DB: any; // Cloudflare D1 binding
  ADMIN_TOKEN?: string;
  PROJECT_ID?: string;
  SWITCHBOARD_PAUSED?: string;
}

type OAuthContext = Parameters<typeof routeChatGptOAuth>[2];

function serveOAuth(
  request: Request, env: Env, ctx: OAuthContext, db: D1Adapter,
  service: SwitchboardService, routedThroughState = false,
) {
  return routeChatGptOAuth(request, env, ctx, async (req, principal) => {
    // ACCESS-001-SWB: OAuth-bound identities are subject to the same
    // canonical per-request grant enforcement as bearer credentials. A
    // narrowed or revoked grant applies to the next OAuth request without
    // touching the token; legacy scopes apply only until a grant exists.
    const canonical = await resolveCanonicalAccess(db, principal.projectId, principal.endpointId);
    // ACCESS-001-SWB-R1: effective OAuth rights are the owner-approved
    // consent ceiling intersected with live canonical grant state, plus the
    // access-manage capability only while BOTH the owner-elected steward
    // authority at authorization time AND the live owner steward binding
    // are present. Consent withdrawal therefore bites on the next request
    // without touching the token, and ordinary grants can never
    // self-elevate: the ceiling is fixed at the consent screen.
    const ceiling = principal.scopes;
    // ACCESS-001-SWB-R2 (Latchkey review): the contract here is an
    // INTERSECTION - when canonical grant rows exist they replace the legacy
    // base but must still be clamped to the owner-approved consent ceiling,
    // so a read-only consent plus a write grant can never yield write.
    let scopes = effectiveConsentScopes(canonical.scopes, ceiling);
    const stewardEffective = canonical.steward && ceiling.includes('access-manage');
    if (stewardEffective) scopes = [...new Set([...scopes, 'access-manage'])];
    principal = { ...principal, scopes, steward: stewardEffective };
    if (isPausedSetting(env.SWITCHBOARD_PAUSED)) {
      return new Response(null, { status: 503, headers: { 'Retry-After': '120' } });
    }
    const endpoint = await db.queryFirst<{ role: string; state: string }>(
      `SELECT e.role, s.state FROM endpoints e
       JOIN endpoint_status s ON s.endpoint_id = e.id AND s.project_id = e.project_id
       WHERE e.id = ? AND e.project_id = ?`,
      [principal.endpointId, principal.projectId],
    );
    // ACCESS-001-SWB-R1: suspended parity — credential-plane suspension
    // bites the OAuth surface exactly like retirement does.
    if (endpoint?.role !== 'agent' || endpoint.state === 'retired' || endpoint.state === 'suspended') {
      return new Response(null, { status: 403 });
    }
    return serveWebMcp(req, service, principal, {
      authService: new AuthService(db),
      allowCredentialRotation: false,
      audit(tool) {
        const receiptId = crypto.randomUUID();
        console.info(JSON.stringify({ event: 'switchboard.oauth.tool', tool, receiptId }));
        return receiptId;
      },
    });
  }, routedThroughState);
}

export class ChatGptOAuthState {
  private queued: Promise<unknown> = Promise.resolve();

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    OAuthRecords.initialize(state.storage);
  }

  async fetch(request: Request): Promise<Response> {
    // Serialize grant issuance, retries and revocation on one consistent state.
    const result = this.queued.then(() => this.handle(request));
    this.queued = result.catch(() => undefined);
    return result;
  }

  private async handle(request: Request): Promise<Response> {
    const records = new OAuthRecords(this.state.storage, this.env.OAUTH_KV as KVNamespace);
    // Serializing here means retiring an earlier version's deadline stamps cannot
    // race an issue, a refresh or a revocation.
    if (this.env.CHATGPT_OAUTH_DISABLED === '1') {
      return new Response(null, { status: 503, headers: { 'Retry-After': '30', 'Cache-Control': 'no-store' } });
    }
    try {
      await retireArbitraryExpiry(records);
    } catch (error) {
      // Bounded classification only - never the raw failure text.
      console.warn(retirementFailureLog(error));
      return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    const db = new D1Adapter(this.env.DB);
    const service = new SwitchboardService(db);
    const context = { waitUntil: this.state.waitUntil.bind(this.state), passThroughOnException() {} };
    const issue = async () => (await serveOAuth(request, { ...this.env, OAUTH_KV: records },
      context, db, service, true)) ?? new Response(null, { status: 404 });
    const response = new URL(request.url).pathname === '/oauth/chatgpt/token'
      ? await rotateOAuthToken(request, this.env, records, issue)
      : await issue();
    // Publish the response only after grant, access token, and retry receipt commit together.
    records.commit();
    return response;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx?: Parameters<typeof routeChatGptOAuth>[2]): Promise<Response> {
    const db = new D1Adapter(env.DB);
    const authService = new AuthService(db);
    const service = new SwitchboardService(db);

    const oauth = await serveOAuth(request, env, ctx, db, service);
    if (oauth) return oauth;

    const app = createSwitchboardApp({ authService, service,
      paused: isPausedSetting(env.SWITCHBOARD_PAUSED),
      readiness: () => checkReadiness(db),
    });
    mountWebMcpRoutes(app, { authService, service });

    return await app.fetch(request, env);
  },

  async scheduled(_event: any, env: Env, _ctx: any): Promise<void> {
    if (isPausedSetting(env.SWITCHBOARD_PAUSED)) return;
    const db = new D1Adapter(env.DB);
    await runHousekeeping(db, {
      projectId: env.PROJECT_ID,
      retentionDays: 1,
      liveDeliveryAgeDays: 7,
      maxItemsPerRun: 500,
    });
    // Hosted recovery uses an operator export stored outside the primary D1 database.
  },
};
