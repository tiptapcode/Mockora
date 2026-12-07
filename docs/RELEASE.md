# Releases

## Supported Node versions

`engines` is `>=20 <24` (root and `@mockora/mcp`). CI and the release
workflows build on Node 22. On Node 24 the SSE resume tests (`sse.test.ts`,
E3 / E13) fail every run, while Node 20 and 22 pass, so 24 stays out of the
range until that is fixed (tracked separately). Widen the range only after the
full suite passes on the new major.

## Cutting a release (`scripts/release.sh`)

Run from a clean `main` that is up to date with `origin/main`:

```bash
npm run release -- 1.2.3 --dry-run     # every check and the bump, then undone; nothing committed
npm run release -- 1.2.3               # bump, verify, commit, tag v1.2.3, push
npm run release -- 1.2.3 --skip-push   # commit + tags locally; prints the push command
npm run release -- 1.2.3 --with-web --with-libs   # also tag web-v1.2.3 and libs-v1.2.3
```

What it does:

1. **Checks** (RL-1): semver version; clean working tree; on `main`; `main`
   equals `origin/main` after a fetch; none of the tags exist locally or on
   `origin`. Nothing is changed before these pass.
2. **Bumps** (RL-2) `version` in the root, `apps/desktop`, `apps/api`,
   `apps/web` and `packages/shared|runtime|cli`, **and** every internal
   `@mockora/*` dependency pin. Bumping only `version` makes `npm ci` fail with
   `E404 @mockora/runtime@<old>`. Electron's version is never changed (RL-3).
3. Refreshes the lockfile (`npm install --package-lock-only`) and proves it
   with `npm ci` in a scratch copy of the manifests (install scripts skipped,
   so your `node_modules` is untouched).
4. Commits `chore: release vX.Y.Z` and creates annotated tags (RL-4).
5. Pushes with `git push --atomic origin HEAD vX.Y.Z [web-v… libs-v…]`.

