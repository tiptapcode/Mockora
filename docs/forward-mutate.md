# Forward + mutate

Mockora can sit **between your client and a real target service**: the mock receives the client request, **forwards** it upstream, then runs a small handler that **mutates** (or replaces) the response before sending it back.

Use this when you need real upstream behavior most of the time, but want controlled faults, altered payloads, or sticky edge cases for tests—without changing the target service.

---

## Two ways traffic can leave the mock

| Mode | Where it lives | What happens |
| --- | --- | --- |
| **Forward + mutate** | Per **response** on a matched route (`mode: "forward-mutate"`) | Match a route → call origin → run mutate script → return to client |
| **Environment proxy** | Environment **Proxy** settings | Only for requests that **did not** match any route → transparent passthrough (no mutate script) |

They solve different problems:

- **Forward + mutate** = intentional interception of specific APIs (charges, login, webhooks).
- **Env proxy** = “everything else goes to staging” catch-all.

---

## Architecture

### Pure mock (static / script / CRUD)

```mermaid
sequenceDiagram
  participant Client
  participant Mockora as Mockora env
  Client->>Mockora: POST /v1/charges
  Note over Mockora: Pick response (rules)<br/>Render body / run script
  Mockora-->>Client: 200 mocked JSON
```

The client never talks to the real service. Good for offline demos and fully deterministic tests.

### Forward + mutate (this guide)

```mermaid
sequenceDiagram
  participant Client
  participant Mockora as Mockora (man-in-the-middle)
  participant Target as Target service
  Client->>Mockora: POST /v1/charges
  Note over Mockora: 1. Match route + response<br/>2. Build originBaseUrl + path
  Mockora->>Target: Forward request
  Target-->>Mockora: Upstream status / headers / body
  Note over Mockora: 3. handler(event, context)<br/>context.upstreamResponse = …<br/>4. Optional faults (delay / timeout)
  Mockora-->>Client: Mutated (or proxied) response
```

The **target still sees a real request**. Mockora decides what the **client** sees after that.

### Environment proxy (unmatched only)

```mermaid
sequenceDiagram
  participant Client
  participant Mockora
  participant Upstream as Upstream (proxy.upstreamBaseUrl)
  Client->>Mockora: GET /unknown
  Note over Mockora: No route matched<br/>proxy.enabled?
  Mockora->>Upstream: Passthrough request
  Upstream-->>Mockora: Upstream response
  Mockora-->>Client: Passthrough response
```

No mutate script. Headers and body come back as upstream returned them (aside from hop-by-hop stripping on the outbound fetch).

---

## Request flow (forward + mutate)

```mermaid
flowchart TD
  A[Client hits mock<br/>env port or /m/envId] --> B[Match method + path]
  B --> C{Response mode?}
  C -->|static / script / CRUD| D[Serve local mock]
  C -->|forward-mutate| E[Build upstream URL<br/>originBaseUrl + path]
  E --> F[fetch target<br/>optional forwardHeaders]
  F --> G{Faults?}
  G -->|delay / timeout / drop| H[Apply fault]
  G -->|none| I[Run mutate script<br/>context.upstreamResponse]
  H --> I
  I --> J[Return status / headers / body<br/>to client]
  D --> K[Studio log]
  J --> K
```

1. Client hits the mock (direct env port, or gateway `/m/<environmentId>/…`).
2. Mockora matches method + path (plus endpoint prefix) and selects a **response** via rules / default.
3. If that response’s `mode` is `forward-mutate`:
   - Build upstream URL: `originBaseUrl` + (`originPath` **or** the incoming `originalUrl`).
   - Optionally copy request headers (`forwardHeaders`, default `true`; skips `host`, `content-length`, `connection`).
   - `fetch` the target with the same method and body.
4. Apply response **faults** if configured (`delayMs`, `timeoutMs` / drop, `dropConnection`).
5. Run the mutate **script** with `context.upstreamResponse` (may be missing if upstream failed).
6. Return the script’s `{ statusCode, headers, body }` to the client (falling back to upstream values when the script omits them).

Studio logs show `mode: "forward-mutate"` and an **upstream** snapshot so you can compare real vs mutated.

---

## Configure in the Studio

1. Open an environment → **Start** it (or use the gateway URL).
2. Add a route (or use **+ Forward** in the sidebar) for the path you want to intercept, e.g. `POST /v1/charges`.
3. On the response panel, set **Mode** → **Forward + mutate**.
4. Fill in:
   - **Origin base URL** — target service root, e.g. `https://api.stripe.com` or `http://127.0.0.1:9000`.
   - **Origin path** (optional) — override the path sent upstream; leave empty to reuse the client path/query.
   - **Delay / timeout** — optional fault injection before the client gets a reply.
   - **Script** — mutate handler (see below).
5. Save, then call the **mock** URL from your test client—not the target directly.

Example client URL after start on port `4010`:

```bash
curl -sS -X POST 'http://127.0.0.1:4010/v1/charges' \
  -H 'content-type: application/json' \
  -d '{"amount":1000,"cardLast4":"4242"}'
```

Or via gateway:

```bash
curl -sS -X POST 'http://127.0.0.1:4000/m/<environmentId>/v1/charges' \
  -H 'content-type: application/json' \
  -d '{"amount":1000,"cardLast4":"4242"}'
```

---

## Mutate script contract

