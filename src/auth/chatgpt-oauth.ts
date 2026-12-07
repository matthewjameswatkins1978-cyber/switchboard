import { timingSafeEqual } from 'node:crypto';
import type { DurableObjectNamespace, Request as WorkerRequest } from '@cloudflare/workers-types';
import type { OAuthProvider, OAuthProviderOptions } from '@cloudflare/workers-oauth-provider';
import { sha256, AuthService } from './auth-service.js';
import { D1Adapter } from '../db/d1-adapter.js';
import { SwitchboardError } from '../core/errors.js';
import type { AuthPrincipal } from '../core/types.js';

// ACCESS-001-SWB / R1: the OAuth-bound identity is explicit configuration,
// not a hardcoded assumption. The binding is owner-approved at the consent
// screen (owner passphrase) and revocable by withdrawing the binding.
const scope = 'switchboard';

function defaultEndpointId(env: ChatGptOAuthEnv): string {
  return env.CHATGPT_OAUTH_ENDPOINT_ID ?? 'lucy-chat';
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string
  ));
}

const identityPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// One-time consent handles make the owner-consent audit request id replay-safe.
async function consentRequestId(handle: string): Promise<string> {
  return 'owner-consent-' + (await sha256(handle)).slice(0, 32);
}
const routes = {
  mcp: '/mcp/chatgpt',
  authorize: '/oauth/chatgpt/authorize',
  token: '/oauth/chatgpt/token',
  register: '/oauth/chatgpt/register',
  issuerMetadata: '/.well-known/oauth-authorization-server',
  resourceMetadata: '/.well-known/oauth-protected-resource/mcp/chatgpt',
  rootMetadata: '/.well-known/oauth-protected-resource',
};
const oauthPaths = new Set<string>(Object.values(routes));
const limitedPaths = new Set<string>([routes.authorize, routes.register, routes.token, routes.mcp]);

export interface ChatGptOAuthEnv {
  CHATGPT_OAUTH_ORIGIN?: string;
  CHATGPT_OAUTH_PROJECT?: string;
  CHATGPT_OAUTH_REDIRECTS?: string;
  CHATGPT_OAUTH_OWNER_HASH?: string;
  /** ACCESS-001-SWB: explicit owner-approved identity binding for the ChatGPT OAuth surface. */
  CHATGPT_OAUTH_ENDPOINT_ID?: string;
  OAUTH_KV?: unknown;
  CHATGPT_OAUTH_STATE?: DurableObjectNamespace;
  CHATGPT_OAUTH_DISABLED?: string;
  CHATGPT_OAUTH_LIMIT?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  /** ACCESS-001-SWB-R1: D1 binding used to validate consent targets and record owner consent. */
  DB?: unknown;
}

type OAuthContext = Parameters<OAuthProvider<ChatGptOAuthEnv>['fetch']>[2];

function validScopes(scopes: string[]) {
  return scopes.every((requested) => requested === scope);
}

