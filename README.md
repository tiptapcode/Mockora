<p align="center">
  <img src="docs/assets/mockora-hero.png" alt="Mockora — mock APIs with rules, templating, CRUD, scripts, and forward+mutate" width="720" />
</p>

<div align="center">

[![Node.js 22](https://img.shields.io/badge/node-22-green.svg?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Next.js 15](https://img.shields.io/badge/Next.js-15-black.svg?logo=next.js&logoColor=white)](https://nextjs.org/)
[![codecov](https://codecov.io/gh/tiptapcode/Mockora/graph/badge.svg?token=pB7X1WGrKh)](https://codecov.io/gh/tiptapcode/Mockora)

</div>

<h1 align="center">Mockora</h1>

Mockora is an API mocking studio for desktop (Electron, file storage) and self-hosted server (PostgreSQL, optional Redis). Create rules, template responses, simulate stateful CRUD, run sandboxed `handler(event, context)` scripts, and forward requests then mutate the response the client sees.

Built with a Next.js web UI and an Express mock runtime:

- Desktop: a standalone Electron application with local file-based storage.
- Self-hosted: a multi-tenant web server. PostgreSQL holds the control plane. Redis is optional; it is used for the cache bus and the `/m` registry when you run more than one API instance.

<h2 align="center">Requirements</h2>

- **Node.js 20 or later, below 24** (CI and releases use **22**; `engines` in `package.json` is `>=20 <24`)
- npm 10+ (ships with Node 20+)

<h2 align="center">Build process</h2>

This is an npm workspaces monorepo. Shared libraries compile to `packages/*/dist` and must exist before the API, CLI or MCP server can import them.

| Command | What it builds |
| --- | --- |
| `npm run build:packages` | `@mockora/shared` → `@mockora/runtime` → `@mockora/cli` → `@mockora/mcp` |
| `npm run build` | Packages **plus** API, web (Next), and desktop (Electron main) |

`npm run dev` and `npm run dev:desktop` run `build:packages` for you. Re-run `build:packages` yourself after changing code under `packages/`, or after a fresh `npm install` if you prefer an explicit step.

<h2 align="center">Quick start</h2>

```bash
npm install
npm run dev            # Postgres + Redis in Docker (dev:infra), API + web in the browser
# or
npm run dev:file       # no Docker: file storage, API + web
# or
npm run dev:desktop    # file storage + Electron window
```

| URL | Service |
| --- | --- |
| http://127.0.0.1:3000 | Studio (Next.js) |
| http://127.0.0.1:4000 | Control API |
| http://127.0.0.1:4010 | Demo mock (after you Start an environment) |

<h2 align="center">IDE plugins & MCP</h2>

Mockora plugins connect your IDE to the `@mockora/mcp` server so agents can manage mocks, routes, logs and record/replay:

- [Cursor plugin](https://github.com/tiptapcode/Mockora-cursor-plugin) — install and setup in that repo
- [Claude Code plugin](https://github.com/tiptapcode/Mockora-claude-plugin) — install and setup in that repo

From a checkout, run `npm run build:packages` and point the MCP client at `packages/mcp/dist/index.js`. Configuration, tools and scopes are in [`packages/mcp/README.md`](packages/mcp/README.md). `npm test` includes the MCP package tests.

<h2 align="center">Run options</h2>

| Script | Starts | When to use |
| --- | --- | --- |
| `npm run dev` | dev:infra + API + web | **Default local / web**: Postgres + Redis from `docker-compose.dev.yml` on localhost, `.env` loaded; the first run generates a random `MOCKORA_DEV_PG_PASSWORD` into your untracked `.env`. Fails fast (pointing at `dev:file`) without Docker or with ports 5432/6379 taken |
| `npm run dev:file` | API + web | No Docker: file storage, `DATABASE_URL` / `REDIS_URL` ignored |
| `npm run dev:infra` / `dev:infra:down` | Postgres + Redis | Start/stop the local dev stack only |
| `npm run dev:desktop` | API + web + Electron | Local desktop shell; file storage (`MOCKORA_MODE=desktop`), `DATABASE_URL` / `REDIS_URL` unset |
| `npm run dev:api` | API only | Backend work; builds packages first |
| `npm run dev:web` | Next only | UI work when API is already running on `:4000` |
| `npm run build:packages` | Shared libs + MCP | Manual compile of workspace packages |
| `npm run build` | Everything | Full production-style compile before packaging |
| `npm run package:desktop:linux` | Full build + AppImage/deb/rpm | Linux desktop installers (macOS, Windows and Snap scripts live on `@mockora/desktop`) |
| `npm test` | Unit + API + CLI + script + MCP tests | CI / verification (`test:integration` is a separate Docker Postgres + Redis suite) |
| `npm run test:integration` | Docker Postgres + Redis | Postgres-mode, multi-instance and failover tests; containers removed afterwards |
| `npm run release -- X.Y.Z` | Release | See [Releases](docs/RELEASE.md) |
| `npm run typecheck` / `lint` | Workspaces | Static checks |

**Desktop vs web (no Electron):** use `dev` for browser-only; use `dev:desktop` when you want the Electron window. Packaging for installers is separate (`npm run package:desktop:linux`, or the per-platform scripts on `@mockora/desktop` / release tags) — see Desktop below.

<h2 align="center">Docs</h2>

Guides live under [`docs/`](docs/README.md). The ones most people start with:

| Guide | What it's for |
| --- | --- |
| [Record / replay](docs/record-replay.md) | Record upstream traffic into a cassette and replay it offline |
| [Forward + mutate](docs/forward-mutate.md) | Forward to a real target, then mutate or fault the response |
| [Auth & SSO](docs/auth-and-sso.md) | API keys, OIDC SSO, roles |
| [Response body format](docs/response-body-format.md) | Body format picker, Beautify, Preview, `bodyFormat` |
| [Organizations and workspaces](docs/organizations-and-workspaces.md) | Org switcher, All workspaces page, paged list API |
| [Sharing and invitations](docs/sharing-and-invites.md) | Share an environment and invite collaborators (server mode) |
| [Configuration](docs/configuration.md) | Every API setting, including rate limits |
| [Route paths](docs/route-paths.md) | Path syntax, custom verbs, invalid paths |
| [Testing](docs/TESTING.md) | `npm test` and the HTTP / CLI suites |
| [Best practices](docs/best-practices.md) | Express + Next.js production checklist |
| [Releases](docs/RELEASE.md) | Desktop, web and library release tags, signing, Snap |
| [MCP server](packages/mcp/README.md) | MCP tools, scopes and IDE plugin setup |

[All docs](docs/README.md) lists every guide.

Mockora can sit between your client and a real target: the request is forwarded upstream, then a sandboxed handler mutates (or faults) what the client sees.

```mermaid
sequenceDiagram
  participant Client
  participant Mockora
  participant Target
  Client->>Mockora: Request
  Mockora->>Target: Forward
  Target-->>Mockora: Upstream response
  Note over Mockora: Mutate / faults
  Mockora-->>Client: Client-visible response
```

[Forward + mutate guide](docs/forward-mutate.md)

<h2 align="center">Features</h2>

<h3 align="center">Core mocking</h3>
- Environments, folders, routes, start/stop
- Multiple responses per route + **visual rule builder**
- Headers, CORS, latency (env + response)
- Handlebars templating (`now`, `uuid`, `faker`, `queryParam`, `bodyParam`, `data`, `oneOf`, `int`, …)
- Regex / Express-style paths
- File responses
- Stateful **CRUD** databuckets
- Callbacks / webhooks
- WebSocket routes (+ optional streaming interval)
- **GraphQL** (`/graphql` SDL + operation mocks), **SOAP** (envelope / `SOAPAction`), **gRPC** unary (sibling HTTP/2 port)
- TLS/HTTPS settings (cert/key paths)
- Env **proxy** for unmatched routes

<h3 align="center">Studio UX</h3>
- Monaco editor for bodies/scripts
- Response **body format** (JSON, XML, HTML, YAML, JavaScript, Raw) with Beautify, inline validation and a sandboxed Preview ([guide](docs/response-body-format.md))
- Split logs: list + detail, filters, upstream diff
- **Auto-mock** from log entry
- **Try it** request panel on each route
- Folder tree for routes
- Searchable **org switcher** and an **All workspaces** page (search, org filter, sort, paging) — [guide](docs/organizations-and-workspaces.md)
- **Invitations and environment sharing** in server mode — [guide](docs/sharing-and-invites.md)

<h3 align="center">Advanced</h3>
- Sandboxed `handler(event, context)` scripts (vm + hard timeout)
- Per-route **forward to origin + mutate** (timeouts, status overrides, and similar) — [docs](docs/forward-mutate.md)

<h3 align="center">Interop</h3>
- OpenAPI import (YAML/JSON)
- OpenAPI + environment JSON export
- CLI: `mockora start env.json [--port 4010]`
- Dockerfile for API/runtime
- [Cursor plugin](https://github.com/tiptapcode/Mockora-cursor-plugin), [Claude Code plugin](https://github.com/tiptapcode/Mockora-claude-plugin), and [MCP server](packages/mcp/README.md)

<h2 align="center">Auth, gateway, realtime</h2>

See [`docs/auth-and-sso.md`](docs/auth-and-sso.md) for the full setup. Short version:

- **API keys** — set `MOCKORA_ADMIN_API_KEY` (optional `MOCKORA_AUTH_REQUIRED=true`). Studio has an API key field in the top bar (stored in localStorage). Roles: admin / editor / viewer. Create, list and revoke keys under **Settings → API keys & tokens** (optional org/workspace scope).
- **OIDC SSO** — Studio **SSO** button → session JWT.
- **Mock gateway** — `http://<api-host>/m/<environmentId>/...` proxies to the running mock (Redis registry for cross-pod). `/m` is the public data plane: an unknown id and a stopped mock both answer `404 mock_not_found`. See [`docs/best-practices.md`](docs/best-practices.md#mock-gateway) for how to require the environment token.
- **SSE** — `/api/events` pushes environment/runtime changes to the studio.
- **Route search** — studio sidebar search + `GET /api/routes/search?q=` (Postgres `route_index` or in-memory scan).

Every API setting, including rate limits, is listed in [`docs/configuration.md`](docs/configuration.md).

<h2 align="center">Runtime modes</h2>

| Mode | How | Storage |
| --- | --- | --- |
| **Desktop** (`MOCKORA_MODE=desktop`) | Electron local app | JSON under userData — **no Postgres / Redis** |
| **Server / web** | Compose, Helm, or `npm run dev` with `DATABASE_URL` | PostgreSQL control plane + memory cache (+ optional Redis) |

<h2 align="center">Architecture (multi-tenant server)</h2>

| Layer | Responsibility | Storage |
| --- | --- | --- |
| **Control plane** | Studio + Admin API: create/edit orgs, workspaces, mock environments | PostgreSQL |
| **Data plane** | Serve mock HTTP; keep active routes in memory for fast lookups | In-memory cache (+ optional Redis pub/sub) |

<h2 align="center">Desktop packaging & releases</h2>

Dev day-to-day: `npm run dev:desktop` (see **Run options**). For Linux installers:

```bash
npm run package:desktop:linux
# → apps/desktop/release/mockora-0.1.0.*.AppImage / .deb / .rpm
```

Per-platform scripts also live on `@mockora/desktop` (`package:mac`, `package:win`, `package:snap`, …). There is no `package:desktop:mac` (or similar) script at the repo root.

Release pipelines (GitHub Actions):

- `.github/workflows/ci.yml` — build / typecheck / desktop dir smoke
- `.github/workflows/release-desktop.yml` — on `v*` tags → win/mac/linux artifacts + GitHub Release
- `.github/workflows/release-web.yml` — on `web-v*` tags → server image artifacts
- `.github/workflows/release-libs.yml` — on `libs-v*` tags → `@mockora/cli` tarball + SBOM
- `.github/workflows/release-mcp.yml` — on `mcp-v*` tags → MCP server release

Details, signing and Snap notes: [`docs/RELEASE.md`](docs/RELEASE.md).

<h2 align="center">Monorepo</h2>

```
apps/web            Next.js studio
apps/api            Control plane + data-plane cache
apps/desktop        Electron shell (local file mode)
packages/shared     Types + templates
packages/runtime    Express mock engine
packages/cli        Headless runner
packages/mcp        MCP server for Cursor, Claude Code and other agents
```

<h2 align="center">CLI</h2>

```bash
npm run build:packages
node packages/cli/dist/cli.js start path/to/environment.json --port 4010
```

<h2 align="center">Production: Docker Compose</h2>

```bash
cp .env.example .env   # set POSTGRES_PASSWORD and MOCKORA_COMPOSE_DATABASE_URL (required)
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

`MOCKORA_COMPOSE_DATABASE_URL` is the URL the API container uses; it falls back to `DATABASE_URL` if unset. See `.env.example`.

- Studio: http://localhost:3000
- API: http://localhost:4000
- Mock ports: 4010–4050

See `deploy/README.md` for details.

<h2 align="center">Production: Helm</h2>

```bash
docker build -f Dockerfile.api -t mockora-api:0.1.0 .
docker build -f Dockerfile.web -t mockora-web:0.1.0 .

helm upgrade --install mockora ./deploy/helm/mockora \
  --namespace mockora --create-namespace \
  --set image.apiRepository=mockora-api \
  --set image.webRepository=mockora-web \
  --set image.tag=0.1.0 \
  --set publicHost=mockora.example.com
```

Chart path: `deploy/helm/mockora` (values + `values-production.yaml`).

<h2 align="center">License</h2>

[MIT](LICENSE)
