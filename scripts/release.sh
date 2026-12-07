#!/usr/bin/env bash
# Mockora release (§10, RL-1..RL-6). Run from a clean, up-to-date main:
#
#   npm run release -- 1.2.3                 # bump, verify, commit, tag v1.2.3, push
#   npm run release -- 1.2.3 --dry-run       # every check and the bump, then undo it; no commit/tag/push
#   npm run release -- 1.2.3 --skip-push     # commit + tags locally, print the push command
#   npm run release -- 1.2.3 --with-web --with-libs   # also tag web-v1.2.3 / libs-v1.2.3
#   npm run release -- 1.2.3 --with-mcp      # also build + check @mockora/mcp, tag mcp-v1.2.3 (npm publish runs in CI)
#   npm run release -- 1.2.3 --desktop-only  # only v1.2.3 (the default; refuses --with-*)
#
# See docs/RELEASE.md. Remote/branch can be overridden for tests with
# MOCKORA_RELEASE_REMOTE / MOCKORA_RELEASE_BRANCH.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE="${MOCKORA_RELEASE_REMOTE:-origin}"
BRANCH="${MOCKORA_RELEASE_BRANCH:-main}"
VERSION=""
DRY_RUN=0
SKIP_PUSH=0
DESKTOP_ONLY=0
WITH_WEB=0
WITH_LIBS=0
WITH_MCP=0

say() { printf 'release: %s\n' "$*"; }
ARMED=0
die() {
  printf 'release: error: %s\n' "$*" >&2
  [[ $ARMED -eq 1 ]] && undo
  exit 1
}
usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --skip-push) SKIP_PUSH=1 ;;
    --desktop-only) DESKTOP_ONLY=1 ;;
    --with-web) WITH_WEB=1 ;;
    --with-libs) WITH_LIBS=1 ;;
    --with-mcp) WITH_MCP=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [[ -z "$VERSION" ]] || die "version given twice ($VERSION, $1)"; VERSION="${1#v}" ;;
  esac
  shift
done
[[ -n "$VERSION" ]] || { usage; die "missing version (e.g. 1.2.3)"; }
if [[ $DESKTOP_ONLY -eq 1 && ( $WITH_WEB -eq 1 || $WITH_LIBS -eq 1 || $WITH_MCP -eq 1 ) ]]; then
  die "--desktop-only cannot be combined with --with-web / --with-libs / --with-mcp"
fi

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git repository"
cd "$ROOT"

# ---- RL-1: preconditions (nothing is changed before these pass) ----
node --input-type=module -e "
  import { SEMVER } from '$SCRIPT_DIR/release-bump.mjs';
  process.exit(SEMVER.test(process.argv[1]) ? 0 : 1);
" "$VERSION" || die "\"$VERSION\" is not a semver version (X.Y.Z[-pre][+build])"

[[ -z "$(git status --porcelain)" ]] || die "working tree is not clean; commit or stash first"
CURRENT_BRANCH="$(git symbolic-ref --quiet --short HEAD || true)"
[[ "$CURRENT_BRANCH" == "$BRANCH" ]] || die "releases are cut from $BRANCH (on '${CURRENT_BRANCH:-detached HEAD}')"

git fetch --quiet "$REMOTE" "$BRANCH" || die "could not fetch $REMOTE/$BRANCH"
LOCAL_SHA="$(git rev-parse HEAD)"
REMOTE_SHA="$(git rev-parse "$REMOTE/$BRANCH")"
[[ "$LOCAL_SHA" == "$REMOTE_SHA" ]] || die "$BRANCH is not up to date with $REMOTE/$BRANCH (pull or push first)"

# MCP §10: the Cursor plugin pins @mockora/mcp@^<pluginPinMajor>. A release
# whose major differs would never be installed by the plugin, so the pin
# (here and in Mockora-cursor-plugin/mcp.json) must move in the same release.
if [[ $WITH_MCP -eq 1 ]]; then
  PIN_MAJOR="$(node -p "require('./packages/mcp/package.json').mockora?.pluginPinMajor ?? ''")"
  [[ -n "$PIN_MAJOR" ]] || die "packages/mcp/package.json has no mockora.pluginPinMajor"
  [[ "${VERSION%%.*}" == "$PIN_MAJOR" ]] || die "@mockora/mcp $VERSION would not match the plugin pin ^$PIN_MAJOR; update mockora.pluginPinMajor and the plugin's mcp.json pin in the same release"
fi

TAGS=("v$VERSION")
[[ $WITH_WEB -eq 1 ]] && TAGS+=("web-v$VERSION")
[[ $WITH_LIBS -eq 1 ]] && TAGS+=("libs-v$VERSION")
[[ $WITH_MCP -eq 1 ]] && TAGS+=("mcp-v$VERSION")
for tag in "${TAGS[@]}"; do
  if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
    die "tag $tag already exists locally"
  fi
  if git ls-remote --exit-code --tags "$REMOTE" "refs/tags/$tag" >/dev/null 2>&1; then
    die "tag $tag already exists on $REMOTE"
  fi
