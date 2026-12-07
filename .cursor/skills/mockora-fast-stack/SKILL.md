---
name: mockora-fast-stack
description: Keep Mockora Express API and Next.js studio fast and production-safe. Use when editing apps/api, apps/web, middleware, polling, caching, Docker/Helm, or performance work.
paths:
  - "apps/api/**"
  - "apps/web/**"
  - "docker-compose*.yml"
  - "deploy/**"
  - "docs/best-practices.md"
---

# Mockora fast stack

Follow `docs/best-practices.md`. Prefer official Express + Next.js production guides over ad-hoc patterns.

## Express (`apps/api`)

1. Route handlers must be async-safe; never use sync `fs`/`crypto` on the hot path.
2. Put shared middleware in `apps/api/src/middleware.ts` (helmet, compression, timeouts, errors).
3. Hot reads (env list, statuses) go through the **in-memory cache**, not Postgres.
4. UI polling must use `/api/runtime/statuses` (or similarly small payloads), not full environment trees.
5. Desktop (`MOCKORA_MODE=desktop`) never opens Postgres/Redis.
6. Keep body limits explicit; keep log buffers capped.

## Next.js (`apps/web`)

1. Keep `layout.tsx` / `page.tsx` as Server Components; load studio via `StudioLoader` (`dynamic` + `ssr: false`).
2. Heavy editors (Monaco) stay `next/dynamic` + local buffered edits (no per-keystroke tree updates).
3. Do not add client polling that refetches full graphs; pause when `document.hidden`; prefer SSE + `/api/runtime/statuses`.
4. Use `startTransition` for background refresh state; cheap compares in `lib/compare.ts` (no giant `JSON.stringify`).
5. Preserve `output: 'standalone'`, `poweredByHeader: false`, and static cache headers for icons.
6. Measure with `next build` + `next start` / standalone — never claim perf from `next dev`.

## Before finishing a change

- [ ] No new unbounded sync work on request path
- [ ] Polling/network chatter is minimal + visibility-aware
- [ ] Large client libs are dynamically imported
- [ ] Deploy still sets `NODE_ENV=production`
