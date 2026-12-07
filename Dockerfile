# Default image builds the API (control plane + mock runtime).
# For the studio UI use Dockerfile.web.
# Prefer docker compose: `docker compose up --build`

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/runtime/package.json packages/runtime/
COPY packages/cli/package.json packages/cli/
# the images never run Electron (a desktop devDependency): skip its binary download
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci

FROM deps AS build
WORKDIR /app
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps/api ./apps/api
RUN npm run build:packages \
  && npm run build -w @mockora/api \
  && npm prune --omit=dev

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000
ENV MOCKORA_DATA_DIR=/data
RUN useradd --system --uid 1001 mockora \
  && mkdir -p /data \
  && chown -R mockora:mockora /data
COPY --from=build --chown=mockora:mockora /app/package.json /app/package-lock.json ./
COPY --from=build --chown=mockora:mockora /app/node_modules ./node_modules
COPY --from=build --chown=mockora:mockora /app/packages ./packages
COPY --from=build --chown=mockora:mockora /app/apps/api ./apps/api
USER mockora
EXPOSE 4000 4010-4050
VOLUME ["/data"]
CMD ["node", "apps/api/dist/index.js"]