Handlers are sandboxed workers (same shape as lambda-style scripts):

```js
export default async function handler(event, context) {
  const upstream = context.upstreamResponse;

  if (!upstream) {
    return { statusCode: 502, body: { error: 'No upstream response' } };
  }

  // Pass-through (default template behavior)
  return {
    statusCode: upstream.statusCode,
    headers: upstream.headers,
    body: upstream.body
  };
}
```

| Input | Meaning |
| --- | --- |
| `event.method / path / headers / query / body / params` | What the **client** sent to Mockora |
| `context.upstreamResponse` | `{ statusCode, headers, body }` from the target (omit/undefined if fetch failed) |
| `context.environmentId` / `context.routeId` | Ids for logging / correlation |
| `context.faults.delay(ms)` / `context.faults.timeout({ afterMs })` | Script-side fault helpers |

Return `{ statusCode?, headers?, body? }`. Omitted fields fall back to upstream (or `502` if there was no upstream).

### Useful mutations

Force an edge-case payment status while keeping the rest of the upstream payload:

```js
export default async function handler(event, context) {
  const upstream = context.upstreamResponse;
  if (!upstream) {
    return { statusCode: 502, body: { error: 'No upstream response' } };
  }

  if (event.body?.cardLast4 === '4242') {
    return {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: { ...upstream.body, status: 'unknown' }
    };
  }

  return {
    statusCode: upstream.statusCode,
    headers: upstream.headers,
    body: upstream.body
  };
}
```

Simulate a hung client call after upstream already succeeded (UI **Timeout ms** fault, or in-script):

```js
export default async function handler(event, context) {
  if (event.body?.cardLast4 === '0000') {
    await context.faults.timeout({ afterMs: 30_000 });
  }
  const upstream = context.upstreamResponse;
  return {
    statusCode: upstream?.statusCode ?? 502,
    headers: upstream?.headers,
    body: upstream?.body
  };
}
```

---

## Environment JSON shape

Minimal route fragment you can paste into an exported environment or feed to `mockora start`:

```json
{
  "id": "charges-forward",
  "type": "http",
  "method": "POST",
  "path": "/v1/charges",
  "enabled": true,
  "responses": [
    {
      "id": "fm-default",
      "label": "Forward + mutate",
      "enabled": true,
      "isDefault": true,
      "statusCode": 200,
      "headers": [{ "key": "content-type", "value": "application/json" }],
      "body": "",
      "latencyMs": 0,
      "rules": [],
      "rulesOperator": "AND",
      "mode": "forward-mutate",
      "forwardMutate": {
        "originBaseUrl": "https://payments.example.com",
        "forwardHeaders": true,
        "faults": {
          "delayMs": 0,
          "timeoutMs": 0,
          "dropConnection": false
        },
        "script": {
          "source": "export default async function handler(event, context) {\n  const upstream = context.upstreamResponse;\n  if (!upstream) return { statusCode: 502, body: { error: 'No upstream' } };\n  if (event.body?.cardLast4 === '4242') {\n    return { statusCode: 200, body: { ...upstream.body, status: 'unknown' } };\n  }\n  return { statusCode: upstream.statusCode, headers: upstream.headers, body: upstream.body };\n}\n"
        }
      }
    }
  ]
}
```

`ForwardMutateConfig` fields:

| Field | Role |
| --- | --- |
| `originBaseUrl` | Target origin (required) |
| `originPath` | Optional path override sent upstream |
| `forwardHeaders` | Copy client headers to upstream (default `true`) |
| `script.source` | Mutate handler source |
| `faults.delayMs` | Sleep before responding |
| `faults.timeoutMs` | Sleep then drop the client connection |
| `faults.dropConnection` | Drop immediately after (or without) upstream |

---

## Configuring a mock test (checklist)

1. **Point the app under test at Mockora**, not the real host (base URL = env port or `/m/<id>`).
2. **Keep the real service reachable** from the machine running Mockora (`originBaseUrl`).
3. **Intercept only the routes you care about** with `forward-mutate`; leave others as static mocks or enable **env proxy** for unmatched paths to staging.
4. **Drive scenarios with request data** (body/query/headers) that your mutate script branches on—same pattern as the `cardLast4` examples.
5. **Assert on the client-visible response** (mutated status/body) and, if needed, inspect Studio logs for the raw `upstream` payload.
6. **Reset** by disabling the mutate response, switching rules, or stopping the environment.

### Env proxy for “the rest”

In environment settings:

- **Proxy enabled**: yes  
- **Upstream base URL**: e.g. `https://staging.api.example.com`  
- **Remove prefix**: strip `endpointPrefix` before forwarding, if your mock uses a path prefix  

Unmatched calls then passthrough; matched `forward-mutate` routes still take precedence.

---

## When to choose which

| Goal | Prefer |
| --- | --- |
| Fully fake responses, no network | Static / template / script |
| Real upstream + change one field / status | **Forward + mutate** |
| Latency / timeout / drop without changing code under test | **Forward + mutate** faults |
| Catch-all to staging for unknown paths | **Environment proxy** |
| Stateful collections | CRUD databuckets |

---

## Related

- Default mutate template: `DEFAULT_FORWARD_MUTATE_TEMPLATE` in `@mockora/shared`
- Runtime: `MockServer.runForwardMutate` in `@mockora/runtime`
- Testing overview: [`TESTING.md`](./TESTING.md)
