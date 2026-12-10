# Redis atomic authority (multipod mocks)

## What it does

With `MOCKORA_REDIS_AUTHORITY=1` and `REDIS_URL` set, Mockora moves sequence counters, scenario state, cassette session epoch / used occurrences / idempotency behind **synchronous Redis Lua scripts**. Any healthy API pod can answer `/m/<environmentId>/...` for the same environment while preserving **one global order**.

Desktop / `MOCKORA_MODE=desktop|local` always keeps the in-memory authority.

## Fail-closed Redis outages

Stateful transitions never fall back to divergent local memory in multipod mode. If Redis is down or the per-env concurrency admission sheds load, the mock returns:

- `503`
- `Retry-After`
- `{ "reason": "authority_unavailable" }`

## Hot-key / scaling expectations

Correctness for one environment serialises on its Redis hash key. That is intentional.

| Workload | Guidance |
| --- | --- |
| Many environments across pods | Scale API replicas; each env is its own Redis key |
| Extreme QPS on **one** sequence | Vertical Redis, split the environment, or accept Redis RTT as the ceiling |
| Redis partition | Clients retry on `503`; no split-brain sequences |

Per-env admission (default 64 in-flight Redis ops) sheds with `503` before Redis melts.

## Metrics (`GET /api/metrics`)

| Metric | Meaning |
| --- | --- |
| `mockora_redis_authority` | `1` when this process uses Redis authority |
| `mockora_redis_authority_rtt_ms` | Last observed Redis RTT for authority ops |
| `mockora_redis_authority_shed_count` | Concurrency admission sheds |
| `mockora_redis_authority_epoch_mismatch` | Epoch CAS mismatches |
| `mockora_redis_authority_error_count` | Fail-closed Redis errors |

## Helm

- Chart default: `api.redisAuthority: true` → ConfigMap `MOCKORA_REDIS_AUTHORITY=1`
- Production: use **HA Redis** (`externalRedisUrl`); the bundled StatefulSet is single-replica
- Rollback: `api.redisAuthority: false` restores exclusive env leases + cross-pod proxy

## Phase 4 hardening

| Behaviour | Expected outcome |
| --- | --- |
| Redis partition / command timeout | Every stateful op → `AuthorityUnavailableError` → HTTP `503` + `Retry-After` (`authority_unavailable`). No local-memory fallback. |
| Concurrency admission (default 64 in-flight / env) | Excess ops shed immediately → same `503` shape; `redis_authority_shed_count` increments. |
| Session reset while requests are in flight | Lua epoch CAS: stale epoch → `AuthorityEpochMismatchError` → HTTP `409` + `Retry-After: 1` (`epoch_mismatch`). Client retries on the new epoch. |
| Reset settles | Sequence / cassette state restart at INITIAL for the new epoch — no split-brain counters across epochs. |

Covered by `apps/api/src/state/redis-runtime-authority.test.ts` (ordering, partition, shed, epoch CAS, concurrent reset) and `test/http-redis-authority.test.mjs` (two-pod sequence).

## Journals + verify (global when authority is on)

With `MOCKORA_REDIS_AUTHORITY=1`, the request journal is also Redis-backed (`RedisSharedJournal`):

- Append awaits Redis before the response `end` flushes (so peer pods can verify immediately)
- `GET/DELETE …/requests` and `POST …/verify` read the shared store
- Redis down → `503` / `authority_unavailable` on verify/list (fail-closed)
- Caps (count / bytes / age) enforced in Redis Lua, same as the in-memory ring

## CRUD buckets (global when authority is on)

With `MOCKORA_REDIS_AUTHORITY=1`, CRUD bucket data is Redis-backed (`RedisSharedBucketStore`):

- POST/PUT/PATCH/DELETE on any pod are visible on every other pod
- Seed from `environment.data` replaces the shared store when definition data changes; a second pod start does **not** wipe live mutations
- Redis down → `503` / `authority_unavailable` on CRUD (fail-closed)
- Key: `mockora:auth:{envId}:buckets`

## SSE resume + stream cap (global when authority is on)

With `MOCKORA_REDIS_AUTHORITY=1`:

- SSE open refreshes the cassette epoch from Redis before `Last-Event-ID` resume, so a session reset on another pod correctly emits `mockora-reset` / `epoch_changed`
- `X-Mockora-Session` prefers a fresh Redis epoch (falls back to the local mirror if Redis blips)
- Concurrent stream limit (`maxConcurrentStreams`) is cluster-wide via `RedisSharedSseGate` (`mockora:auth:{envId}:sse:open`); Redis down → `503` / `authority_unavailable` on new streams
- Long-lived TCP streams still terminate on the pod that accepted them; clients resume with `Last-Event-ID` on any healthy pod

Covered by `apps/api/src/state/redis-shared-buckets.test.ts`, `redis-shared-sse-gate.test.ts`, and `test/http-redis-crud-sse.test.mjs`.
