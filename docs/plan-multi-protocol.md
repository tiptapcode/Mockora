# Plan: REST, GraphQL, SOAP, and gRPC mock servers

Status check against Mockora today, then a phased plan for anything missing.

## Verdict

| Protocol | Status | Notes |
| :---: | :---: | --- |
| **REST** | **Present** | First-class: Express `MockServer`, rules, templates, CRUD, scripts, forward+mutate, OpenAPI, WebSocket, env proxy |
| **GraphQL** | **MVP shipped** | `protocols.graphql` — SDL + operation mocks on `/graphql` (GET/POST); Studio toggle + SDL editor |
| **SOAP** | **MVP shipped** | `protocols.soap` — envelope / `SOAPAction` routing, XML responses, optional WSDL at `?wsdl` |
| **gRPC** | **Unary MVP shipped** | Sibling `@grpc/grpc-js` server (`port` or `env.port + 1000`); proto + unary method mocks |

**Implementation status:** Phases 0–4 core are in `@mockora/shared` + `@mockora/runtime` + Studio. GraphQL/SOAP/gRPC mocks (incl. unary + streaming gRPC, reflection, optional TLS), first-class Studio tabs/sidebar (not REST-route-gated), SDL/WSDL/proto file import, protocol Try-it, log filters, CLI listen lines, Helm `grpcPortStart`/`grpcPortEnd`. Remaining polish: richer WSDL→ops wizard, gRPC-Web, upstream forward.

```mermaid
flowchart LR
  Studio[Studio / control plane] --> Env[Environment]
  Env --> REST[REST MockServer<br/>Express]
  Env --> GQL[GraphQL adapter<br/>/graphql]
  Env --> SOAP[SOAP adapter<br/>XML path]
  Env --> GRPC[gRPC unary<br/>sibling HTTP/2]
```

---

## What exists (REST)

Today an environment is an HTTP mock:

- Route types: `http` | `ws` | `crud`
- Response modes: `static` | `script` | `forward-mutate` | `file` | `crud`
- OpenAPI import/export, CLI `mockora start`, gateway `/m/:envId`, desktop + server modes

That covers **Build REST servers** end-to-end. No rewrite required for REST itself.

---

## Gaps

### GraphQL

| Need | Gap |
| --- | --- |
| Schema | No SDL on the environment |
| Endpoint | No GraphQL-aware `POST/GET` handler |
| Operations | No query/mutation/subscription matching |
| Resolvers | Scripts are HTTP-shaped, not field-level |
| Tooling | No introspection toggle, no schema import UI |

### SOAP

| Need | Gap |
| --- | --- |
| Contract | No WSDL import |
| Routing | No SOAP 1.1/1.2 envelope parse or `SOAPAction` / body QName match |
| Responses | No SOAP Fault helper / XML templating helpers |
| Studio | No operation tree from WSDL |

### gRPC

| Need | Gap |
| --- | --- |
| Transport | Express is HTTP/1 — unsuitable as a native gRPC server |
| Contract | No `.proto` store / codegen path |
| RPCs | No unary or streaming handlers |
| Ops | No server reflection, no dedicated port in env model |

---

## Target architecture

Keep the **control plane** (orgs, workspaces, environments, SSE, API keys). Extend the **data plane** with protocol adapters per environment:

| Adapter | Process | Listen |
| --- | --- | --- |
| REST (+ WS, CRUD, proxy) | Existing Express `MockServer` | Env port (today) |
| GraphQL | Same Express app (`/graphql`) | Same port |
| SOAP | Same Express app (XML routes) | Same port |
| gRPC | Sibling `@grpc/grpc-js` (or equivalent) server | Env port + offset **or** `grpcPort` on environment |

Shared pieces to reuse:

- Response selection rules (where applicable)
- Script sandbox (`executeHandler`) with protocol-specific `event` shapes
- Request logs + Studio log panel (`mode: graphql | soap | grpc`)
- Forward+mutate patterns for REST-ish GraphQL HTTP and SOAP HTTP; gRPC forward is a later phase

### Model sketch

```ts
// Conceptual — not implemented yet
type ProtocolKind = 'rest' | 'graphql' | 'soap' | 'grpc';

interface EnvironmentDefinition {
  // …existing fields
  protocols?: {
    rest?: { enabled: boolean };
    graphql?: { enabled: boolean; path?: string; sdl?: string; introspection?: boolean };
    soap?: { enabled: boolean; wsdl?: string };
    grpc?: { enabled: boolean; port?: number; protoFiles?: ProtoFile[] };
  };
}
```

