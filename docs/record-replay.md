# Record and replay (cassettes)

An environment's **traffic mode** decides what happens to requests that don't
match a route:

| Mode | Unmatched requests | Cassette |
| --- | --- | --- |
| `mock` (default) | Environment proxy if enabled, otherwise 404 | Not used |
| `record` | Forwarded to `cassetteTargetBaseUrl`; the response goes back to the client | Each exchange is appended |
| `replay` | Answered from the cassette; upstream is never contacted | Read only |

Matched routes always win in every mode. Record forwarding and replay don't
apply environment headers or environment webhooks; those only apply to
responses Mockora generates itself.

## Recording

1. Set the traffic mode to **Record** and the target base URL (for example
   `https://api.staging.example.com`).
2. Start the environment and point your client at the mock (its port, or the
   gateway path `/m/<environmentId>`).
3. Every request that doesn't match a route is forwarded and stored with its
   response. The response carries `X-Mockora-Cassette`: `recorded`;
   `skipped` when it wasn't stored (a cap was hit, the cassette was replaced
   or cleared meanwhile, or the write failed); `not-recorded` for SSE
   streams, which are passed through but not recorded in v1.

What is stored:

- Method, path and a normalized query (sorted; `token`, `api_key`,
  `access_token` and any configured parameters redacted).
- An allow-listed subset of request headers (`content-type`, `accept`,
  `idempotency-key`, `user-agent`, `x-request-id`). `Authorization`, `Cookie`,
  `Proxy-Authorization`, `X-Api-Key` and configured headers are never stored.
- A **body hash**, not the request body. It is an HMAC-SHA256 with a key
  derived per organization (H-7), so short bodies (PINs, OTPs) can't be
  brute-forced back from a cassette, and hashes don't match across orgs.
- The response status, headers (`Set-Cookie` values replaced by a
  placeholder) and body (binary bodies as base64). **Replay therefore serves a
  stored `Set-Cookie` as the redacted placeholder (`[REDACTED]`), not the
  original cookie**: a replayed login does not hand out a working session
  cookie. If a test needs a real cookie, set it in a rule or handler instead.

Limits (SEC-4): 10,000 entries and 50 MB per cassette, 5 MB per body. A body
over 5 MB aborts the upstream read and answers **502**
`{"reason":"upstream_body_too_large"}` with `X-Mockora-Cassette: skipped`;
nothing is stored. When the cassette is full, requests are still forwarded but
not stored, and a warning is logged.

### Server mode: the environment token

In server mode, RECORD and REPLAY need the environment's access token in
`X-Mockora-Env-Token` (Studio: environment settings → **Access token**). This
is separate from any credential the client sends to the upstream service:

```bash
curl -H "Authorization: Bearer <upstream token>" \
     -H "X-Mockora-Env-Token: mke_…" \
     http://mockora.example.com/m/<environmentId>/v1/orders
```

A client that sends only its upstream `Authorization: Bearer …` gets
**401 "Environment token required"** (D-12). That is deliberate: the upstream
credential proves nothing about who may drive Mockora's outbound traffic.

`/m/<environmentId>` itself is public (no Studio sign-in): the token is the
opt-in protection, and only RECORD and REPLAY require it. An unknown id and a
stopped mock both answer `404` with `reason: "mock_not_found"`, so the gateway
does not reveal which ids exist.

Outbound requests (record, proxy, forward-mutate, callbacks) follow the
workspace **egress allow-list**. Private, loopback, link-local and metadata
addresses (IPv4 and IPv6, including IPv4-mapped and NAT64 forms) are refused
unless explicitly allowed. A refusal answers **403** `{"reason":"egress_denied"}`.

## Replaying

Set the traffic mode to **Replay**. Each request is matched on method, path
plus normalized query, and body hash:

- `occurrence` (default): the lowest-numbered unused recording that matches.
  Calling the same endpoint three times replays the first, second and third
  recorded responses in order. A fourth call is a miss.
- `strict`: additionally requires the recorded state chain, so the calls must
  come in the recorded order.

