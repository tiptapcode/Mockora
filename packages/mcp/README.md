<h1 align="center">@mockora/mcp</h1>

MCP server (stdio) for [Mockora](https://github.com/tiptapcode/Mockora): lets AI agents
build mock environments, record and replay traffic, read logs and verify calls through
the Mockora API. Used by the Mockora Cursor plugin.

<h2 align="center">Run</h2>

```bash
npx -y @mockora/mcp@^1
```

Cursor (`~/.cursor/mcp.json`) with Mockora desktop (no `env` block; loopback API and the desktop
token file):

```json
{
  "mcpServers": {
    "mockora": {
      "command": "npx",
      "args": ["-y", "@mockora/mcp@^1"]
    }
  }
}
```

With a Mockora server, add an `env` block that reads your shell environment:

```json
{
  "mcpServers": {
    "mockora": {
      "command": "npx",
      "args": ["-y", "@mockora/mcp@^1"],
      "env": { "MOCKORA_API_URL": "${env:MOCKORA_API_URL}", "MOCKORA_TOKEN": "${env:MOCKORA_TOKEN}" }
    }
  }
}
```

From a checkout (before a release is published):

```bash
npm ci && npm run build:packages
# then point Cursor at: "command": "node", "args": ["<repo>/packages/mcp/dist/index.js"]
```

<h2 align="center">Configuration</h2>

| Variable | Default | Notes |
|----------|---------|-------|
| `MOCKORA_API_URL` | `http://127.0.0.1:4000` | Mockora API (desktop default port). Any non-loopback URL must be `https` |
| `MOCKORA_TOKEN` | desktop token file | Personal MCP token (`mkt_…`, Studio → API tokens). **Required for a Mockora server** |
| `MOCKORA_TOKEN_FILE` | per-OS desktop path | Override the token file location |
| `MOCKORA_WORKSPACE` | token's workspace | Workspace for new environments |

Desktop: the app writes `mcp-token.json` (mode 0600, scopes `read`/`write`/`traffic`) in its data
directory; the server refuses the file if it is readable by others. If the app isn't running when
Cursor starts, start it: the next tool call picks the file up. The token file is only ever sent to a
loopback API.

Server: export `MOCKORA_API_URL` (https) and `MOCKORA_TOKEN` where Cursor runs. An empty
`MOCKORA_TOKEN`, a value still reading `${env:MOCKORA_TOKEN}`, or a legacy `mkr_` API key is
reported as a configuration error on every tool call, before anything is sent to the API.

<h2 align="center">Tools and scopes</h2>

| Scope | Tools |
|-------|-------|
| `read` | `get_status`, `list_environments`, `get_environment`, `list_routes`, `get_route`, `get_logs`, `get_cassette_summary`, `list_cassette_interactions`, `export_environment` |
| `write` | `create_environment`, `update_environment`, `import_environment`, `create_route`, `update_route`, `add_response`, `update_response`, `create_folder`, `rename_folder`, `reorder_folders`, `start_mock`, `stop_mock`, `restart_mock`, `reset_replay_session` |
| `traffic` | `set_traffic_mode`, `set_cassette_target`, `verify_calls`, `list_unmatched_requests`, `get_scenario_state` |
| `destructive` | `delete_environment`, `delete_route`, `delete_folder`, `clear_cassette`, `replace_cassette`, `reset_scenarios`, `reset_request_journal` (each needs `confirm: true`) |

`rotate_env_token` keeps its name but never rotates: it makes no API call, needs no scope
and always returns the error `rotate_in_studio`. Rotate environment tokens in Studio: open
the environment's Settings tab and click Rotate env token in the Cassette row. Studio shows
the new token once, in a notice. (Rotating through MCP used to
kill the old token while nobody could read the new one, breaking CI until a Studio rotation.)

Resources: `mockora://environments/{id}`, `mockora://environments/{id}/openapi`.
Prompts: `mock-this-api`, `record-then-replay`, `debug-unmatched-request`.

<h2 align="center">Safety</h2>

- Writes send `If-Match` with `expectedVersion`; stale versions fail with `version_conflict`.
- Arguments are checked strictly: wrong types or unknown keys return `validation_failed` (§7 shape).
- Journal tools (`verify_calls`, `list_unmatched_requests`) keep counts outside and entries inside
  `untrustedContent`, with each field capped at 2 KB (`truncated: true`). `list_unmatched_requests`
  pages with `cursor` / `nextCursor`: `limit` defaults to 50, and anything above 200 is clamped to 200.
- `verify_calls` header matchers take a value, or `true` / `false` for "was / was not sent". Matching a
  secret header's value (Authorization, Cookie, ...) needs the `write` scope; `[REDACTED]` as a value is
  rejected. `verify_calls` and `list_unmatched_requests` count against the token rate limit.
- Sensitive headers, query values and credentials are shown as `[redacted]`; bodies are 2 KB previews.
- Logs, cassette entries and imported documents are returned inside `untrustedContent`.
- Errors use one shape: `{ "error": { "code", "message", "details" } }`.
- The API audits every token write and rate-limits token writes, `verify_calls` and `list_unmatched_requests` (`rate_limited`, `Retry-After`).

<h2 align="center">License</h2>

[MIT](./LICENSE)
