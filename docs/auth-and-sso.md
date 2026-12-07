# Auth & SSO

## Modes

| Mode | How |
| --- | --- |
| Open (default desktop) | No `MOCKORA_ADMIN_API_KEY` / OIDC → control plane open |
| API keys | Set `MOCKORA_ADMIN_API_KEY` or create keys via `/api/auth/keys` |
| OIDC SSO | Set issuer + client credentials (below) |

## API keys

```bash
export MOCKORA_ADMIN_API_KEY='mkr_…'
# optional hard require even without a seeded key:
export MOCKORA_AUTH_REQUIRED=true
```

Send `Authorization: Bearer <key>` or `X-Mockora-Key: <key>`.

Roles: `admin` | `editor` | `viewer`.

## OIDC

```bash
export MOCKORA_OIDC_ISSUER=https://login.example.com/realms/mockora
export MOCKORA_OIDC_CLIENT_ID=mockora
export MOCKORA_OIDC_CLIENT_SECRET=…
export MOCKORA_OIDC_REDIRECT_URI=https://studio.example.com/api/auth/oidc/callback
export MOCKORA_WEB_ORIGIN=https://studio.example.com
export MOCKORA_SESSION_SECRET=long-random-string
# optional:
export MOCKORA_OIDC_SCOPES='openid profile email'
export MOCKORA_OIDC_DEFAULT_ROLE=editor
```

Flow:

1. Studio **SSO** → `GET /api/auth/oidc/login`
2. IdP redirects to `/api/auth/oidc/callback`
3. Mockora issues `mks.…` session JWT and redirects to `/studio?session=…`
4. Studio stores the session as the local Bearer token

Map role via IdP claim `role` / `mockora_role`, else `MOCKORA_OIDC_DEFAULT_ROLE`.

The claim only **seeds** a user's role, on their first request. After that a
claim can lower the stored role but never raise it, whether or not an admin
ever set one: a user who signs in as `viewer` stays `viewer` when the IdP
later says `admin`. Raising a role happens only through the admin API
(`PUT /api/auth/principals/session:<sub>` `{ "role": "editor" }`), and a role
an admin set is kept until an admin changes it. Disabling a principal
(`{ "disabled": true }`) rejects its sessions issued before then (they stay
revoked after re-enabling), revokes the tokens it created, and closes its open
`/api/events` streams on every instance.