A miss answers **404** with `X-Mockora-Cassette: miss` and
`{"error", "failedChecks": [...]}` (`path`, `method`, `body_hash`,
`state_required` or `occurrences_exhausted`), so it can't be confused with a
recorded 404. A hit sets `X-Mockora-Cassette: hit`.

Requests with an `Idempotency-Key` that repeat within a session get the same
response again (`X-Idempotent-Replay: true`); a different body under the same
key is a 422.

### Sessions

Replay progress lives in a **session**, identified by `X-Mockora-Session`.
These start a new session (all recordings available again, idempotency cache
cleared):

- changing the traffic mode,
- `POST /api/environments/:id/cassette/reset-session`,
- uploading or clearing the cassette,
- a restart because the port, host, TLS or gRPC settings changed. The save
  response says so (`runtime.restarted`, `runtime.reason`,
  `runtime.sessionEpoch`), sends the new `X-Mockora-Session`, and Studio
  shows a notice,
- in a multi-instance deployment, the environment moving to another instance.

Saving routes, folders or other settings does **not** reset the session.

## Cassette API

| Call | What it does |
| --- | --- |
| `GET /api/environments/:id/cassette` | The cassette, stats, limits and the current session |
| `PUT /api/environments/:id/cassette` | Replace it (`{"cassette": {...}}`; request body up to 54 MB). Invalid uploads are rejected and the old cassette is kept |
| `DELETE /api/environments/:id/cassette` | Clear it |
| `POST /api/environments/:id/cassette/reset-session` | Start a new replay session |

An upload or clear that races an in-flight recording wins: the recording is
dropped rather than appended to the new cassette.

Deleting an environment deletes its cassette (file and Postgres).

## Record/replay vs forward + mutate

| | Record / replay | [Forward + mutate](forward-mutate.md) |
| --- | --- | --- |
| Scope | Every unmatched request of the environment | One response of one matched route |
| Upstream at test time | Only while recording; replay is fully offline | Every call goes upstream |
| Response | Exactly what upstream returned (recorded) | Upstream's response changed by your script |
| Typical use | Deterministic offline tests from real traffic | Fault injection and payload edits against a live service |
| Env headers / webhooks | Not applied | Applied (Mockora built the response) |

## Multiple API instances

With several API instances sharing Postgres and Redis, one instance **owns**
each running environment through a Redis lease (TTL 10 s, renewed every 3 s,
with a fencing token):

- A `start` on another instance answers **409** `{"reason":"lease_held"}` and
  leaves the owner alone.
- Any instance's `/m/<environmentId>` (and the cassette API) forwards to the
  owner, so every client sees one session.
- If the owner dies, another instance takes over once the lease expires and
  starts a **new session** (new `X-Mockora-Session`, recordings available
  again). During the gap `/m` answers **503** with `Retry-After: 2`; the
  gateway never retries a request itself, so a POST is never sent twice.
- An owner that can't renew its lease (for example cut off from Redis) stops
  serving 2 s before the lease can expire, so two instances never serve one
  environment at once. A late write from a deposed owner is rejected by its
  fencing token.

Failover takes about 10–12 s (target: under 15 s).

## Callbacks

Callbacks go through the same egress policy as RECORD and proxy (allow-list
and private-range block in server mode, DNS pinned, every resolved address
tried in turn). They **never follow redirects**: the `Location` target has not
been through the egress policy, so following it would reopen SSRF. Instead,
every delivery is written to the environment's request log with mode
`callback` (the callback URI as the path, the upstream status, and an `error`
for failures). A 3xx is reported as `redirect_not_followed` with the
`Location`; point the callback at the final URL. Connection errors, egress
denials and 4xx/5xx answers are logged the same way and raised as a
`callback_failed` runtime warning. In Studio, filter the Logs panel by
`callback`; over the API, `GET /api/environments/:id/logs`.

## Health

- `GET /api/health` is the readiness check. It answers `503` with
  `status: "degraded"` and `degraded: ["redis"]` while this instance has lost
  its Redis lease connection (it cannot prove or look up ownership, and its
  gateway answers `503` + `Retry-After: 2` with reason `failover_in_progress`
  and detail `redis_unavailable`).
  Otherwise `200` with `status: "ok"`.
