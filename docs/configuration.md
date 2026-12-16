# Configuration

Every setting the Mockora API reads is declared in one place:
[`apps/api/src/config.ts`](../apps/api/src/config.ts). Each entry has a type, a default
and a description, and code reads values through its typed helpers.

- **Validation.** At startup the API checks the values. A bad value for a newer
  setting (marked *strict* below) stops startup with a message that names the
  setting. Older settings only log a `config.warning`, so existing deployments
  keep starting.
- **Startup summary.** The `config.summary` log line lists the settings that are
  set. Secret settings appear only as `set`; their values are never logged.
- **Where to put values.** Copy [`.env.example`](../.env.example) to `.env`
  (never commit it). `docker compose` reads `.env` through `env_file`, and
  `docker-compose.yml` passes the email and sharing settings through with empty
  defaults. Keep real secrets in `.env`, your secret manager or the
  orchestrator, never in a compose file.
- **Tests keep this honest.** `apps/api/src/config.test.ts` fails when code reads an
  undeclared variable or a setting is missing from this page.

## Server

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | string | — | Node environment (production, development, test). |
| `PORT` | int | `4000` | API listen port. |
| `MOCKORA_BIND_HOST` | string | — | Address the API binds to. Desktop defaults to 127.0.0.1. |
| `MOCKORA_MODE` | server \| desktop \| local | — | desktop or local forces file storage and loopback-only mocks. |
| `MOCKORA_PUBLIC_URL` | url | — | Public URL of the Studio web app. Used for invite and share links. Falls back to MOCKORA_WEB_ORIGIN, then the first CORS origin. (*strict*) |
| `MOCKORA_WEB_ORIGIN` | url | — | Studio origin the OIDC callback redirects to. |
| `MOCKORA_PUBLIC_HOST` | string | `localhost` | Host name shown in mock base URLs. |
| `MOCKORA_MOCK_HOST` | string | — | Host mock servers bind to. |
| `MOCKORA_GATEWAY_HOST` | string | — | Host used in gateway (/m) URLs. |
| `MOCKORA_APP_VERSION` | string | — | Desktop install version (rotates the local MCP token on a new install). |
| `CORS_ORIGINS` | list | — | Comma-separated origins allowed to call the API from a browser. |
| `TRUST_PROXY` | bool | — | Trust one reverse proxy hop (X-Forwarded-*). |
| `LOG_LEVEL` | debug \| info \| warn \| error | `info` | Log level. |
| `HTTP_HEADERS_TIMEOUT_MS` | int | `65000` | Node http headersTimeout. |
| `HTTP_REQUEST_TIMEOUT_MS` | int | `60000` | Node http requestTimeout. |
| `HTTP_KEEPALIVE_TIMEOUT_MS` | int | `72000` | Node http keepAliveTimeout. |
| `HTTP_SOCKET_TIMEOUT_MS` | int | `120000` | Node http socket timeout. |

## Storage

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `DATABASE_URL` | url | — | Postgres connection URL. Unset = file storage in MOCKORA_DATA_DIR. (**secret**) |
| `REDIS_URL` | url | — | Redis URL (cache bus, leases, shared rate limits, optional atomic authority). Server mode only. (**secret**) |
| `MOCKORA_REDIS_AUTHORITY` | bool | off | When on (with `REDIS_URL`), Redis Lua is the atomic sequence/scenario/cassette authority so any healthy API pod can serve the same env. Off keeps exclusive lease ownership. See [redis-authority.md](./redis-authority.md). |
| `MOCKORA_REDIS_CHANNEL` | string | `mockora:cache` | Redis pub/sub channel for cache invalidation. |
| `MOCKORA_DATA_DIR` | string | — | Data directory for file storage, audit and runtime backups. Defaults to ./data. |
| `PG_POOL_MAX` | int | `20` | Postgres pool size. |
| `PG_MIGRATE_RETRIES` | int | `30` | Attempts to reach Postgres for migrations at startup. |
| `MOCKORA_JOURNAL_MAX_BYTES` | int | — | Per-environment request journal cap (min 1 MiB; default 64 MB). |
| `MOCKORA_CASSETTE_MAX_ROWS` | int | `100000` | Newest cassette interactions kept per environment. 0 keeps every row. |
| `MOCKORA_AUDIT_RETENTION_DAYS` | int | `90` | Drop mcp_audit month partitions older than this many days. 0 keeps every row. |

