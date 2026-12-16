<h1 align="center">Mockora production deployment</h1>

## Docker Compose

```bash
cp .env.example .env
# set POSTGRES_PASSWORD and DATABASE_URL in .env (required; not committed)
# e.g. DATABASE_URL=postgres://mockora:<secret>@postgres:5432/mockora

docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

- Studio: http://localhost:3000  
- API: http://localhost:4000  
- Mock env ports: 4010–4050 (set `MOCKORA_PUBLIC_HOST` to your host/IP)

Stop:

```bash
docker compose down
```

## Helm

### 1. Build & push images

```bash
export REGISTRY=ghcr.io/tiptapcode
export TAG=0.1.0

docker build -f Dockerfile.api -t $REGISTRY/mockora-api:$TAG .
docker build -f Dockerfile.web -t $REGISTRY/mockora-web:$TAG .
docker push $REGISTRY/mockora-api:$TAG
docker push $REGISTRY/mockora-web:$TAG
```

### 2. Install chart

```bash
# Supply Postgres password at install time (not stored in values files),
# or create a Secret and set postgresql.auth.existingSecret.
export PG_PASSWORD="$(openssl rand -hex 16)"

helm upgrade --install mockora ./deploy/helm/mockora \
  --namespace mockora --create-namespace \
  --set image.registry=$REGISTRY \
  --set image.tag=$TAG \
  --set publicHost=mockora.example.com \
  --set postgresql.auth.password="$PG_PASSWORD" \
  -f ./deploy/helm/mockora/values-production.yaml
```

### 3. Access

- UI via Ingress host (`ingress.hosts`)
- Mock ports via `mockLoadBalancer` Service (or port-forward / NodePort)

```bash
kubectl -n mockora port-forward svc/mockora-web 3000:3000
```

## Architecture

| Layer | Responsibility | Storage |
| --- | --- | --- |
| Control plane | Web UI + Admin API: orgs, workspaces/departments, mock environments | PostgreSQL |
| Data plane | High-speed mock HTTP; active routes cached in memory | In-memory cache (+ Redis pub/sub across pods) |

Compose and Helm ship Postgres + Redis by default. Without `DATABASE_URL`, the API falls back to JSON files under `/data`.

The chart runs **one Postgres primary**. It does not stream to a standby. Production should set `postgresql.enabled=false` and `externalDatabaseUrl` to a managed primary that has a replica and point-in-time recovery. The bundled chart takes a nightly logical dump instead (`postgresql.backup`, 03:15 UTC by default) onto its own volume.

Restore a dump:

```bash
# Helm: copy the newest file out of the backup volume, then
pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" mockora-YYYYMMDDTHHMMSSZ.dump
```

Compose (from a shell that can reach Postgres):

```bash
DATABASE_URL=postgres://mockora:<secret>@127.0.0.1:5432/mockora ./scripts/postgres-backup.sh ./backups
DATABASE_URL=postgres://mockora:<secret>@127.0.0.1:5432/mockora ./scripts/postgres-restore.sh ./backups/mockora-YYYYMMDDTHHMMSSZ.dump
```

Migrations `001`–`015` are forward-only. `016` and `017` have reverse scripts under `apps/api/src/db/migrations/down/`. The API does not run those. Restore a dump rather than replaying them on a database that already has data.

## Notes

- With **`MOCKORA_REDIS_AUTHORITY=1`** (Helm `api.redisAuthority`, default on), any healthy API pod can serve `/m/<envId>/...` for the same environment. Sequence, scenario, and cassette session transitions go through Redis Lua (fail-closed on Redis outage → `503` + `Retry-After`). Prefer the gateway path; do not rely on sticky routing for correctness.
- **HA Redis is required** for multipod authority in production. The chart’s bundled Redis is a single replica — set `redis.enabled=false` + `externalRedisUrl` to a managed Sentinel/Cluster endpoint.
- **Scaling limits:** many environments scale horizontally with API replicas. One ultra-hot environment still serialises on its Redis key; mitigate with admission shedding (`503`), metrics (`redis_authority_rtt_ms`, `redis_authority_shed_count`), vertical Redis, or splitting the env — not infinite horizontal scale of a single sequence.
- Set `api.redisAuthority: false` to roll back to exclusive per-env Redis leases (one owner pod + cross-pod proxy).
- `MOCKORA_PUBLIC_HOST` / Helm `publicHost` must be reachable by clients for started mocks.
- Control-plane state lives in PostgreSQL; `/data` remains a local-dev / file-mode fallback.
- Set `postgresql.enabled=false` + `externalDatabaseUrl`, and/or `redis.enabled=false` + `externalRedisUrl`, to use managed services.