- `GET /api/health/live` is the liveness check and always answers `200`, so a
  Redis outage takes pods out of rotation without restart-looping them. The
  Helm chart uses it for `livenessProbe`.

## Verification, sequences, scenarios and SSE (§14)

### Request journal and verify (CV-1..CV-11)

Every request a running mock answers is appended to an in-memory journal
before the response is sent (synchronous append, so a `verify` right after a
call always sees it). Each entry records method, path, query, redacted
headers, a body capped at 64 KB plus its SHA-256, the status, the route and
response that matched, and `matchedBy`: `route` (any route, including CRUD,
GraphQL and SOAP), `cassette` (answered from the cassette, in record or replay
mode), `proxy` (proxy fallback) or `miss` (nothing matched, including a cassette
miss). Any other `matchedBy` value in a filter or a verify is a `400`. Caps: 10 000 entries, 24 h, 64 MB per
environment (`MOCKORA_JOURNAL_MAX_BYTES`, minimum 1 MB).

**Redaction happens at capture.** Secret headers (`Authorization`, `Cookie`,
`X-Mockora-Env-Token`, any `MOCKORA_REDACT_HEADERS`) and secret query
parameters are replaced with `[REDACTED]` before the entry is stored, so a
secret never sits at rest in memory, in the Redis/file backup or in a
response. This is intended: every caller sees redacted journal and verify
rows, admin sessions included.

So that `verify` can still check a secret header, the journal stores an
HMAC-SHA256 of each redacted header value next to the redaction. The key is
the organization's H-7 key (HKDF of the deployment master, the same key as
cassette body hashes), with a domain-separated input (header name and value).
A `headers` matcher on a redacted header matches when the HMAC of the
expected value equals the stored one, so
`{"headers": {"authorization": "Bearer <the token you sent>"}}` works without
the API ever holding the token. The HMACs are internal: `GET /requests` and
`verify` never return them. A standalone runtime without an H-7 key stores no
HMAC, and such a matcher never matches.

Matching a secret header's value confirms a guess, so it is limited (R3-2):

- A value matcher on a secret header (the redacted ones above, plus any name
  that looks secret: `*token*`, `*secret*`, `*api-key*`, `*session*`,
  `x-csrf-token`, ...) needs the `write` scope on an API token (`403
  forbidden_scope`, `missing: ["write"]` otherwise) and the editor role for a
  session or key.
- Presence-only matchers are open to every verify caller: `true` means the
  header was sent, `false` that it was not, e.g.
  `{"headers": {"authorization": true}}`.
- The literal `[REDACTED]` (any case) as a header or query matcher value is
  `400 redacted_literal_not_allowed`; it would match any secret.
- For API tokens, every `verify` and `GET /requests` call counts against the
  same per-token limiter as writes (`MOCKORA_TOKEN_WRITE_LIMIT` per
  `MOCKORA_TOKEN_WRITE_WINDOW_MS`, shared through Redis in server mode):
  `429 rate_limited` with `Retry-After`.

The journal belongs to the owner instance and carries the owner's **epoch**
(a random UUID per mock start; a restart, failover or restore produces a new
one).

| Endpoint | Role | Meaning |
| --- | --- | --- |
| `POST /api/environments/:id/verify` | viewer | Count journal entries matching a request pattern |
| `GET /api/environments/:id/requests?unmatched=1&matchedBy=&limit=&cursor=` | viewer | List journal entries, newest page first; `limit` defaults to 200 and anything larger is clamped to 200; `nextCursor` pages older entries |
| `DELETE /api/environments/:id/requests` | editor | Reset the journal (and start a clean epoch window) |
| `GET /api/environments/:id/scenarios` | viewer | Scenario state and sequence positions |
| `POST /api/environments/:id/scenarios/reset` `{ name? }` | editor | Reset one or all scenarios and sequences |

All of them are forwarded to the owner when called on another instance, and
answer `409 mock_not_running` when the mock is stopped.

