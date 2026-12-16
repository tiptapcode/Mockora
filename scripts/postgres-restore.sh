#!/bin/sh
# Restore a dump produced by scripts/postgres-backup.sh.
# Usage: DATABASE_URL=postgres://... ./scripts/postgres-restore.sh path/to/mockora-*.dump
set -eu
dump=${1:?dump file required}
pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" "$dump"
