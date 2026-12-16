#!/bin/sh
# Logical dump of the Mockora control-plane database.
# Usage: DATABASE_URL=postgres://... ./scripts/postgres-backup.sh [directory]
set -eu
out=${1:-./backups}
mkdir -p "$out"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="$out/mockora-${stamp}.dump"
pg_dump -Fc -d "$DATABASE_URL" -f "$file"
echo "$file"