A verify body: `{ method, path | pathRegex, headers (value, or true / false for
present / absent), query, body: { equals |
contains | jsonPath }, count: { exactly | atLeast | atMost }, since, until,
epoch, matchedBy, allowRestored }`. Regexes use RE2 (linear time, 512 chars
max). `jsonPath` uses JSONPath with script evaluation turned off; filter
expressions (`[?(...)]`) are rejected with `400 invalid_verify_request`. The
shorthand `$.a.b == 1` compares the selected value. A failed verify returns up
to five near-misses (entries that matched some fields) with the fields that
differed.

If the time window, or the requested `epoch`, reaches across an ownership
change (restart, failover, restore), the counts cannot be trusted and the
call answers `409 journal_epoch_changed` with the current `epoch`. Restored
entries from a backup only count with `count.atLeast` plus
`allowRestored: true` (the result then says `source: "restored"`); an
`exactly`/`atMost` check across a change is always a 409.

CLI: `mockora verify --env <id> --method POST --path /pay --exactly 1`
(also `--path-regex`, `--at-least`, `--at-most`, `--header k:v`,
`--query k=v`, `--body-equals`, `--body-contains`, `--body-json-path`,
`--since`, `--until`, `--epoch`, `--matched-by`, `--allow-restored`,
`--api`/`MOCKORA_API_URL`, `--key`/`MOCKORA_API_KEY`). Exit code 0 when the
check passes, 1 when it fails (with the near-misses printed), 2 for a usage or
HTTP error.

CV-6 (MCP tools for verify) is deferred: the repo has no MCP server yet.

### Sequences and scenarios (SQ-1..SQ-8)

A route's `responseMode` is `rules` (default), `sequential` or `random`.

- `rules` is deterministic: the first enabled response whose rules match;
  with no match, the `isDefault` response, then the first response without
  rules, then the first enabled one. `random` is opt-in, and `randomSeed`
  makes it reproducible.
- `sequential` walks the enabled responses in order. `sequenceEnd` decides
  what happens after the last one: `loop`, `stick-on-last`, or `404`
  (`404 { "reason": "sequence_exhausted" }`). The position is sent as
  `X-Mockora-Sequence`.
- A response with a `scenario: { name, requiredState, newState }` is only
  eligible while scenario `name` is in `requiredState` (scenarios start in
  `Started`; an empty `requiredState` means any); serving it moves the
  scenario to `newState`.

The position is chosen before environment latency is applied. Sequence and
scenario state live with the owner and reset on a session reset (reset
session, cassette upload or clear, traffic-mode change) and on an ownership
change; applying a change to the environment keeps them.
`X-Mockora-Session` is sent in every mode.

### Server-sent events (SE-1..SE-10)

A route response with `sse` streams `text/event-stream`. `source: "events"`
plays a list of `{ event?, data, id?, retry?, delayMs? }`; `source: "script"` runs the
response script with `context.send(event)` / `context.end()` (a script that
sends nothing for `scriptIdleMs`, default 5 s, is ended). `afterLast` is
`close` or `keep-open`; `dropAfter` drops the connection deliberately after
that many events (no final event); `jitterMs` adds random delay. Limits: 1 000
events, 10 min per stream, 100 open streams per environment (`503` with
`Retry-After: 2` and `reason: stream_limit`), 15 s keep-alive comments, 1 MB of
unsent data before a slow client is dropped. Streams go through the gateway
unbuffered.

Event ids and resume (`Last-Event-ID`):

- An event without a configured id is sent with `id: <epoch>.<index>`
  (0-based index, epoch = the session epoch). A configured id is sent as is.
- A resume with a synthesized id from the current epoch continues at
  `index + 1`. A configured id is looked up in the current epoch's event list;
  the first match continues after it.
- An id from another epoch, an unknown id, or a malformed synthesized id
  restarts at event 0, preceded by an `event: mockora-reset` frame.

### Runtime state backup (RB-1..RB-10)