done

ELECTRON_BEFORE="$(node -p "require('./apps/desktop/package.json').devDependencies?.electron ?? ''")"

# ---- RL-5: from here on, any failure before the push undoes our changes ----
ORIG_HEAD="$LOCAL_SHA"
CREATED_TAGS=()
VERIFY_DIR=""
undo() {
  ARMED=0
  trap - ERR
  say "rolling back local changes"
  for tag in "${CREATED_TAGS[@]+"${CREATED_TAGS[@]}"}"; do git tag -d "$tag" >/dev/null 2>&1 || true; done
  # The tree was clean at the start, so everything here is ours.
  git reset --quiet --hard "$ORIG_HEAD"
  [[ -n "$VERIFY_DIR" ]] && rm -rf "$VERIFY_DIR"
  return 0
}
rollback() {
  local code=$?
  say "failed (exit $code)"
  undo
  exit "$code"
}
ARMED=1
trap rollback ERR

# ---- RL-2: bump versions + internal pins, refresh the lockfile, prove npm ci ----
say "bumping to $VERSION"
node "$SCRIPT_DIR/release-bump.mjs" "$ROOT" "$VERSION"
say "npm install --package-lock-only"
npm install --package-lock-only --ignore-scripts --no-audit --no-fund >/dev/null

# npm ci in a scratch copy of the manifests + lockfile: proves the lockfile is
# consistent (no E404 on an unbumped @mockora/* pin) without touching this
# checkout's node_modules. Install scripts are skipped (no Electron download).
VERIFY_DIR="$(mktemp -d "${TMPDIR:-/tmp}/mockora-release-ci.XXXXXX")"
cp package.json package-lock.json "$VERIFY_DIR/"
[[ -f .npmrc ]] && cp .npmrc "$VERIFY_DIR/"
while IFS= read -r manifest; do
  mkdir -p "$VERIFY_DIR/$(dirname "$manifest")"
  cp "$manifest" "$VERIFY_DIR/$manifest"
done < <(git ls-files -- 'apps/*/package.json' 'packages/*/package.json')
say "npm ci (scratch copy)"
(cd "$VERIFY_DIR" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null)
rm -rf "$VERIFY_DIR"
VERIFY_DIR=""
say "npm ci passed"

# ---- MCP §10: build the bundle and prove it has no @mockora/* runtime imports ----
# (publishing with npm provenance happens in .github/workflows/release-mcp.yml on the mcp-v* tag)
if [[ $WITH_MCP -eq 1 && "${MOCKORA_RELEASE_SKIP_MCP_BUILD:-0}" != "1" ]]; then
  say "building @mockora/mcp"
  npm run build -w @mockora/shared >/dev/null
  npm run build -w @mockora/mcp >/dev/null
  node "$SCRIPT_DIR/check-mcp-bundle.mjs" "$ROOT/packages/mcp"
fi

# ---- RL-3: electron is never bumped ----
ELECTRON_AFTER="$(node -p "require('./apps/desktop/package.json').devDependencies?.electron ?? ''")"
[[ "$ELECTRON_BEFORE" == "$ELECTRON_AFTER" ]] || die "electron version changed ($ELECTRON_BEFORE -> $ELECTRON_AFTER)"

PUSH_CMD="git push --atomic $REMOTE HEAD ${TAGS[*]}"
if [[ $DRY_RUN -eq 1 ]]; then
  say "dry run: would commit 'chore: release v$VERSION', tag ${TAGS[*]}, then: $PUSH_CMD"
  git --no-pager diff --stat
  ARMED=0
  trap - ERR
  git reset --quiet --hard "$ORIG_HEAD"
  say "dry run complete; working tree restored"
  exit 0
fi

# ---- RL-4: commit and annotated tags ----
git add -u   # only the bumped manifests + lockfile changed (tree was clean)
git commit --quiet -m "chore: release v$VERSION"
for tag in "${TAGS[@]}"; do
  git tag -a "$tag" -m "Release $tag"
  CREATED_TAGS+=("$tag")
done
say "committed $(git rev-parse --short HEAD) and tagged ${TAGS[*]}"

if [[ $SKIP_PUSH -eq 1 ]]; then
  ARMED=0
  trap - ERR
  say "--skip-push: nothing pushed. When ready: $PUSH_CMD"
  exit 0
fi

# ---- push (atomic). After this point we never rewrite history ourselves ----
ARMED=0
trap - ERR
if ! $PUSH_CMD; then
  cat >&2 <<UNDO
release: error: push failed; nothing was pushed (--atomic).
Fix the cause and retry:   $PUSH_CMD
Or undo the local release:
  git tag -d ${TAGS[*]}
  git reset --hard $ORIG_HEAD
UNDO
  exit 1
fi
say "released v$VERSION"
