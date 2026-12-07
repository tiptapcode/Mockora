# Sharing, invitations and Settings

Studio lets you share a folder, an environment or a workspace with a link or an
email invitation, and keeps account-level things (API keys, tokens, members,
email, audit) in one Settings view.

## Settings (gear in the top bar)

| Section | What it holds |
| --- | --- |
| Profile | Who is signed in (name, email, sign-in method, role). |
| API keys & tokens | Admin API keys and personal API tokens (moved here from the environment tabs). |
| Members & invites | Every invitation, with Resend and Revoke (admins). |
| Email delivery | The email provider, sender and invite settings, read-only. Secrets are never shown. |
| Audit | The audit log (admins). |

Settings is part of the URL (`?settings=api-keys`). Old links that opened the
`keys`, `tokens` or `audit` environment tab still work and open the matching
Settings section.

## Share menu

Right-click a folder or an environment in the sidebar, or use its `⋯` button:

- **Share…** opens the Share dialog.
- **Copy link** copies the canonical Studio link, for example
  `/w/<workspace>/e/<environment>/f/<folder>`. Opening it selects and highlights
  the folder.
- **Rename** (environments) and **Delete** work as before.

### Who can open a link

A link never grants access. It opens only for people who can already sign in to
this Mockora and see that workspace. There is no public or anonymous link.
Anyone else needs an invitation.

## Invitations

Invitations exist only when sign-in is on (server or web mode with
`MOCKORA_AUTH_REQUIRED` or OIDC SSO; see [configuration.md](./configuration.md)).
Without that, or on desktop (single-user), every invitation route answers `409
sharing_requires_server_mode`, and the Share dialog explains the right reason
and still offers Copy link.

1. An editor or admin enters one or more emails (up to 20) and picks **Viewer**
   or **Editor**. You cannot grant a role above your own.
2. Mockora creates one invitation per email and sends it with the configured
   email provider (see [configuration.md](./configuration.md)). With the `log`
   or `disabled` provider, or when sending fails, the inviter gets the invite
   link to send themselves.
3. The person opens the link, signs in, and accepts. The invitation must be
   accepted by a signed-in person whose email matches the invitation.
4. They become a member of the folder, environment or workspace with that role.

Rules:

- The token is random, sent only in the link's `#fragment` (so it never reaches
  a server log), and only its SHA-256 hash is stored.
- Invitations expire after `MOCKORA_INVITE_TTL_HOURS` (default 168, 7 days) and
  work once. Accepting twice is a no-op for the same person and `409` for anyone
  else.
- Inviting an email that already has an open invitation returns the existing one
  and sends nothing. **Resend** issues a new link (the old one stops working)
  and a new expiry.
- The role is capped again on accept by the inviter's current role. If the
  inviter was disabled or lost editor access, the invitation can't be accepted.
- Invites and resends are rate-limited per inviter
  (`MOCKORA_INVITE_RATE_LIMIT` per `MOCKORA_INVITE_RATE_WINDOW_MS`, shared
  through Redis in server mode).
- Every create, accept, revoke, resend, role change and removal is written to
  the audit log.

### Manage access

The Share dialog lists members and pending invitations. Editors see pending
invitations and can resend or revoke their own. Admins can change a member's
role or remove them, and revoke any invitation.

## What a share allows

### What a share-only person sees

Who sees what depends on the role they hold:

- **Instance-wide roles keep instance-wide visibility.** An admin, an editor or
  a viewer with no shares, and anyone whose role an admin assigned, sees every
  organization, workspace and environment, as before.
- **A share-only person** has no admin-assigned role and has only been invited
  to environments, folders or workspaces. They see only the organizations and
  workspaces that contain something shared with them, and in those, only the
  shared environments (every environment, for a shared workspace). That holds in
  every list the Studio and the API use: organizations and workspaces (paged,
  unpaged, `q` type-ahead, totals, `workspaceCount`, and the All workspaces
  page), `GET /api/environments`, runtime status, and the live event stream.
  Totals and cursors are counted after filtering, so nothing leaks through a
  count.
- **A workspace-scoped token** keeps seeing exactly its workspace.

**By id, too.** The same rule covers every route that names a resource. For a
share-only person, an environment, workspace or organization outside their
shares answers **404 `not_found`** with the same body as an id that does not
exist, on reads and writes alike, so an id cannot be confirmed. That covers
`/api/environments/:id` and everything under it (export, logs, cassette,
requests, scenarios, token, import, routes), `/api/workspaces/:id` (egress,
reorder), `/api/organizations/:id`, `GET /api/shares` and the other sharing
routes (`resourceType` / `resourceId`), personal tokens scoped to a workspace,
and route search. One middleware does this for the id routes (the route policy
guard in `apps/api/src/auth/route-policy.ts`), so a new route under those
prefixes is covered without extra code. `http-visibility.test.mjs` reads the
registered route table and fails on any route that is not classified. An action
the person can see but may not do (for example deleting the environment they
were shared) stays **403**. API keys keep their own organization or workspace
scope and answer 403 outside it.

The list rule lives in one function (`buildShareScope` in `apps/api/src/auth/scope.ts`)
that every list path calls. If a request reaches a list without it being
resolved, the API fails with an error instead of showing everything.

For everyone else, a share's effect is to **raise write access**:

- A share raises a signed-in person's role, up to Editor, on the editing routes
  of the shared environment (or every environment in a shared workspace).
- It never applies to destructive actions (deleting an environment, wiping logs,
  cassettes or the request journal), environment tokens, API keys or admin
  routes. Those still need the person's own role.
- An admin-set role is authoritative: a share never raises it.
- **Folders are stored inside their environment.** Editor access to a folder
  lets the person edit the routes of the whole environment (not delete it).
  The Share dialog says so.

## Invitation email

The email uses the Studio theme. The colours, radius and font come from
`THEME` in `@mockora/shared`, and a test checks that `apps/web` `globals.css`
still matches them. It shows the Mockora wordmark (text, no remote images), the
inviter, the resource, the role and the expiry, and an Accept button in the
accent colour. It is built for email clients: table layout, inline styles,
about 600px wide, light by default with a dark-mode block, and a plain-text
part. A snapshot test in `apps/api/src/email` guards the output.

## Not included

- **Include environment** when sharing a folder: a folder already lives in its
  environment, so there is no separate scope to include.
- **SMTP** as an email provider. Use Resend or Amazon SES, or `log` for local
  development.
- Public (anonymous) links.