## Authentication

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `MOCKORA_AUTH_REQUIRED` | bool | — | Require a credential on the API. |
| `MOCKORA_ADMIN_API_KEY` | string | — | Bootstrap admin key. Setting it also turns auth on. (**secret**) |
| `MOCKORA_SESSION_SECRET` | string | — | HMAC secret for Studio sessions. Falls back to the admin key. (**secret**) |
| `MOCKORA_OIDC_ISSUER` | url | — | OIDC issuer URL (SSO). |
| `MOCKORA_OIDC_CLIENT_ID` | string | — | OIDC client id. |
| `MOCKORA_OIDC_CLIENT_SECRET` | string | — | OIDC client secret. (**secret**) |
| `MOCKORA_OIDC_REDIRECT_URI` | url | — | OIDC redirect URI (…/api/auth/oidc/callback). |
| `MOCKORA_OIDC_SCOPES` | string | `openid profile email` | OIDC scopes. |
| `MOCKORA_OIDC_DEFAULT_ROLE` | admin \| editor \| viewer | `viewer` | Role a new SSO user starts with. |
| `MOCKORA_DESKTOP_MCP_SCOPES` | list | — | Scopes of the desktop local MCP token (never destructive). |
| `MOCKORA_TOKEN_WRITE_LIMIT` | int | `30` | Writes per token per window. |
| `MOCKORA_TOKEN_WRITE_WINDOW_MS` | int | `10000` | Token write window. |
| `MOCKORA_ROUTE_POLICY_STRICT` | bool | — | A route without a policy answers 500 instead of 403 (tests). |
| `MOCKORA_ROUTE_MANIFEST` | string | — | Tests: write the registered /api routes and policies to this file. |

## Sharing and invitations

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `MOCKORA_INVITE_TTL_HOURS` | int | `168` | Hours an invitation link stays valid (default 7 days, max 720). (*strict*) |
| `MOCKORA_INVITE_RATE_LIMIT` | int | `30` | Invitations one person may create or resend per window. (*strict*) |
| `MOCKORA_INVITE_RATE_WINDOW_MS` | int | `3600000` | Invitation rate-limit window. (*strict*) |

## Email delivery

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `MOCKORA_EMAIL_PROVIDER` | log \| resend \| ses \| disabled | `log` | How invitation emails are sent: log (writes a redacted line, sends nothing), resend, ses or disabled. (*strict*) |
| `MOCKORA_EMAIL_FROM` | string | — | From address, e.g. "Mockora <noreply@example.com>". Required for resend and ses. |
| `RESEND_API_KEY` | string | — | Resend API key (provider resend). (**secret**) |
| `MOCKORA_SES_REGION` | string | — | AWS region for SES. Falls back to AWS_REGION. |
| `AWS_REGION` | string | — | AWS region (SES fallback). Credentials come from the AWS default chain (env, profile, instance or task role). |
| `MOCKORA_SES_CONFIGURATION_SET` | string | — | Optional SES configuration set name. |

## Security

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `MOCKORA_CASSETTE_HASH_KEY` | string | — | Master key for cassette body HMACs. Unset = generated once and stored. (**secret**) |
| `MOCKORA_FILE_ROOT` | string | — | Root for file responses. Unset = file routes answer 403. |
| `MOCKORA_ALLOW_PRIVATE_EGRESS` | bool | — | Allow forward-mutate and record to reach private addresses. |
| `MOCKORA_EGRESS_ALLOWLIST` | list | — | Deployment-wide extra egress allow-list hosts. |
| `MOCKORA_REDACT_HEADERS` | list | — | Extra request headers to redact when traffic is captured (log, journal, cassette, live stream). |
| `MOCKORA_REDACT_RESPONSE_HEADERS` | list | — | Extra response headers to redact when traffic is captured. |
| `MOCKORA_REDACT_QUERY_PARAMS` | list | — | Extra query parameters to redact when traffic is captured. |

