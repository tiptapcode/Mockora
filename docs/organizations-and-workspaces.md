# Organizations and workspaces

## In the Studio

- **Home** (`/`) shows **Resume**, then **Recent workspaces**: up to six you opened recently, filled up with the ones that changed most recently. **View all workspaces** opens the full list.
- **All workspaces** (`/?view=workspaces`) lets you:
  - search by workspace, team or organization name
  - filter by organization
  - sort by **Most recent** or **Name A–Z**
  - page through 50 workspaces at a time on the server, with **Previous** and **Next**
- The **organization switcher** in the top bar is a searchable combobox:
  - Type to search on the server.
  - Use the arrow keys, Home/End and PageUp/PageDown to move, Enter to pick, and Escape to cancel.
  - Recent organizations are listed first.
  - More organizations load when you scroll down or pick **Load more**, so hundreds of organizations work.
- Creating a workspace or organization with a name that already exists keeps the dialog open and shows the error under **Name**.

## List API

`GET /api/organizations` and `GET /api/workspaces` (optionally `?organizationId=`) return the full list as before. They page when you add any of these parameters:

| Parameter | Meaning |
| --- | --- |
| `q` | Case-insensitive search. Organizations match on name and slug. Workspaces match on name, slug, department and organization name. At most 200 characters. |
| `limit` | Page size. The default is `50`, and values above `200` are capped at `200`. |
| `cursor` | The `nextCursor` from the previous page. It is opaque and only valid with the same `q` and `sort`. |
| `sort` | Workspaces only: `name` (A–Z, the default) or `recent` (the latest change to the workspace or any of its environments comes first). |

A paged response adds `nextCursor` (`null` on the last page), `total` (the number of matches) and `limit`. Each paged item also carries extra fields:

- Organizations: `workspaceCount`.
- Workspaces: `organizationName`, `environmentCount` and `lastActivityAt`.

```http
GET /api/workspaces?organizationId=…&q=pay&sort=recent&limit=20
```

```json
{ "workspaces": [{ "id": "…", "name": "Payments", "environmentCount": 3, "lastActivityAt": "…" }], "nextCursor": "eyJ2Ijox…", "total": 41, "limit": 20 }
```

Bad paging input never causes a 500:

| Problem | Response |
| --- | --- |
| A bad `limit`, `sort` or `q` | `400` with `reason: "validation_failed"` and `field` |
| A malformed cursor, or one used with a different search or sort | `400` with `reason: "invalid_cursor"` |

## Errors when creating

| Case | Response |
| --- | --- |
| A duplicate workspace name or slug in the same organization (see below) | `409 workspace_exists`, `field: "name"` |
| A duplicate organization name or slug | `409 organization_exists` |
| A missing or too-long name (`name must be 1-120 characters`) | `400 validation_failed` with `field` |

### What counts as the same name

Two names are the same when they match after **Unicode NFKC normalization,
case folding, trimming and collapsing runs of whitespace to one space**. So
`Acme Corp`, `acme  corp`, `ACME CORP ` and the full-width `Ａcme Corp` collide.
Postgres enforces this with a normalized `name_key` column and a partial unique
index (migration `015_name_keys.sql`); file storage computes the same key. The
key is filled in at startup for existing rows. If older data already holds two
names that now collide, the first keeps its key, the others are logged
(`name_key.duplicate`) and left unindexed, so startup never fails on them.

**Not covered:** look-alike characters from other scripts, such as a Cyrillic
`А` in place of a Latin `A`. NFKC does not map those together. Catching them
needs a confusables table, which is out of scope here.

### Who sees which organizations and workspaces

Admins, editors and viewers see all of them. A person who was only invited to
shared environments or folders sees just the organizations and workspaces that
contain them. See [sharing-and-invites.md](./sharing-and-invites.md).

Postgres and file storage return the same codes.
