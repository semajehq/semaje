-- OpenID Connect sign-in (services/auth/src/oidc.ts).
-- An identity is the provider's (issuer, subject) pair: emails can change or be reassigned, subjects cannot.
CREATE TABLE IF NOT EXISTS user_identities (
  issuer        text NOT NULL,
  subject       text NOT NULL,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  PRIMARY KEY (issuer, subject)
);
CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id);

-- One row per sign-in that was started and not yet finished. Only hashes of the state and of the
-- browser-binding cookie are stored; rows are single-use and expire after 10 minutes.
CREATE TABLE IF NOT EXISTS oidc_login_states (
  state_hash    text PRIMARY KEY,
  browser_hash  text NOT NULL,
  code_verifier text NOT NULL,
  nonce         text NOT NULL,
  return_to     text NOT NULL DEFAULT '/',
  expires_at    timestamptz NOT NULL
);

-- Single-use code that hands Semaje tokens to the browser after the provider redirect (60 s).
CREATE TABLE IF NOT EXISTS oidc_handoffs (
  code_hash  text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id     uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
