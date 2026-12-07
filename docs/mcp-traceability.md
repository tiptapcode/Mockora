# MCP server spec (rev 4): traceability

Spec item → code → tests. Test files: `packages/mcp/test/{tools,config,redact}.test.ts` (mocked API, in-process
over `InMemoryTransport`), `packages/mcp/test/live.test.mjs` (real API, spawns the stdio bundle, desktop + server
mode), `apps/api/test/http-tokens.test.mjs` (file + desktop mode), `apps/api/test/http-tokens-postgres.test.mjs`
(Postgres + Redis, two instances; CI integration job), `apps/api/test/http-journal.test.mjs`,
`apps/api/test/http-auth-round3.test.mjs`, `apps/api/src/middleware.test.ts`, `apps/api/test/http-route-fuzz.test.mjs` (every /api route × path spellings × caller classes), `apps/api/src/auth/{token-guard,route-policy,audit}.test.ts`, `scripts/check-mcp-bundle.test.mjs`, `scripts/release*.test.mjs`,
`apps/web/src/components/ApiTokensPanel.test.tsx`; plugin: `Mockora-cursor-plugin/scripts/validate.mjs`.

## Decisions and sections

| Item | Code | Tests |
|------|------|-------|
| M1 package `@mockora/mcp`, shared code bundled | `packages/mcp/package.json`, `tsup.config.ts`, `scripts/check-mcp-bundle.mjs` | `check-mcp-bundle.test.mjs` (M-T22) |
| M2 stdio | `packages/mcp/src/index.ts` | `live.test.mjs` (spawns `dist/index.js` over stdio); `tools/config.test.ts` run the same server in-process |
| M3 scoped personal tokens (expiry, creator, role cap) | `apps/api/src/auth/api-keys.ts` (`effective`: token scopes ∩ creator's current role, ≤ 30 s cache in Postgres), per-route policies (`route-policy.ts`), migrations `010_api_tokens_audit.sql`, `011_token_creator_state.sql`, `012_principal_admin_role.sql`, `packages/shared/src/api-tokens.ts`, `/api/auth/tokens`, `PATCH /api/auth/keys/:id`, `PUT /api/auth/principals/:principal` | `http-tokens.test.mjs` (M-T7/8/9, role drop, revoke/disable cascade, D2 409), `http-tokens-postgres.test.mjs`, `token-guard.test.ts` |
| M4 confirm + scope for destructive | `packages/mcp/src/tools/common.ts` (`defineTool`), route policies (`policy({ scopes: ['destructive'] })` at registration) | M-T1, M-T2, M-T30, M-T31 |
| M5 If-Match on writes | `packages/mcp/src/client.ts`; DELETE env requires If-Match (428) in `apps/api/src/index.ts` | M-T3, M-T4, M-T25, `http-tokens.test.mjs` D5 |
| M6 desktop 0600 token file | `apps/api/src/auth/desktop-token.ts` (scopes capped below `destructive`, L8), `packages/mcp/src/config.ts` (lazy lookup, loopback only), `client.ts` (401 → re-read once) | `http-tokens.test.mjs` (0600, reuse, rotation → 401, L8), `config.test.ts` (M-T11, H2, D1, D11) |
| §3 configuration, version check, startup report | `config.ts` (L7 / D9 / D11 checks), `client.ts` (`ensureCompatible`), `index.ts` (stderr: mode, API version, scopes), `version.ts`, `/api/health` `apiVersion` | M-T10, M-T21, `config.test.ts` "config hardening", `live.test.mjs` M-T21 |
| §4 tools (36) | `src/tools/{read,write,traffic,destructive,journal}.ts`; strict args (`installStrictToolCalls`, M6 of QA) | `tools.test.ts` (every tool, M6 strict args), `live.test.mjs` |
| §4.5 never exposed | no tool for egress / env tokens / API tokens / membership (`rotate_env_token` keeps its name but only refuses with `rotate_in_studio`, no API call); route policies `tokens: false` / `sessionOnly` (`route-policy.ts`); API redacts raw traffic reads for token callers (`redactsTraffic`) | `http-tokens.test.mjs` "§4.5" and "D4", `tools.test.ts` |
| §4.6 thin wrappers | `src/tools/journal.ts`: one call each, arguments through; S-4 caps + S-3 wrapping applied here (D6), cursor paging (D7) | `tools.test.ts` "§4.6 thin wrappers (M-T32)", `http-journal.test.mjs` D7 |
| §4.6 MV-1 scopes | `TOOL_CATALOG` scopes (`traffic` reads, `destructive` resets) | `tools.test.ts` scope table |
| §4.6 MV-2 reset needs confirm, then scope | `defineTool` confirm check; API 403 `forbidden_scope` | `tools.test.ts` (M-T30, M-T31) |
| §4.6 MV-3 §14 errors pass through | `src/errors.ts` (`fromApiResponse`) | `tools.test.ts` "MV-3 / M-T33" |
| §5 resources and prompts | `src/resources.ts`, `src/prompts.ts` | `tools.test.ts` "resources and prompts (§5)" |
| §6 S-1 authorization server-side | `route-policy.ts` (per-route policy, canonical paths), `api-keys.ts`; the MCP only refuses early (confirm, args) | M-T1, M-T29, M-T31, `http-route-fuzz.test.mjs` |
| §6 S-2 destructive: confirm, then scope | `defineTool`; route policies | M-T2, M-T30, M-T31 |
| §6 S-3 untrusted content | `src/untrusted.ts`; journal entries and request bodies wrapped (D6); plugin `rules/mockora-safety.mdc` (`alwaysApply: true`) | M-T14, `tools.test.ts` D6 |
| §6 S-4 output caps | `packages/shared/src/redact.ts` (`preview`, `capUtf8`: 2 KB per field, `truncated: true`; `MAX_ROWS` 200); `journal.ts` caps per field; cursors on list tools | `tools.test.ts` "D6 / S-4", `redact.test.ts` |
| §6 S-5 audit | `apps/api/src/auth/audit.ts` (JSONL rotates at 10 MB × 5; `tool` is client-reported), `/api/audit`, Studio Audit tab | M-T16, `audit.test.ts`, `http-tokens-postgres.test.mjs` |
| §6 S-6 tokens never shown | `client.ts` scrubbing, shared `redact.ts` `scrubText`; API redaction for token callers (D4) | M-T24, `http-tokens.test.mjs` D4 |
| §6 S-7 rate limit | `TokenWriteLimiter` in `token-guard.ts` (Redis sliding window in server mode, per-process in desktop) | M-T17, `token-guard.test.ts`, `http-tokens.test.mjs` boundary, `http-tokens-postgres.test.mjs` shared limit |
| Egress on cassette target (M-T5/6) | save-time egress check on PUT and POST `/api/environments` for token callers | M-T5, M-T6, `http-tokens.test.mjs` |
| §7 error shape | `src/errors.ts`; bad arguments → `validation_failed` | `redact.test.ts` (`fromApiResponse`), `tools.test.ts` |
| §8 Studio API tokens + audit | `apps/web/src/components/{ApiTokensPanel,AuditPanel}.tsx` (tab only when `tokensEnabled`, revoke confirmation), `lib/api.ts` | `ApiTokensPanel.test.tsx` (incl. interactive revoke) |
| §9 plugin | `Mockora-cursor-plugin` (`mcp.json`, rule, skills, agent, commands, README) | `validate.mjs` (M-T23) |
| Licence (decided t142u) | MIT: `packages/mcp/LICENSE`, `license` in `packages/mcp/package.json`; plugin `LICENSE` + `plugin.json` | `release-workflow.test.mjs` (package is MIT) |
| §10 release | `scripts/release.sh --with-mcp`, `release-bump.mjs`, `.github/workflows/release-mcp.yml` (pinned actions, `npm-release` environment, tag-on-main, trusted publishing) | `release.test.mjs`, `release-workflow.test.mjs` |

## §11 tests

| Test | Covered by |
|------|-----------|
| M-T1 | tools, live, http-tokens |
| M-T2 | tools |
| M-T3 | tools |
| M-T4 | tools |
| M-T5 | tools, live, http-tokens |
| M-T6 | live, http-tokens |
| M-T7 | http-tokens |
| M-T8 | tools, live, http-tokens: server mode (revoked / expired → 401), desktop mode (rotated or bogus bearer → 401 on list and delete; no bearer still works), file mode (bogus bearer → 401) |
| M-T9 | http-tokens (create cap, role drop via `PATCH /api/auth/keys/:id`), http-tokens-postgres (role drop seen by a second instance), token-guard |
| M-T10 | tools, live |
| M-T11 | config |
| M-T12 | config: a full in-process tool run (`InMemoryTransport`, not the spawned bundle) with an fs watch on the data dir |
| M-T13 | redact, tools |
| M-T14 | tools; plugin rule `mockora-safety.mdc` |
| M-T15 | tools, live |
| M-T16 | live, http-tokens, http-tokens-postgres |
| M-T17 | tools, live, http-tokens (60/61 and N/N+1 boundary), token-guard, http-tokens-postgres (shared across instances) |
| M-T18 | tools |
| M-T19 | tools, live |
| M-T20 | tools |
| M-T21 | tools, live |
| M-T22 | check-mcp-bundle (bundle has no internal deps). **Open:** `npx -y @mockora/mcp@^1` needs a published 1.x |
| M-T23 | plugin `validate.mjs` (manifest valid). **Open:** the pin warns until 1.x is on npm (`STRICT_NPM=1` fails) |
| M-T24 | tools, live |
| M-T25 | live |
| M-T26 | tools, live |
| M-T27 | live |
| M-T28 | live |
| M-T29 | live, http-tokens |
| M-T30 | tools, live |
| M-T31 | tools, live, http-tokens (desktop token → 403 on delete, asserted unconditionally) |
| M-T32 | tools (one call each, arguments through, reset bodies unchanged) |
| M-T33 | tools |

## QA findings (Mira, 5afd703) → fixes

| Finding | Decision | Fix |
|---------|----------|-----|
| B1 desktop bad bearer accepted | D1 | `middleware.ts`: a presented bearer that fails verification is 401 in every mode; MCP re-reads the token file once on 401 |
| B2 tokens outside server mode | D2 | `tokensEnabled()` = server mode + auth enforced; 409 `tokens_require_server_mode`; Studio hides the tab |
| H1 creator revoke / role drop | D3 | live creator cap + cascade (`api-keys.ts`), migration 011, admin role/disable endpoints |
| H2 token file read only at start | — | lazy lookup on every call (`client.ts` `ensureToken`) |
| H3 API returns raw traffic to tokens | D4 | shared redactor in `@mockora/shared`; logs, journal, verify, cassette, SSE redacted for token callers |
| M1 env delete without If-Match | D5 | 428 |
| M2 / M3 caps and wrapping | D6 | `journal.ts` caps per field and wraps entries |
| M4 no paging | D7 | opaque cursor on `GET /requests` and `list_unmatched_requests` |
| M5 safety rule optional | — | plugin `mockora-safety.mdc` `alwaysApply: true` |
| M6 bad args shape | — | strict zod parse, §7 `validation_failed` |
| M7 POST env skips egress | D8 | egress check on create |
| M8 missing tests | — | see M-T8, M-T9, M-T17, M-T31, M-T32 rows and `http-tokens-postgres.test.mjs` |
| D9 legacy `mkr_` keys | D9 | MCP refuses them; API blocks them on `/api/auth/keys`, `/api/auth/principals`, `/api/audit` (`sessionOnly` route policy, any spelling: N1) |
| L1 release workflow | — | see §10 row |
| L2 literal test token | — | generated at runtime |
| L3 this document | — | S-numbers per spec, M-T12 wording, §4.5 / MV / S-4 rows |
| L4 / D11 token file off-box | D11 | loopback only; non-loopback URL must be https |
| L5 audit | — | rotation, client-reported label, `mkr_` via D9 |
| L6 / D10 per-process limit | D10 | Redis window in server mode |
| L7 empty / literal `${env:...}` | — | clear config errors; plugin README documents MOCKORA_TOKEN for servers |
| L8 desktop scopes | — | `destructive` never granted to the desktop token |
| L9 revoke without confirmation | — | confirmation dialog + interactive tests |

## QA findings (Mira, 27ab403) → fixes

| Finding | Fix | Tests |
|---------|-----|-------|
| N1 / N2 path spelling bypassed guards (N2 also on `main`) | Paths are case-insensitive. `canonicalizeApiPaths` runs before routing and every guard: decode once, 400 on encoded `/` `\` NUL or `..`, fold duplicate/trailing slashes, `.` segments and `;params`, lower-case static segments only (route params keep their bytes); `/m` untouched. Every /api route declares a policy (`public`, `role`, `sessionOnly`, `tokens`, `scopes`, `refine`) at registration; the guard is bound to the matched route (`req.route`); routes without one are denied (500 in tests, 403 at runtime). Path-string RULES / `LEGACY_KEY_BLOCKED` / `PUBLIC_PATHS` removed. | `http-route-fuzz.test.mjs` (fails on 27ab403: e.g. write token `POST /api/AUTH/keys` 201), M-T1 / M-T29 / M-T31 by hand, `route-policy.test.ts`, `token-guard.test.ts` canonicalisation |
| N3 token sent before the config check | `send()` / `ensureCompatible()` throw `configProblem` before any network call; `/api/health` never carries Authorization | `config.test.ts` N3 (LAN listener sees nothing; health without Authorization) |
| N4 rows unreachable without `limit` | `list_unmatched_requests` sends `limit = min(asked ?? 50, 200)` (clamped, never rejected: R3-6) | `tools.test.ts` N4, `live.test.mjs` N4 (257/257) |
| N5 session claim overrode admin role | `principal_roles.admin_set`: an admin-set role wins; a claim only seeds (completed in round 3) | `http-tokens.test.mjs` N5, `token-guard.test.ts` |
| N6 disable left key and session working | disabled `key:` → key 401; disabled `session:` → 401 and `sessions_revoked_at` (stays revoked after re-enable); tokens revoked | `http-tokens.test.mjs` N6 |
| N7 placeholder shown as connection error | config error first (see N3) | `config.test.ts` N7 |
| N8 server told to start desktop | no-token hint from the public health `runtime` | `config.test.ts` N8 |
| N9 token-shaped literals in tests | built at runtime | — |
| Q7 capture-time redaction | intended, documented (`record-replay.md`); per-org HMAC of redacted header values; verify matches on it; never returned | `journal.test.ts` Q7, `http-journal.test.mjs` Q7 |
| Q8 `NPM_TOKEN` fallback | kept until the first trusted publish, removal noted in `RELEASE.md` | `release-workflow.test.mjs` |
| Plugin `mcp.json` | desktop default has no `env` block; README shows the server variant | plugin `validate.mjs` |

## QA findings (Mira, round 3 at 6b1a8e3) → fixes

Route count: the API registers **59** /api routes (58 in `index.ts` plus `GET /api/gateway/routes` in
`mock-gateway.ts`); the manifest lists 59 with 0 unpoliced, and `http-route-fuzz.test.mjs` fails on any route
without a policy.

| Finding | Fix | Tests |
|---------|-----|-------|
| N5 a claim raised an unseeded role | The first claim seeds `principal_roles.role`; after that a claim can only lower it (stored, atomic `CASE` upsert in Postgres), whether or not an admin set it. An admin-set row is never rewritten by a claim; a lower claim still caps that request. Raising only through `PUT /api/auth/principals`. Migration `013` lets a disable-before-login row hold no role. | `http-auth-round3.test.mjs` N5, `http-tokens-postgres.test.mjs` N5 (round 3: viewer seeded on A, admin claim on B stays viewer; lower claim persists across instances), `token-guard.test.ts` |
| R3-1 SSE outlived a disable | `ApiKeyStore.onRevoked` fires on disable, key / token revoke and creator cascade; `store.publishAuthRevoked` re-checks every open `/api/events` stream on every instance (Redis bus `auth.revoked`, and locally) by re-identifying its bearer (fresh reads), and ends streams that no longer authenticate. Heartbeats re-check too. | `http-auth-round3.test.mjs` R3-1 (session, token, key revoke cascade, key disable; < 2 s; unrelated stream stays open), `http-tokens-postgres.test.mjs` R3-1 (disable / revoke on A closes streams on B < 2 s) |
| R3-2 verify secret-header oracle | A value matcher on a secret header needs `write` (token, route-policy `refine: verifyScopes`) or editor (session / key); presence-only `true` / `false` matchers stay open; `[REDACTED]` (any case) in a header or query matcher → `400 redacted_literal_not_allowed` (API and runtime); token `verify` and `GET /requests` count against the shared S-7 limiter (`limited: true`) | `http-auth-round3.test.mjs` R3-2, `http-tokens.test.mjs` "R3-2 … same limiter", `journal.test.ts` R3-2, `tools.test.ts` (presence matchers pass through) |
| R3-3 500 on create without name | `POST /api/organizations` / `/api/workspaces` validate `name` (and `organizationId`) → `400 validation_failed`. `errorHandler` logs every error with a request id and returns `{ error: 'Internal Server Error', reason: 'internal_error', requestId }` for any 5xx in every mode; owner-forward 503 and gateway 502 no longer echo error text | `http-auth-round3.test.mjs` R3-3, `middleware.test.ts` |
| R3-4 bare 400 before auth | Caller identification and `authenticateBeforeBody` (bad credential, or none where the matched route needs one → JSON 401) run before the body parsers; scopes, roles and `refine` stay in the route guard | `http-auth-round3.test.mjs` R3-4 (chunked DELETE / PUT, malformed POST; none and bogus bearer) |
| R3-6 limit > 200 rejected | Clamped to 200 in the MCP (`list_unmatched_requests`) and the API (`GET /requests`, default 200) | `tools.test.ts` N4 / R3-6 (201, 500, 10 000 → 200), `http-auth-round3.test.mjs` R3-6 |

## Open

- npm publish of `@mockora/mcp` 1.x (deferred by Timothy, t142u). Closes the open halves of M-T22 (`npx` start) and M-T23 (pin exists on npm).
- Before the first publish: add required reviewers to the `npm-release` GitHub environment and configure the npm trusted publisher for `release-mcp.yml`.