Routes gain a protocol discriminant (or live under protocol-specific collections) so the Studio can show the right editor.

---

## Phased delivery

### Phase 0 — Foundation (all protocols)

**Scope**

- Add protocol flags / types in `@mockora/shared`
- Studio: protocol picker when creating routes / env settings
- Docs: this plan + per-protocol stubs
- Tests: fixtures for empty GraphQL/SOAP/gRPC configs (no-op until runtimes land)

**Exit** — Types and UI shells merge without changing REST behavior.

### Phase 1 — GraphQL mock server

**Why first** — Closest to current HTTP stack; high demand next to REST.

**Scope**

1. Store SDL on the environment (import `.graphql` / paste).
2. Mount GraphQL HTTP on configurable path (default `/graphql`).
3. Match `operationName` + operation type; return static JSON or scripted resolver map.
4. Optional introspection (on/off).
5. Logs: operation name, query hash, errors.
6. Studio: schema editor + operation responses (start with whole-operation mocks; field resolvers v1.1).

**Libraries (candidate)** — `graphql` (reference), lightweight HTTP executor; avoid heavy gateways.

**Exit** — Demo schema mocks queries/mutations; CI tests cover parse + response selection.

### Phase 2 — SOAP mock server

**Scope**

1. WSDL import → list of operations / messages.
2. Parse SOAP envelope (1.1 + 1.2); route by `SOAPAction` or body element QName.
3. Response modes: static XML template, script returning XML/JSON-serializable tree → XML, SOAP Fault builder.
4. Studio: operation list from WSDL; XML Monaco editor.

**Libraries (candidate)** — `fast-xml-parser` (or `xml2js`); WSDL parse via dedicated helper (evaluate `soap` / custom).

**Exit** — Imported WSDL serves at least one operation with a Fault path tested.

### Phase 3 — gRPC unary

**Scope**

1. Add `grpcPort` (or port offset policy) to environment + desktop/server docs.
2. Load `.proto` files; start `@grpc/grpc-js` server when env starts/stops with REST.
3. Unary RPC → static protobuf JSON mapping or script returning plain object (serialized with protobufjs).
4. Register in control plane / optional HTTP gateway later (`grpc-gateway` style is out of scope initially).
5. Studio: service/method tree, message editor (JSON view of protobuf).

**Exit** — `grpcurl` against a running env unary method returns mocked data; start/stop cleans up.

### Phase 4 — gRPC streaming + hardening

**Scope**

- [x] Server, client, and bidirectional streaming mocks
- [x] Server reflection
- [x] TLS for gRPC (cert/key/optional client CA paths)
- [ ] Forward upstream gRPC (advanced)
- [ ] Packaging: Electron + CI smoke for gRPC stack / load tests

---

## Studio / DX checklist (cross-cutting)

- [ ] Protocol badge on routes in the sidebar
- [x] Try-it panel variants (Settings → Try protocols: GraphQL / SOAP / grpcurl)
- [x] Import helpers: OpenAPI (exists), SDL, WSDL, `.proto` file pickers
- [x] Log filters per protocol
- [x] CLI: `mockora start` honors GraphQL/SOAP on same port; gRPC on `grpcPort` (prints listen address)
- [x] Helm/Compose: expose gRPC ports (`grpcPortStart` / `grpcPortEnd`)
- [x] Studio operation mock editors (GraphQL / SOAP / gRPC) + WSDL textarea + live grpc port pill

---

## Testing plan

| Layer | Coverage |
| --- | --- |
| Unit | SDL/WSDL/proto parse; operation matching; envelope builders |
| Runtime integration | Spin servers; hit with `fetch` / `grpcurl` / SOAP client |
| API | Env upsert with protocol payloads; start/stop lifecycle |
| Web | Path/helpers only until richer UI tests exist |
| CI | Extend dedicated **Unit + integration tests** job; optional gRPC job with `grpcurl` |

---

## Non-goals (initial releases)

- Full GraphQL federation / Apollo-compatible subgraph semantics
- WS-SOAP / SOAP attachments
- gRPC-Web browser client (can add after unary)
- Replacing REST OpenAPI with a universal IDL

---

## Recommendation

1. **Ship REST as-is** (done).
2. **Build GraphQL next** (Phase 0 → 1) — fastest path to a second protocol on Express.
3. **SOAP next** (Phase 2) — still HTTP, XML-centric Studio work.
4. **gRPC last** (Phases 3–4) — separate transport; largest operational cost.

Estimated invasiveness: GraphQL and SOAP are **moderate** (shared package + runtime + studio editors). gRPC is **high** (new listen lifecycle, proto tooling, desktop/CI packaging).
