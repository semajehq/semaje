# Security model and safe defaults

This page covers who can sign in, what each role can do, how workspaces stay separate, which secrets
the server needs, and what happens when someone leaves. Every rule below has a regression test; the
test file is named next to each rule.

## Auth modes

| `AUTH_ADAPTER` | Who it is for | Network rule |
|---|---|---|
| `single-user` | One person on their own machine. No sign-in; every request is the local owner. | The API refuses to start on a non-loopback address. |
| `local-db` | Teams. Email and password accounts, stored as bcrypt hashes. Single sign-on is offered too when `OIDC_*` is set. | Any address; requires `JWT_SECRET`. |
| `oidc` | Teams on an identity provider. Single sign-on only; password routes return 403. See [Single sign-on](sso.md). | Any address; requires `JWT_SECRET` and complete `OIDC_*` settings, or it refuses to start. |

`single-user` mode has no credentials, so anyone who can reach the port is the owner. The API checks this at start-up
(`services/api/src/listen.ts`): with `API_LISTEN_HOST` set to `0.0.0.0` or a LAN address, it exits with
"Refusing to start". In Docker, the container listens on `0.0.0.0` but Compose publishes the port only on
`127.0.0.1`. Compose passes those publish addresses as `SEMAJE_PUBLISHED_BINDS`, and the API accepts them only when
every one is loopback. To accept the risk on a trusted network, set
`SEMAJE_ALLOW_UNAUTHENTICATED_NETWORK=true`. The API then starts, logs a warning, and records `api.unauthenticated_network`.

Tests: `services/api/tests/listener.test.ts`.

## Secrets

| Variable | Used for | If missing |
|---|---|---|
| `JWT_SECRET` | Signs access and refresh tokens (HS256 only). | `single-user`: a random secret for this process, so sessions end on restart. Any other mode: the API refuses to start. |
| `INVITE_SECRET` | Signs workspace invites. Falls back to `JWT_SECRET`. | Same as above. |
| `WEBHOOK_SECRET` | Signs outgoing webhooks (`X-Semaje-Signature`). | Webhooks can't be added (409 with the fix), and job webhooks are not sent. Until 2026-12-22 the default was the public value `change-me-webhooks`, so any signature made with it can be forged: rotate it. |

A secret must be at least 32 characters, and it can't be a known placeholder such as `change-me-in-production`
(`services/auth/src/secrets.ts`). There is no hard-coded fallback secret. Verification accepts only HS256, so a token
signed with `alg: none` or with a placeholder secret is rejected.

Generate one with `openssl rand -base64 48`, keep it in the host secret store or `.env` (never in Git), and rotate it
after a suspected compromise. Rotation signs everyone out.

Tests: `services/auth/tests/auth.test.ts`, `services/api/tests-pg/security.pg.test.ts`.

## Accounts and sign-in

- **Registration is closed by default.** The first account on an empty server can register and becomes its workspace
  owner. After that, `POST /api/auth/register` returns 403, and new people join by invite. Set
  `ALLOW_PUBLIC_REGISTRATION=true` to allow open sign-up. A Postgres advisory lock means only one account wins when
  several people register at once on an empty server.
- **An invite can't take over an existing account.** If the invited email already has a password, accepting the
  invite requires that password. Without it the response is 403 and the user's memberships stay as they were.
- **Sign-in timing doesn't reveal which emails exist.** An unknown email still runs a bcrypt comparison.
- **Rate limits:** register, sign-in, refresh and invite-accept share a per-address budget (`AUTH_RATE_LIMIT_POINTS`,
  default 20 per `AUTH_RATE_LIMIT_WINDOW_S`, default 300 s). Each email also has its own budget
  (`AUTH_EMAIL_RATE_LIMIT_POINTS`, default 10). A request over either budget gets 429 with `Retry-After`. The counters
  live in each API process, so with several API replicas the effective limit is multiplied. Behind a proxy, set
  `TRUST_PROXY_HOPS` so the real client address is used.

Tests: `services/api/tests/auth-rate-limit.test.ts`, `services/api/tests-pg/security.pg.test.ts`.

## Roles

Every route checks a scope, and each scope has a minimum role:

| Scope | Minimum role | Examples |
|---|---|---|
| `read`, `export` | viewer | list, open, play audio, export |
| `write`, `transcribe`, `share` | member | upload, edit, delete own workspace transcripts, share links |
| `admin` | admin | invites, roles, API keys, retention, security settings |

Removing members is limited to owners. An API key must hold the scope itself, and its owner's current role must also
meet the minimum, so a key can never do more than the person who made it can do today.

## Workspace isolation

Every transcript, audio, glossary, collection, search, share and action query is scoped by the caller's `org_id`.
A request for another workspace's object returns 404, the same as a missing object, so IDs can't be probed.
The test requires exactly 404 for each probe. A 400 would mean validation stopped the request before the ownership check ran. The pg
test signs in as workspace A and runs every transcript route against a transcript in workspace B: read, edit,
revisions, audio, export, share, actions, speaker rename, search index and delete. It also tries glossary and
collection deletes. Each request must fail without a 500, and B's rows must be unchanged afterwards.

## Role changes and offboarding

Each request looks up the role from the `memberships` table and ignores the role recorded in the token. So:

- **Demotion** takes effect on the next request, even with an unexpired token.
- **Removal** (`DELETE /api/admin/members/:userId`, owner only): the membership is deleted, the person's API keys in
  that workspace are revoked, and `member.removed` is written to the audit log. Their access token, refresh token and
  API keys all return 401 from the next request. A workspace always keeps at least one owner: removing or demoting the
  last owner returns 409.

Tests: `services/api/tests-pg/security.pg.test.ts`.

## Known limits

- Access tokens are not stored server-side. A removed user's token is refused, because the membership lookup fails.
  A token whose user still belongs to the workspace stays valid until it expires, even after a password change.
- Rate-limit counters are kept in memory for each process (see above).
- There is no TLS inside the stack. Put a TLS-terminating proxy in front of any deployment reachable beyond
  localhost.
- This page describes what the code does and what is tested. It is not a third-party audit or a certification.
