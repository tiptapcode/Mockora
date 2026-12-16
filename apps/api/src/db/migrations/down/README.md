# Down migrations

The API applies only `../0xx_*.sql`, never this directory.

`001` through `015` are forward-only. They already shipped, and reversing them drops the control plane. Restore a dump (`scripts/postgres-restore.sh` or `pg_restore`) instead of replaying them.

`016_tenant_integrity.sql` and `017_search_and_audit_indexes.sql` have reverse scripts here. Run `017` first, then `016`, against a database that has no traffic. They take locks.