export async function routeChatGptOAuth(
  request: Request,
  env: ChatGptOAuthEnv,
  ctx: OAuthContext | undefined,
  serve: (request: Request, principal: AuthPrincipal) => Promise<Response>,
  routedThroughState = false,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!oauthPaths.has(url.pathname)) return;
  if (env.CHATGPT_OAUTH_DISABLED === '1') {
    return new Response(null, { status: 503, headers: { 'Retry-After': '30', 'Cache-Control': 'no-store' } });
  }
  const origin = env.CHATGPT_OAUTH_ORIGIN;
  const projectId = env.CHATGPT_OAUTH_PROJECT;
  const ownerHash = env.CHATGPT_OAUTH_OWNER_HASH;
  const redirects = (env.CHATGPT_OAUTH_REDIRECTS ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if (!ctx || !env.OAUTH_KV || !env.CHATGPT_OAUTH_LIMIT || !origin || url.origin !== origin || url.protocol !== 'https:' ||
      !projectId || !ownerHash || !/^[a-f0-9]{64}$/.test(ownerHash) || !redirects.length) {
    return new Response(null, { status: 404 });
  }
  if (url.pathname === routes.mcp && url.search) return new Response(null, { status: 400 });

  if (!routedThroughState && limitedPaths.has(url.pathname)) {
    const { success } = await env.CHATGPT_OAUTH_LIMIT.limit({ key: url.pathname });
    if (!success) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  }

  if (!routedThroughState) {
    const state = env.CHATGPT_OAUTH_STATE;
    // A missing binding must never re-enable the pre-cutover KV writer.
    if (!state) return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    return state.get(state.idFromName('chatgpt-oauth')).fetch(request as unknown as WorkerRequest) as unknown as Promise<Response>;
  }

  const { AuthorizationError, OAuthError, OAuthProvider, getOAuthApi } =
    await import('@cloudflare/workers-oauth-provider');
  const resource = origin + routes.mcp;
  const allowsRedirect = (uri: string) => redirects.includes(uri);
  // ACCESS-001-SWB-R1: distinct target binding approved by the owner for
  // THIS grant (per-grant stable identity), plus a separately explicit
  // owner election of steward management authority for that identity.
  type Approval = { ownerHash: string; projectId: string; redirectUri: string; endpointId?: string; steward?: boolean };
  const hasApproval = (props: Approval | undefined) =>
    props?.ownerHash === ownerHash && props.projectId === projectId && allowsRedirect(props.redirectUri ?? '');

  const options: OAuthProviderOptions<ChatGptOAuthEnv> = {
    apiRoute: routes.mcp,
    resourceMetadata: { resource },
    requiredScopes: [scope],
    scopesSupported: [scope],
    clientIdMetadataDocumentEnabled: false,
    onError({ code, status, internal }) {
      if (url.pathname === routes.token) {
        console.warn(JSON.stringify({
          event: 'switchboard.oauth.token_error',
          status, code, category: internal.category, reason: internal.reason,
        }));
      }
    },
    authorizeEndpoint: routes.authorize,
    tokenEndpoint: routes.token,
    clientRegistrationEndpoint: routes.register,
    // Access tokens are short-lived session tokens that the MCP client refreshes
    // transparently; they are not a reason to re-authorize a durable identity.
    accessTokenTTL: 3600,
    // Authorization is valid until it is explicitly revoked. Explicit undefined is
    // the provider's documented "never expires" value for both lifetimes; omitting
    // the keys would instead restore its 30-day grant and 90-day registration
    // defaults. Nothing about a grant or the client registration that holds it
    // depends on elapsed time, so idleness cannot end a workshop identity.
    refreshTokenTTL: undefined,
    clientRegistrationTTL: undefined,
    clientRegistrationCallback({ clientMetadata }) {
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || !uris.every(allowsRedirect)) {
        return { code: 'invalid_redirect_uri', description: 'Unapproved redirect URI' };
      }
      return undefined;
    },
    tokenExchangeCallback(options) {
      // ACCESS-001-SWB-R1: a grant is bound to the identity the owner
      // approved for it, not to one globally-configured endpoint.
      const bound = options.props?.endpointId ?? defaultEndpointId(env);
      if (!hasApproval(options.props) || options.userId !== bound ||
          options.resource !== resource || !validScopes(options.requestedScope)) {
        console.warn(JSON.stringify({
          event: 'switchboard.oauth.token_policy_rejected',
          grantType: options.grantType,
          ownerApproval: !!hasApproval(options.props),
          identity: options.userId === bound,
          audience: options.resource === resource,
          scope: validScopes(options.requestedScope),
        }));
        throw new OAuthError('invalid_grant', { description: 'Grant is no longer authorized' });
      }
    },
    apiHandler: {
      async fetch(apiRequest: Request, _env: ChatGptOAuthEnv, context: OAuthContext & { props?: Approval; auth?: { scope: string[]; userId: string } }) {
        // ACCESS-001-SWB-R1: the served identity is the one the owner
        // actually approved for THIS grant (distinct per-grant binding),
        // and the consent ceiling is read/write plus the access-manage
        // capability only when the owner separately elected steward
        // authority on the same consent screen. Nothing ordinary can mint
        // access-manage; the ceiling is intersected again per request
        // against live canonical state in the serving handler.
        const identity = context.props?.endpointId ?? defaultEndpointId(env);
        const stewardElected = context.props?.steward === true;
        if (!hasApproval(context.props) || context.auth?.userId !== identity || !context.auth.scope.includes(scope)) {
          return new Response(null, {
            status: 401,
            headers: { 'WWW-Authenticate': 'Bearer error="invalid_token", resource_metadata="' +
              origin + routes.resourceMetadata + '"' },
          });
        }
        return serve(apiRequest, {
          endpointId: identity,
          projectId,
          role: 'agent',
          scopes: stewardElected ? ['read', 'write', 'access-manage'] : ['read', 'write'],
          steward: stewardElected,
        });
      },
    },
    defaultHandler: {
      async fetch(authRequest: Request, authEnv: ChatGptOAuthEnv) {
        if (url.pathname !== routes.authorize) return new Response(null, { status: 404 });
        const oauth = getOAuthApi(options, authEnv);
        const headers = {
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
        };
        try {
          if (authRequest.method === 'GET') {
            const parsed = await oauth.parseAuthRequest(authRequest);
            if (!allowsRedirect(parsed.redirectUri) || parsed.resource !== resource ||
                parsed.codeChallengeMethod !== 'S256' || !validScopes(parsed.scope)) {
              return new Response('Invalid authorization request', { status: 400, headers });
            }
            const consent = await oauth.beginConsent(parsed);
            for (const [name, value] of Object.entries(headers)) consent.headers.set(name, value);
            // Chromium sends Origin: null for a POST from a no-referrer document.
            consent.headers.set('Referrer-Policy', 'strict-origin');
            consent.headers.set('Content-Type', 'text/html; charset=utf-8');
            const redirect = new URL(parsed.redirectUri);
            // Chromium applies form-action to the authorization redirect as well as the POST.
            consent.headers.set('Content-Security-Policy',
              "default-src 'none'; form-action 'self' " + redirect.origin + "; frame-ancestors 'none'");
            // ACCESS-001-SWB-R1: the owner approves a DISTINCT target
            // identity per grant (default preserved for the existing
            // lucy-chat binding) and separately elects whether this
            // identity receives steward management authority. Two
            // independent decisions, both owner-passphrase verified.
            const defaultIdentity = defaultEndpointId(authEnv);
            return new Response(
              '<!doctype html><html lang="en"><meta charset="utf-8"><title>Switchboard approval</title>' +
              '<h1>Approve Switchboard access</h1><p>Grant ' + redirect.hostname +
              ' read and write access as:</p><form method="post" action="' + routes.authorize + '">' +
              '<input type="hidden" name="handle" value="' + encodeURIComponent(consent.handle) + '">' +
              '<label>Identity <input name="identity" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{0,127}" value="' +
              escapeHtml(defaultIdentity) + '"></label><br>' +
              '<label>Steward management authority <select name="steward">' +
              '<option value="">No (ordinary read/write only)</option>' +
              '<option value="grant">Grant steward authority</option>' +
              '<option value="withdraw">Withdraw steward authority</option>' +
              '</select></label><br>' +
              // SWB-ENROL-002-R1: a THIRD independent owner decision, on the
              // same passphrase-verified screen. Electing here grants the
              // narrow machine-enroller authority (create NEW agent identities,
              // fixed read/write) without any admin credential, which is the
              // only non-circular bootstrap when the admin credential is
              // unusable. It never grants or implies steward consent.
              '<label>Machine enrolment election (separate from steward consent) <select name="elect">' +
              '<option value="">No change</option>' +
              '<option value="elect">Elect this identity to enrol new agents</option>' +
              '<option value="withdraw">Withdraw enrolment election</option>' +
              '</select></label><br>' +
              '<label>Owner passphrase <input name="owner" type="password" required autocomplete="off"></label>' +
              '<button type="submit">Verify and approve</button></form></html>',
              { headers: consent.headers },
            );
          }
          if (authRequest.method !== 'POST') return new Response(null, { status: 405, headers });
          if (authRequest.headers.get('Origin') !== origin ||
              !authRequest.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) {
            return new Response(null, { status: 403, headers });
          }
          const reader = authRequest.body?.getReader();
          const decoder = new TextDecoder();
          let formBody = '';
          let bytes = 0;
          if (reader) {
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              bytes += value.byteLength;
              if (bytes > 4096) {
                await reader.cancel();
                return new Response(null, { status: 413, headers });
              }
              formBody += decoder.decode(value, { stream: true });
            }
            formBody += decoder.decode();
          }
          const form = new URLSearchParams(formBody);
          const supplied = await sha256(form.get('owner') ?? '');
          if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(ownerHash))) {
            return new Response('Owner verification failed', { status: 403, headers });
          }
          // ACCESS-001-SWB-R1: bootstrap of steward consent goes through
          // the EXISTING verified owner mechanism (owner passphrase at the
          // consent screen), never through direct database credential
          // activation or tool bypass, and never through the admin-only
          // conversational route (which would be circular when no live
          // admin credential exists). The target must be a real, non-admin
          // identity in the OAuth project before anything is bound.
          const targetIdentity = (form.get('identity') ?? '').trim() || defaultEndpointId(env);
          if (!identityPattern.test(targetIdentity)) {
            return new Response('Invalid identity', { status: 400, headers });
          }
          const stewardAction = form.get('steward') === 'grant'
            ? 'grant'
            : form.get('steward') === 'withdraw' ? 'withdraw' : null;
          const electionAction = form.get('elect') === 'elect'
            ? 'elect'
            : form.get('elect') === 'withdraw' ? 'withdraw' : null;
          const ownerDb = env.DB
            ? new AuthService(new D1Adapter(env.DB as never))
            : null;
          const handle = form.get('handle') ?? '';
          // SWB-ENROL-002-ACCEPTANCE (defect 1): the single-use approval handle
          // is validated AND consumed BEFORE any durable authority changes. The
          // read-only target check runs first so an unknown or admin identity
          // cannot burn the handle on a 404/403; the handle is then proven valid
          // and consumed; only afterwards may steward consent or the separate
          // enrolment election be written.
          //
          // The ORDERING is the security property: an invalid, expired,
          // differently-bound or already-consumed handle must leave durable
          // authority exactly as it was, however correct the owner passphrase
          // is. Previously the authority write came first, so a replayed or
          // stale form mutated steward/election state and only then returned 400.
          if (ownerDb) {
            try {
              await ownerDb.ownerBindingTarget(projectId, targetIdentity);
            } catch (error) {
              if (error instanceof SwitchboardError) {
                return new Response(error.message, { status: error.code === 'NOT_FOUND' ? 404 : 403, headers });
              }
              throw error;
            }
          }
          const approved = await oauth.approveConsent(authRequest, handle, { scope: [scope] });
          const requestId = await consentRequestId(handle);
          try {
            if (ownerDb) {
              if (stewardAction) {
                await ownerDb.applyOwnerConsent(projectId, targetIdentity, stewardAction, requestId);
              }
              if (electionAction) {
                // SWB-ENROL-002-R1: the separate enrolment election is recorded
                // through THIS owner-verified surface, not the admin route, so a
                // missing or unusable admin credential cannot strand bootstrap.
                // It stays a different bit from steward consent and never
                // changes consent_status.
                await ownerDb.applyOwnerElection(projectId, targetIdentity, electionAction,
                  requestId + '-election');
              }
            }
          } catch (error) {
            if (error instanceof SwitchboardError) {
              return new Response(error.message, { status: error.code === 'NOT_FOUND' ? 404 : 403, headers });
            }
            throw error;
          }
          const { redirectTo } = await oauth.completeAuthorization({
            request: approved.request,
            userId: targetIdentity,
            revokeExistingGrants: false,
            metadata: {},
            scope: [scope],
            props: {
              ownerHash,
              projectId,
              redirectUri: approved.request.redirectUri,
              endpointId: targetIdentity,
              steward: stewardAction === 'grant',
            },
          });
          for (const [name, value] of Object.entries(headers)) approved.headers.set(name, value);
          approved.headers.set('Location', redirectTo);
          return new Response(null, { status: 303, headers: approved.headers });
        } catch (err) {
          if (!(err instanceof AuthorizationError)) throw err;
          return new Response('Invalid or expired authorization request', { status: 400, headers });
        }
      },
    },
  };

  return new OAuthProvider(options).fetch(request, { ...env }, ctx);
}
