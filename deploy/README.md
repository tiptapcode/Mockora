# Mockora production deployment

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

## Notes

- Keep **API replicas = 1** while mock servers bind local ports inside the API pod. Redis sync is ready for multi-pod *control* cache coherence; mock listeners still need sticky routing or an external gateway before scaling API replicas.
- `MOCKORA_PUBLIC_HOST` / Helm `publicHost` must be reachable by clients for started mocks.
- Control-plane state lives in PostgreSQL; `/data` remains a local-dev / file-mode fallback.
- Set `postgresql.enabled=false` + `externalDatabaseUrl`, and/or `redis.enabled=false` + `externalRedisUrl`, to use managed services.
