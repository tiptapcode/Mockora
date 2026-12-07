# Mockora stack best practices (Express + Next.js)

Authoritative references we follow:

- [Express: performance & reliability](https://expressjs.com/en/advanced/best-practice-performance.html)
- [Express: security](https://expressjs.com/en/advanced/best-practice-security.html)
- [Next.js 15 production checklist](https://nextjs.org/docs/15/app/guides/production-checklist)
- [Next.js caching](https://nextjs.org/docs/15/app/guides/caching)

Repo agent skill: `.cursor/skills/mockora-fast-stack/SKILL.md`

## Express API (`apps/api`)

| Practice | Status in Mockora |
| --- | --- |
| `NODE_ENV=production` in Compose/Helm | Yes |
| Disable `X-Powered-By` | Yes (`middleware.ts`) |
| Helmet security headers | Yes |
| Compression for JSON | Yes (`compression`) |
| Request body size limits | Yes (`5mb`) |
| Async I/O only on request path | Yes (scripts in worker) |
| Central error handler | Yes |
| HTTP server timeouts | Yes (`configureServerTimeouts`) |
| Trust proxy behind Ingress | Opt-in `TRUST_PROXY=1` |
| CORS lockdown | Opt-in `CORS_ORIGINS=https://…` |
| Cache hot mock routes in memory | Yes (data plane) |
| Avoid sync FS on hot path | File store only at boot / writes |

### Do

- Serve list/status polls from **memory cache**, not Postgres round-trips.
- Use `/api/runtime/statuses` for UI polling (not full `/api/environments`).
- Keep CPU work (script sandbox) off the main thread (worker already).

### Don’t

- Don’t enable Postgres/Redis in desktop mode.
- Don’t `JSON.stringify` giant trees on every 4s poll.
- Don’t leave unbounded log buffers (capped at 500).

## Next.js studio (`apps/web`)

| Practice | Status in Mockora |
| --- | --- |
| App Router + Server Components by default | `layout`/`page` server; `StudioLoader` client island |
| `output: 'standalone'` for Docker | Yes |
| `poweredByHeader: false` | Yes |
| `compress: true` | Yes |
| Dynamic import heavy editors (`ssr: false`) | Monaco + whole `StudioApp` via `StudioLoader` |
| `optimizePackageImports` | Monaco |
| Static asset cache headers | Favicons / icons |
| Pause background fetch when tab hidden | Studio poll |
| `loading.tsx` / `error.tsx` | Yes |
| Concurrent updates (`startTransition` / `useDeferredValue`) | Refresh, logs, log filter |
| Memoized shells | `EnvSidebar`, `LogsPanel`, `CodeEditor`, `RuleBuilder` |
| Optimistic start/stop | Yes — no full env reload on toggle |

### Do

- Keep `"use client"` at the studio boundary (`StudioLoader` / panels), not in `layout.tsx`.
- Prefer lightweight status endpoints for intervals; SSE for definition changes.
- Keep Monaco edits local (debounce) so typing does not re-render the whole tree.
- Ship production `next start` / standalone — never measure perf with `next dev`.

### Don’t

- Don’t pull Monaco into the server bundle.
- Don’t refetch entire environment graphs on a timer or on start/stop.
- Don’t `JSON.stringify` large trees/logs on every poll — use cheap field compares.

## Auth

- Optional by default (desktop / local).
- Set `MOCKORA_ADMIN_API_KEY` (and/or `MOCKORA_AUTH_REQUIRED=true`) to enforce Bearer / `X-Mockora-Key`.
- Roles: `admin` | `editor` | `viewer` (see `/api/auth/keys`).

## Mock gateway

- Stable path: `http://<api>/m/<environmentId>/...` proxies to the running mock port.
- **`/m` is public by design.** It is the data plane that clients and tests call, so it needs no Studio sign-in and no share. The environment id is the address (a random UUID, not a secret on its own). An id that does not exist and an environment that is not running answer the same `404` with `reason: "mock_not_found"`, so `/m` cannot be used to find out which ids exist. To require a credential on a mock, run it in server mode in RECORD or REPLAY mode: those answer only with the environment token (`X-Mockora-Env-Token`, see [record-replay.md](./record-replay.md)). Mock mode is open. Everything under `/api` still needs sign-in or a key.
- Redis registry (`mockora:runtime:<id>`) enables cross-pod resolution when mocks run on another replica.

## Realtime

- Studio uses SSE `/api/events` for environment/runtime change fan-out (EventSource + optional `?apiKey=`).

## Speed checklist (PR gate)

1. New API list endpoints: cache-first or paginated?
2. New studio polling: hidden-tab aware + minimal payload?
3. New client deps: dynamic import if > ~50KB?
4. `NODE_ENV=production` verified in deploy manifests?
5. No sync `fs` / heavy CPU on request handlers?