Any failure before the push rolls back the commit, tags and file changes
(RL-5). If the push fails, nothing was pushed (it's atomic); the script prints
the retry command and how to undo the local commit and tags.

Options: `--dry-run`, `--skip-push`, `--desktop-only` (only `vX.Y.Z`, the
default; can't be combined with `--with-*`), `--with-web`, `--with-libs`.

`release-desktop.yml` starts with a preflight job (CI-1/CI-2): the run must be
for a tag, and the tag must equal `v` + `apps/desktop`'s version. A manual
`workflow_dispatch` on a branch fails there with a clear message.

Tests: `npm run test:scripts` (X33/X34 and RL-1..RL-5 in throwaway repos with a
local bare `origin`).

## Desktop & libs release workflows

### Tags

| Tag | Workflow | Artifacts |
| --- | --- | --- |
| `v*` | `release-desktop.yml` | AppImage, deb, rpm, snap (optional job), dmg (arm64 + x64), setup/portable exe, appx (only with signing secrets), `mockora-server-v<ver>.zip` (web + API dist), SBOM, `SHA256SUMS` |
| `web-v*` | `release-web.yml` | Container image tarballs |
| `libs-v*` | `release-libs.yml` | `@mockora/cli` tarball + SBOM |

### Signing / notarization (optional secrets)

When unset, unsigned builds still publish (local/CI friendly).

### Checksums (CI-5)

The publish job downloads every artifact, writes one `SHA256SUMS` over all
of them, checks it, and attaches it to the release. Verify a download with
`sha256sum -c SHA256SUMS --ignore-missing`.

Dry run before tagging (both are tested in `scripts/release-tools.test.mjs`):

```bash
npm run build
node scripts/package-server-dist.mjs /tmp/rel      # CI-6 layout
(cd /tmp/rel && zip -qr mockora-server-v<ver>.zip mockora-server-v<ver>)
node scripts/release-checksums.mjs /tmp/rel        # CI-5
```

### Web / server dist (CI-6)

`build-web` (in the `v*` workflow) zips the Next.js standalone server and the
API dist as `mockora-server-v<ver>.zip`, so it is covered by `SHA256SUMS`.
`release-web.yml` (`web-v*`) only builds container images now.

### macOS

| Secret | Purpose |
| --- | --- |
| `MACOS_CSC_LINK` | base64 `.p12` / path (maps to `CSC_LINK`) |
| `MACOS_CSC_KEY_PASSWORD` | certificate password |
| `APPLE_ID` / `APPLEID` | notarization Apple ID |
| `APPLE_APP_SPECIFIC_PASSWORD` / `APPLEIDPASS` | app-specific password |
| `APPLE_TEAM_ID` / `TEAMID` | team id |

CI-3: `package:mac` builds one DMG per architecture
(`mockora.setup.<ver>.arm64.dmg` and `mockora.setup.<ver>.x64.dmg`) with
`--arm64 --x64`, not a universal binary: the staged web server carries a
platform `sharp` binary, which a universal merge can't combine without extra
`x64ArchFiles` rules. electron-builder
reads `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`; the workflow maps the
secrets to those names. CI-4: `dmg-license` is an optional, darwin-only
dependency of `apps/desktop` in the lockfile, so `npm ci` installs it on macOS
and skips it elsewhere.

CI-7: `macos-latest` is GitHub's standard arm64 (M1) runner. Checked on
2026-11-17 for this private repository: available on every plan, billed at
the macOS rate of $0.062 per minute from the account's included usage, and
limited to 5 concurrent macOS jobs on Free, Pro and Team. The x64 DMG is
cross-built on it, so no Intel runner is needed. Re-check
<https://docs.github.com/en/billing/reference/actions-runner-pricing> before
changing runners.

### Windows

| Secret | Purpose |
| --- | --- |
| `WIN_CSC_LINK` | Authenticode cert |
| `WIN_CSC_KEY_PASSWORD` | cert password |
| or Azure Trusted Signing vars (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`) | modern signing |
| `APPX_PUBLISHER` | Store publisher (`CN=…`, must match the certificate) |
| `APPX_IDENTITY_NAME` / `APPX_PUBLISHER_DISPLAY_NAME` | Store identity |

CI-8: the Windows Store package (`appx`) is optional. It is built only when
`WIN_CSC_LINK` and `APPX_PUBLISHER` are set; an unsigned appx can't be
installed, so without them the release ships the setup and portable `.exe`
only and the job still succeeds.

### Snap

`build-linux-snap` installs Snapcraft and packages `snap`. Failures are non-blocking (`continue-on-error`) so AppImage/deb/rpm still release if Snapcraft is unavailable.

## MCP server (`@mockora/mcp`, `.github/workflows/release-mcp.yml`)

The workflow publishes `@mockora/mcp` with npm provenance from a `mcp-v*` tag
that is on `main`, in the protected `npm-release` environment. Before the
first publish: add required reviewers to `npm-release` and configure the npm
trusted publisher (this repo, `release-mcp.yml`, environment `npm-release`).

**`NPM_TOKEN` fallback (temporary).** The publish step uses npm trusted
publishing (OIDC) and falls back to the `NPM_TOKEN` secret only while no
trusted publisher is configured. Keep the fallback until the first trusted
publish succeeds (the npm page shows the provenance badge and the publish
log says it used OIDC). Then remove it in a follow-up PR: drop
`NODE_AUTH_TOKEN` from the publish step, delete the `NPM_TOKEN` secret, and
revoke the npm token.

## Release checklist: long-running soak (SM-7H)

Before a release that touches the mock runtime, the gateway or record/replay,
run a 7-hour soak by hand (it is not part of CI): one environment with an SSE
route, a sequential route and a recorded cassette, behind two API instances,
under steady load with record and replay traffic (for example `k6` or
`autocannon` at ~50 req/s plus 20 open SSE clients that reconnect with
`Last-Event-ID`). Force **one** failover during the run (kill the owner
instance once). Pass when (spec SM-7H):

- after warm-up, API RSS grows by no more than 20%;
- there are zero 5xx responses outside the failover gap;
- the journal stays within its caps and `verify` keeps answering;
- every SSE client either resumes in order or receives `mockora-reset`;
- the Redis runtime keys keep their TTL and stream length cap.

Record the results in the release notes.
