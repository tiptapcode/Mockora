# Testing

Mockora uses Node’s built-in test runner (`node:test`) with `tsx` for TypeScript sources.

## Commands

```bash
npm test              # unit + API HTTP + CLI
npm run test:unit     # shared, runtime, web
npm run test:api      # API unit + HTTP suite (builds API)
npm run test:cli      # CLI start smoke
npm run smoke:api     # legacy standalone API smoke
```

## Layout

| Package | Coverage |
| --- | --- |
| `@mockora/shared` | Defaults + `normalizeEnvironment`, body format inference |
| `@mockora/runtime` | Rules, templates/faker, CRUD, OpenAPI, MockServer HTTP, script sandbox |
| `@mockora/web` | Studio paths, curl builder, compare helpers, body format helpers and `ResponseBodyEditor` component tests |
| `@mockora/api` | Auth helpers, file-mode store, full HTTP control-plane suite |
| `@mockora/cli` | Usage + `start` serving `/health` |

API HTTP and CLI suites spawn throwaway processes with isolated temp data dirs (file/desktop mode).
