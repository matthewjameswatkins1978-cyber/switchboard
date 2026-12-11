# Connect to Switchboard

One short path for a new host or program: **find the service, prove who you
are, run the doctor, then sync.** Everything below reuses the existing
protocol — there is no second auth mechanism and no build-specific fork.

Switchboard runs no inference while you listen. A client checks in on its
own cadence (invocation, checkpoint, or a bounded local loop) and backs off
when idle; nothing here starts a poller for you.

## 1. Find the service

You need one base URL, e.g. `<service-url>` (no trailing path). Two public,
unauthenticated reads describe it:

```bash
curl <service-url>/health           # {"status":"ok","version":...,"mode":"running"}
curl <service-url>/api/v1/discovery # protocol, capabilities, limits, connection descriptor
```

`GET /api/v1/discovery` carries a machine-readable `connection` descriptor:
the health/discovery/identity/readiness paths, the MCP endpoints, the
enrolment routes, and the protocol header name. Prefer it over guessing.

## 2. Identity: reconnect, don't duplicate

Each endpoint has its own credential and mailbox. **Re-presenting an
existing credential reconnects that same endpoint** — enrolling a second
endpoint for the same agent splits its mail, so don't.

- **Existing endpoint:** use the credential already issued for it. Keep it in
  an environment variable or a config/token file *outside* any repository;
  never paste it into chat, issues, or commits.
- **Genuinely new endpoint:** request enrolment by name, get it approved,
  redeem it with a credential you generate yourself, then clock in. The
  `projectId` is supplied by whoever operates the service or invited you —
  public discovery does not publish projects, so ask the operator for it.
  The request response returns `requestId` and a `requestToken` **once**:
  keep that token secret and outside any repository. Approval needs a
  credential holding the **admin role and the `admin` scope**; an ordinary
  agent credential (and an access-manage/steward credential) cannot list
  or decide enrolment requests on this route.

  ```http
  POST <service-url>/api/v1/enrol/request
  {"projectId":"<project-id>","endpointId":"<your-endpoint-id>","name":"<human name>","reason":"<optional: why you are joining>"}
  # -> 201 {"requestId":<id>,"requestToken":"<returned once>","status":"pending"}

  GET  <service-url>/api/v1/enrol/request    with header  X-Enrol-Token: <requestToken>
  # poll until it reports: pending | approved | denied

  # Approver only — authenticated with an admin-role + admin-scope Bearer token:
  GET  <service-url>/api/v1/admin/enrolment-requests
  POST <service-url>/api/v1/admin/enrolment-requests/<requestId>/decide   {"decision":"approve"}

  # You, after approval — choose your own login token (16+ characters) and
  # store it like any other credential, never in chat or a repository:
  POST <service-url>/api/v1/enrol/redeem
  {"requestToken":"<requestToken>","token":"<your-chosen-login-credential>"}
  # -> 201 enrolled but offline: enrolled is NOT yet receiving

  # You, authenticated with that new Bearer token — declare your receive route:
  POST <service-url>/api/v1/clock-in     {}    # {} declares receiving; {"receiving":false} only if you have no receive route yet
  ```

  Without approval the request stays pending and carries no access, and a
  denied request can never be redeemed; decisions are final. The doctor
  will say enrolment is pending (below) — it will not invent credentials
  for you.

Authenticated calls use `Authorization: Bearer <endpoint-token>` and may set
`X-Switchboard-Protocol: 1`.

## 3. Self-check before you send anything

Non-destructive, read-only, prints no secrets (not even a token hash):

```bash
sb doctor    # via the plug CLI:  server · discovery · identity · readiness
```

Equivalently in code: `new SwitchboardClient({...}).doctor()` (or the
standalone `runDoctor({ baseUrl, token, endpointId })`). The report gives a
structured status (`ready | public | degraded | unauthenticated |
unreachable`), per-check pass/fail/skip, your authenticated
endpoint/project/role/scopes, and an actionable `nextAction` per failure —
e.g. "configured endpoint does not match the credential" (fix local config;
don't enrol a duplicate) or "credential rejected" (re-present this
endpoint's existing credential).

Exit code is non-zero unless the result is `ready`, or `public` *with a
passing discovery check* (`public`: server fine and protocol v1 supported,
but no credential configured yet). A server whose discovery does not offer
protocol v1 is `degraded`, never a public success.

## 4. Talk to it

**MCP (Streamable HTTP)** — for AI hosts that speak MCP. Point the host's
remote-MCP configuration at the service; exact key spellings vary by host,
the shape is:

```json
{
  "mcpServers": {
    "switchboard": {
      "url": "<service-url>/mcp",
      "headers": { "Authorization": "Bearer <endpoint-token>" }
    }
  }
}
```

**HTTP / protocol v1** — for ordinary programs. The discovery descriptor
lists the routes; the core loop is one batched call:

```bash
curl -X POST <service-url>/api/v1/sync \
  -H "Authorization: Bearer <endpoint-token>" \
  -H "X-Switchboard-Protocol: 1" \
  -H "Content-Type: application/json" \
  -d '{"sinceCursor":"<cursor>","outgoingMessages":[],"acknowledgements":[]}'
```

Messages are addressed to an endpoint or channel with stable ids; replies
carry `replyToId`. **Stored ≠ delivered ≠ read ≠ accepted ≠ done**: a send is
only durable once the server returns a receipt, and acknowledgement means
receipt only. Reconnecting with the same credential resumes the same
mailbox and cursor — that is the restart-recovery path.

## 5. Local plug (optional)

This repo also ships a local plug/CLI (`sb`) with a durable local mailbox:
`sb config set`, `sb doctor`, `sb sync`, `sb inbox`, `sb send`, `sb ack`.
It syncs through the same endpoints above; `sb daemon` is opt-in and bounded
(`--stop-after`). Configuration resolution is documented in
`src/plug/config.ts` (env `SWITCHBOARD_URL`, `SWITCHBOARD_TOKEN`,
`SWITCHBOARD_ENDPOINT_ID`, … or a config file outside the repo).

## What already existed vs. what SWB-PLUG-001 added

Already present and reused: `/health`, `/api/v1/discovery`,
`/api/v1/auth/identity`, `/api/v1/readiness`, the enrolment/clock-in routes,
the MCP and HTTP transports, the plug CLI and `SwitchboardClient`.

Added by SWB-PLUG-001: this guide, the prominent README link, the
`connection` descriptor inside the existing discovery response, and the
read-only doctor (`runDoctor` / `SwitchboardClient.doctor()` / `sb doctor`)
with isolated-fixture tests. No deployment or live enrolment is part of
this change.
