# Single sign-on (OpenID Connect)

Semaje can sign people in through your organization's identity provider (IdP) using OpenID Connect,
the open standard most IdPs support. Semaje doesn't ship an IdP. You point it at one you already run,
or at one of the open-source providers below.

## Pick a provider

All three are OSI-licensed (Apache-2.0) and actively maintained. GitHub data is from 2026-12-22.

| Provider | Choose it when | Stars | Last push |
|---|---|---|---|
| [Keycloak](https://github.com/keycloak/keycloak) | Larger organizations: user admin UI, LDAP/AD, SAML brokering, MFA | 38.5k | 2026-12-21 |
| [Authelia](https://github.com/authelia/authelia) | Small self-hosted teams: one container, file or LDAP users, MFA | 30k | 2026-12-21 |
| [Dex](https://github.com/dexidp/dex) | You already have Google Workspace, GitHub, LDAP or another IdP and want a thin OIDC front | 11.3k | 2026-12-21 |

Also viable: Zitadel (AGPL-3.0) and Kanidm (MPL-2.0). Rejected: authentik (its enterprise features are under a
non-OSI license) and Ory Hydra/Kratos (no push since 2026-07-29 at the time of review).

## How the sign-in works

Semaje is the OIDC relying party. The code is in `services/auth/src/oidc.ts`, and the routes are in `services/api/src/app.ts`.

1. **Start.** The user clicks **Sign in with <name>**, which goes to `GET /api/auth/oidc/start?return=/path`.
   - The API reads the IdP's discovery document. The document must report the same issuer, and its endpoints must
     use https; http is allowed only for localhost.
   - It stores a single-use `oidc_login_states` row holding state, nonce, the PKCE verifier and the return path.
     The row lasts 10 minutes.
   - It sets an httpOnly `semaje_oidc` cookie (SameSite=Lax, Path=/api/auth/oidc) that binds the sign-in to this
     browser. Then it redirects with an Authorization Code + PKCE (S256) request.
2. **Callback.** The IdP sends the browser to `GET /api/auth/oidc/callback`.
   - The API consumes the state row. It must exist, be unexpired and unused, and match the browser cookie.
   - It exchanges the code using the client secret and the PKCE verifier.
   - It verifies the ID token against the IdP's JWKS: asymmetric algorithms only, plus issuer, audience, `azp`,
     nonce and expiry.
3. **Account.** People are matched by `(issuer, subject)`, never by email alone.
   - An unverified email (`email_verified` not true) is refused.
   - The first account on an empty server becomes the workspace owner.
   - A pending invite for the email becomes a membership.
   - With `OIDC_AUTO_JOIN_ROLE` and `OIDC_ALLOWED_DOMAINS`, verified emails on those domains join as viewer or
     member.
   - Anyone else gets "no workspace on this server has invited you".
   - An existing password account with the same email is linked only when `OIDC_LINK_EXISTING_EMAIL=true`.
4. **Hand-off.** The API never puts session tokens in a URL.
   - It redirects to `<web app>/login/callback#handoff=<code>`. The code is single-use, lasts 60 seconds, and is
     kept in a URL fragment, which browsers do not send to servers or in Referer headers.
   - The web app clears the fragment, then posts the code to `POST /api/auth/oidc/exchange` to get its tokens.

Failures redirect to `/login/callback#error=<plain sentence>` and are logged as `auth.sso_failed`. Successful
sign-ins are audited as `user.sso_login`, and new accounts as `user.sso_created`.

## Set it up

Register Semaje in your IdP as a **confidential** OpenID Connect client:

- Redirect URI: `https://<your semaje web host>/api/auth/oidc/callback`. Use the web app's origin, because nginx
  proxies `/api`. Keeping the cookie on the same origin is what makes the browser binding work.
- Grant: Authorization Code, with PKCE S256 required if the IdP offers that setting.
- Scopes: `openid email profile`.
- Client authentication: client secret (HTTP Basic).

Then set the following in `.env` (see the SSO block in `.env.example`) and restart the API:

```bash
AUTH_ADAPTER=local-db             # SSO beside passwords; or oidc for SSO only
JWT_SECRET=$(openssl rand -hex 32)
OIDC_ISSUER=https://id.example.org/realms/semaje
OIDC_CLIENT_ID=semaje
OIDC_CLIENT_SECRET=<from the IdP>
OIDC_REDIRECT_URI=https://semaje.example.org/api/auth/oidc/callback
OIDC_DISPLAY_NAME=Example Org SSO
```

The web app reads the sign-in mode from the server (`mode` in `GET /api/health`), so the same web image serves
single-user, team and SSO servers. This needs semaje-web with runtime detection (the `main` branch from
2026-12-16 onward). `VITE_AUTH_MODE` is only the fallback for when the API can't be reached.

Provider notes:

- **Keycloak.** Create a realm and an OpenID Connect client with "Client authentication" on and "Standard flow"
  on. Under Advanced, set "Proof Key for Code Exchange Code Challenge Method" to S256. The issuer is
  `https://<host>/realms/<realm>`.
- **Authelia.** Add a client under `identity_providers.oidc.clients` with `require_pkce: true`,
  `pkce_challenge_method: S256`, `token_endpoint_auth_method: client_secret_basic` and the redirect URI above.
  The issuer is Authelia's own URL.
- **Dex.** Add a `staticClients` entry with the secret and redirect URI. The issuer is the `issuer` value in the
  Dex config. Dex marks emails from some connectors as unverified, and Semaje refuses those by design.

## Modes and safeguards

| Setting | Effect |
|---|---|
| `AUTH_ADAPTER=local-db` + OIDC vars | Both sign-in methods are offered. |
| `AUTH_ADAPTER=oidc` | SSO only. Password sign-in and registration return 403 `sso_only`. The API refuses to start if the OIDC settings are incomplete or invalid. |
| OIDC vars incomplete under `local-db` | SSO stays off. The start-up log shows `auth.sso_misconfigured` with the reason. |
| Issuer or redirect URI over http (not localhost) | Refused as a misconfiguration. |

## Tests

- `services/auth/tests/oidc.test.ts` (gate) covers:
  - settings validation
  - return-path safety (no `//host` and no backslash tricks)
  - ID-token checks: wrong issuer, audience, nonce, algorithm or key; expired; `alg: none`
  - discovery issuer mismatch
  - HMAC invite tokens
- `services/api/tests-pg/oidc.pg.test.ts` (Postgres lane) runs the full start → callback → exchange flow against a
  fake IdP that enforces client auth, `redirect_uri` and PKCE. It covers:
  - replay of a used state or hand-off
  - a missing or mismatched browser cookie
  - unverified email
  - uninvited user
  - invite → membership
  - domain auto-join
  - SSO-only mode
- The security checks are mutation-tested: turning off the browser binding fails the replay test, and turning off
  the nonce check fails the ID-token test.
- `semaje-web/tests/e2e/sso.e2e.mjs` checks the rendered button, the callback hand-off, the fragment being cleared,
  single redemption, error states, SSO-only mode and phone width.

## Tested against a real provider

`npm run drill:sso` runs the API in `AUTH_ADAPTER=oidc` mode against a real Dex and drives Dex's own login page
in a headless Chromium. Everything runs on 127.0.0.1 in a temp directory: a throwaway Postgres, Dex with
in-memory storage and two test users, and a stub web app.

```bash
git clone --depth 1 --branch v2.46.1 https://github.com/dexidp/dex && (cd dex && go build -o dex ./cmd/dex)
DEX_BIN=$PWD/dex/dex npm run drill:sso -- --out sso-report.json
```

Dex publishes no macOS binary, and `go install` doesn't work for its v2 tags, so build it from the tag as above.

Result on 2026-12-22 (Dex v2.46.1 built from tag commit `75eb192`, Chromium 159): 6/6 passed.

| Scenario | Result |
|---|---|
| First person on an empty server signs in through Dex | Becomes owner. The identity is stored as (Dex issuer, subject). The return path `/library` is kept. No token appears in the URL. |
| Reusing a hand-off, or replaying the provider callback | Hand-off reuse gets 401. The callback replay gets "This sign-in link has expired or was already used". |
| The provider's callback delivered to a different browser | "This sign-in was started in a different browser" |
| A Dex user with no invite | "…no workspace on this server has invited you" |
| The same user after an invite as viewer | Signs in as viewer |
| Password sign-in and registration | 403 `sso_only` |
| `return=//evil.example/steal` | Replaced with `/` |

Mutation check: with the browser-binding comparison disabled, the drill fails ("callback in another browser was
accepted").

Keycloak and Authelia are not exercised yet. They follow the same standard, but each has its own settings. See
the provider notes above.

## Not yet verified

- **Single logout is not implemented.** Signing out of Semaje doesn't sign the user out of the IdP. Removing someone
  in the IdP stops new sign-ins. Their current Semaje session lasts until its refresh token is refused; remove the
  member in Semaje to end it now.
- **The relying party uses Node's crypto and `jsonwebtoken` (already a dependency).** The certified
  [`openid-client`](https://github.com/panva/openid-client) library (MIT) would be a stronger base. Switching to it
  means installing a dependency, which needs approval.