The journal and the scenario/sequence state are written to a backup every 2 s
when they changed: a Redis stream and hash (`mockora:rt:{envId}:journal`,
`:state`, capped at 10 000 entries and 24 h) in server mode with `REDIS_URL`,
or files under `MOCKORA_DATA_DIR/runtime/<envId>` (`0600`) in desktop/file
mode. Headers are redacted before they are stored. A new owner restores the
journal (entries marked `restored`) and, when the environment's
`restoreRuntimeState` is on, the scenario and sequence positions. A corrupt
backup is set aside (`.corrupt`) with a warning, and a backup failure is
logged without failing requests. Deleting an environment deletes its backup.
Postgres without Redis and without `MOCKORA_DATA_DIR` keeps no backup. The
backed-up journal uses the same caps as the live one, including
`MOCKORA_JOURNAL_MAX_BYTES` (RB-4).

What "Redis down" means in server mode (B8):

- **Only the backup fails** (a flush errors, Redis is slow or full, the
  stream write is rejected, but this instance still holds its lease): the
  flush error is logged and skipped. Serving and `verify` carry on unaffected.
- **Redis is fully unreachable**: Redis is also where ownership lives, so
  the owner can no longer prove its lease and fences itself. Requests in
  flight at that moment get `503` with reason `not_owner`. After that, the
  `/m` gateway and the journal calls (`verify`, `GET /requests`, ...) on an
  instance cut off from Redis answer `503` + `Retry-After: 2` with reason
  `failover_in_progress` and detail `redis_unavailable` (B13), until Redis is
  back and a new owner has started (a new epoch). This is the intended EN-41
  behaviour, not a backup failure.

## Known limitations

- **H-7 master key at rest.** The master secret behind the per-org body-hash
  keys is stored in plaintext in Postgres (`instance_secrets`, or
  `data/secrets/cassette-hash.key` at `0600` in desktop mode). Anyone with
  read access to that table can recompute every org's body hashes (not the
  bodies themselves). It will be wrapped by the E3 KMS integration; until
  then, restrict database read access, or set `MOCKORA_CASSETTE_HASH_KEY` from
  your secret manager so it never lands in the database.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MOCKORA_CASSETTE_HASH_KEY` | generated once, stored (Postgres `instance_secrets`, or `data/secrets/cassette-hash.key`) | Master for the per-org body-hash keys. Changing it makes recorded body hashes stop matching |
| `MOCKORA_REDACT_HEADERS` / `MOCKORA_REDACT_RESPONSE_HEADERS` / `MOCKORA_REDACT_QUERY_PARAMS` | – | Extra names to redact (comma-separated) |
| `MOCKORA_UPSTREAM_TIMEOUT_MS` | 30000 | Upstream timeout for record, proxy and forward-mutate |
| `MOCKORA_FILE_ROOT` | unset (file responses answer 403) | Directory file responses may read from in server mode |
| `MOCKORA_DESKTOP_ALLOW_LAN` | unset | Desktop mocks bind `127.0.0.1` unless set to `1` |
| `MOCKORA_JOURNAL_MAX_BYTES` | 67108864 (64 MB) | Request journal size cap per environment |
| `MOCKORA_LEASE_TTL_MS` / `MOCKORA_LEASE_RENEW_MS` / `MOCKORA_LEASE_FENCE_MARGIN_MS` | 10000 / 3000 / 2000 | Ownership lease timing |

A cassette moved to an environment in another organization replays requests
without a body, but body-matched requests miss there: the body hashes were
made with the other org's key.

## Trying it locally

`npm run dev` (or `npm run dev:infra`) starts Postgres and Redis from
`docker-compose.dev.yml` on `127.0.0.1`. That stack has no built-in password:
on the first run the script generates a random one with `crypto.randomBytes`
and appends it to your untracked `.env` as `MOCKORA_DEV_PG_PASSWORD` (the file
is created `0600` and the script refuses to write if `.env` is not
git-ignored). Later runs reuse it. To pick your own, set
`MOCKORA_DEV_PG_PASSWORD` in `.env` before the first run; if you change it
after the dev volume exists, run `npm run dev:infra:down` and remove the
`mockora-dev_mockora-dev-postgres` volume so Postgres re-initialises.
`npm run dev:file` needs no Docker or password.