**Redaction happens at capture time**, before a request is stored, journaled,
recorded to a cassette or sent over the live event stream, and for Try it
requests too. It covers `Authorization`, `Proxy-Authorization`, `Cookie`,
`Set-Cookie`, `X-Api-Key` and the environment-token header, plus anything listed
above, on both request and response headers. The scheme stays so a log is still
readable: `Authorization: Bearer [redacted]`. The original value is not kept
anywhere, so no later read, export or stream can return it. Admins and viewers
see the same redacted values.
| `MOCKORA_DESKTOP_ALLOW_LAN` | bool | — | Desktop mocks bind beyond 127.0.0.1. |

## Mock runtime

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `MOCKORA_UPSTREAM_TIMEOUT_MS` | int | — | Timeout for forward-mutate and record upstream calls. |

## Cluster (several API instances)

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `MOCKORA_LEASE_TTL_MS` | int | — | Environment lease TTL (default 10 s). |
| `MOCKORA_LEASE_RENEW_MS` | int | — | Lease renew interval (default 3 s). |
| `MOCKORA_LEASE_FENCE_MARGIN_MS` | int | — | Self-fence margin before TTL (default 2 s). |
| `MOCKORA_TAKEOVER_INTERVAL_MS` | int | `1000` | How often an instance looks for environments to take over. |
| `MOCKORA_POD_HOST` | string | — | Address other instances reach this pod on. |
| `POD_NAME` | string | — | Pod name (Kubernetes); instance id fallback. |
| `POD_IP` | string | — | Pod IP (Kubernetes). |
| `HOSTNAME` | string | — | Host name; instance id fallback. |

## Rate limits

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `RATE_LIMIT_MAX` | int | `300` | Requests per window on /api for tokens (per token) and anonymous callers (per IP). |
| `RATE_LIMIT_WINDOW_MS` | int | `10000` | API rate-limit window. Short, so a 429 clears in seconds. |
| `MOCKORA_STUDIO_RATE_LIMIT` | int | `2000` | Requests per window for Studio users (per signed-in person, or per IP when sign-in is off). 0 turns it off. |

There are separate budgets for different callers:

- **Studio**: a signed-in session, or the local Studio when sign-in is off. The Studio marks its own calls with `X-Mockora-Client: studio`. These calls use `MOCKORA_STUDIO_RATE_LIMIT` and never count against the token or anonymous budget.
- **Tokens and automation**: `RATE_LIMIT_MAX` per token, or per IP when the caller is anonymous. Token writes also have their own budget, `MOCKORA_TOKEN_WRITE_LIMIT` per `MOCKORA_TOKEN_WRITE_WINDOW_MS`.

To see the Studio countdown notice without sending thousands of requests,
lower the budget and shorten the window, for example
`MOCKORA_STUDIO_RATE_LIMIT=25` with `RATE_LIMIT_WINDOW_MS=20000`: about 25
Studio calls in 20 seconds trips the limit, and the countdown runs for the rest
of the window. (The window is shared with the token and anonymous budgets.)

A limited call returns `429` with `reason: "rate_limited"`. The `Retry-After` header and the `retryAfter` field in the body both hold the exact number of seconds left in the window. The Studio shows one notice at the bottom of the screen and counts down from that value.

## Email delivery

`MOCKORA_EMAIL_PROVIDER` picks how invitation emails go out:

| Provider | What it needs | Notes |
| --- | --- | --- |
| `log` (default) | nothing | Logs that an invite email was sent, with the link's token redacted. Sends nothing. |
| `resend` | `RESEND_API_KEY`, `MOCKORA_EMAIL_FROM` | Calls the Resend HTTP API. |
| `ses` | `MOCKORA_EMAIL_FROM`, `MOCKORA_SES_REGION` or `AWS_REGION` | AWS SES v2 `SendEmail`. Credentials come from the AWS default chain: environment, shared profile, or an instance, task or IRSA role. `MOCKORA_SES_CONFIGURATION_SET` is optional. |
| `disabled` | nothing | No email. Studio shows the invite link so you can copy it yourself. |

When a send fails, or the provider is `log` or `disabled`, the API returns the
invite link to the person who created the invitation so Studio can show it.
Provider errors are logged without keys or tokens.

Settings → Email delivery in Studio shows the provider, the from address and
whether it is configured. It never shows a key.

See [sharing-and-invites.md](./sharing-and-invites.md) for the invitation flow.
