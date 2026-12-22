// OpenID Connect sign-in (Authorization Code flow with PKCE) against any standards-compliant provider:
// Keycloak, Authelia, Dex, Zitadel, Kanidm, or a company IdP. See docs/sso.md.
//
// Security properties (each has a test in services/auth/tests/oidc.test.ts or services/api/tests-pg/oidc.pg.test.ts):
//   - PKCE S256 + random state + nonce on every login; state rows are single-use and expire in 10 min.
//   - The state is bound to the browser that started the login with an httpOnly cookie (login CSRF:
//     a victim cannot be signed into an attacker's account by following a callback link).
//   - ID tokens: signature from the provider's JWKS (asymmetric algorithms only, so alg=none and
//     HS256-with-the-public-key are refused), issuer, audience, azp, expiry and nonce all checked.
//   - Discovery's issuer must equal the configured issuer; endpoints must be https unless the issuer
//     is loopback (local development).
//   - Accounts are keyed by (issuer, subject). An unverified email is refused, and an existing
//     password account is never taken over by email unless the operator opts in.
//   - Tokens reach the browser through a single-use, 60-second hand-off code in the URL fragment,
//     so they never appear in server logs, Referer headers or browser history as query strings.
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto'
import jwt from 'jsonwebtoken'
import type pg from 'pg'
import type { Principal, Role } from '@semaje/schemas'

// ── Invites (signed tokens; also stored hashed in the invites table) ───────────────────────────
export interface Invite {
  email: string
  orgId: string
  role: 'owner' | 'admin' | 'member' | 'viewer'
  expiresAt: number
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function inviteToken(invite: Invite, secret: string): string {
  const body = Buffer.from(JSON.stringify(invite)).toString('base64url')
  const sig = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${sig}`
}

export function verifyInviteToken(token: string, secret: string, now = Date.now()): Invite | null {
  const [body, sig, extra] = token.split('.')
  if (!body || !sig || extra !== undefined) return null
  const hmac = createHmac('sha256', secret).update(body).digest('base64url')
  // Invites issued before 2026-12-22 used sha256(body.secret); accepted until they expire (max 30 days).
  const legacy = createHash('sha256').update(`${body}.${secret}`).digest('base64url')
  if (!safeEqual(hmac, sig) && !safeEqual(legacy, sig)) return null
  try {
    const invite = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Invite
    return typeof invite.expiresAt === 'number' && invite.expiresAt > now ? invite : null
  } catch { return null }
}

// ── Configuration ───────────────────────────────────────────────────────────────────────────────
export interface OidcSettings {
  enabled: boolean
  issuer: string
  clientId: string
  clientSecret: string | null
  redirectUri: string
  scopes: string[]
  displayName: string
  linkExistingEmail: boolean
  autoJoinRole: Exclude<Role, 'owner' | 'admin'> | null
  allowedDomains: string[]
  webAppUrl: string
  problems: string[]
}

const isLoopbackHost = (host: string) => host === 'localhost' || host === '[::1]' || host === '::1' || /^127\./.test(host)

export function oidcSettings(env: NodeJS.ProcessEnv = process.env): OidcSettings {
  const issuer = (env.OIDC_ISSUER || '').trim().replace(/\/$/, '')
  const clientId = (env.OIDC_CLIENT_ID || '').trim()
  const redirectUri = (env.OIDC_REDIRECT_URI || '').trim()
  const problems: string[] = []
  const configured = Boolean(issuer || clientId || redirectUri)
  if (configured) {
    if (!issuer) problems.push('OIDC_ISSUER is not set.')
    if (!clientId) problems.push('OIDC_CLIENT_ID is not set.')
    if (!redirectUri) problems.push('OIDC_REDIRECT_URI is not set.')
    for (const [name, value] of [['OIDC_ISSUER', issuer], ['OIDC_REDIRECT_URI', redirectUri]] as const) {
      if (!value) continue
      try {
        const u = new URL(value)
        if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) problems.push(`${name} must use https (http is allowed only for localhost).`)
      } catch { problems.push(`${name} is not a valid URL.`) }
    }
  }
  const role = (env.OIDC_AUTO_JOIN_ROLE || '').trim()
  const autoJoinRole = role === 'viewer' || role === 'member' ? role : null
  if (role && !autoJoinRole) problems.push('OIDC_AUTO_JOIN_ROLE must be viewer or member.')
  const allowedDomains = (env.OIDC_ALLOWED_DOMAINS || '').split(',').map(d => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
  if (autoJoinRole && !allowedDomains.length) problems.push('OIDC_AUTO_JOIN_ROLE needs OIDC_ALLOWED_DOMAINS (whose email domains may join).')
  let webAppUrl = (env.OIDC_WEB_APP_URL || '').trim().replace(/\/$/, '')
  if (!webAppUrl && redirectUri) { try { webAppUrl = new URL(redirectUri).origin } catch { /* reported above */ } }
  return {
    enabled: configured && problems.length === 0,
    issuer, clientId, clientSecret: (env.OIDC_CLIENT_SECRET || '').trim() || null, redirectUri,
    scopes: (env.OIDC_SCOPES || 'openid email profile').split(/\s+/).filter(Boolean),
    displayName: (env.OIDC_DISPLAY_NAME || '').trim() || 'your organization',
    linkExistingEmail: env.OIDC_LINK_EXISTING_EMAIL === 'true',
    autoJoinRole, allowedDomains, webAppUrl, problems,
  }
}

export class OidcError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'oidc_failed') { super(message); this.name = 'OidcError' }
}

// ── Discovery and keys ──────────────────────────────────────────────────────────────────────────
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>
interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
const discoveryCache = new Map<string, { at: number; doc: Discovery }>()
const jwksCache = new Map<string, { at: number; keys: Map<string, KeyObject>; all: KeyObject[] }>()
const CACHE_MS = 60 * 60 * 1000

export function _clearOidcCaches() { discoveryCache.clear(); jwksCache.clear() }

function checkEndpoint(name: string, value: unknown, issuer: string): string {
  if (typeof value !== 'string') throw new OidcError(`The sign-in provider's configuration has no ${name}.`, 502)
  const u = new URL(value)
  const issuerHost = new URL(issuer).hostname
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(issuerHost) && isLoopbackHost(u.hostname))) {
    throw new OidcError(`The sign-in provider's ${name} is not https.`, 502)
  }
  return value
}

export async function discover(settings: OidcSettings, fetchImpl: FetchLike = fetch): Promise<Discovery> {
  const cached = discoveryCache.get(settings.issuer)
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.doc
  let response: Response
  try { response = await fetchImpl(`${settings.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) }) }
  catch (error) { throw new OidcError(`Can't reach the sign-in provider at ${settings.issuer} (${(error as Error).message}).`, 502, 'oidc_unreachable') }
  const doc = await response.json().catch(() => null) as Record<string, unknown> | null
  if (!response.ok || !doc) throw new OidcError(`The sign-in provider at ${settings.issuer} returned HTTP ${response.status} for its configuration.`, 502, 'oidc_unreachable')
  if (String(doc.issuer || '').replace(/\/$/, '') !== settings.issuer) {
    throw new OidcError('The sign-in provider reports a different issuer than OIDC_ISSUER. Check the configured address.', 502)
  }
  const parsed: Discovery = {
    issuer: settings.issuer,
    authorization_endpoint: checkEndpoint('authorization_endpoint', doc.authorization_endpoint, settings.issuer),
    token_endpoint: checkEndpoint('token_endpoint', doc.token_endpoint, settings.issuer),
    jwks_uri: checkEndpoint('jwks_uri', doc.jwks_uri, settings.issuer),
  }
  discoveryCache.set(settings.issuer, { at: Date.now(), doc: parsed })
  return parsed
}

async function loadKeys(jwksUri: string, fetchImpl: FetchLike, force = false) {
  const cached = jwksCache.get(jwksUri)
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return cached
  const response = await fetchImpl(jwksUri, { signal: AbortSignal.timeout(5000) })
  const body = await response.json().catch(() => null) as { keys?: Array<Record<string, unknown>> } | null
  if (!response.ok || !Array.isArray(body?.keys)) throw new OidcError('The sign-in provider did not return its signing keys.', 502)
  const keys = new Map<string, KeyObject>(), all: KeyObject[] = []
  for (const jwk of body!.keys!) {
    if (jwk.use && jwk.use !== 'sig') continue
    if (jwk.kty !== 'RSA' && jwk.kty !== 'EC') continue // symmetric (oct) keys are never accepted
    try {
      const key = createPublicKey({ key: jwk as never, format: 'jwk' })
      all.push(key); if (typeof jwk.kid === 'string') keys.set(jwk.kid, key)
    } catch { /* skip malformed key */ }
  }
  const entry = { at: Date.now(), keys, all }
  jwksCache.set(jwksUri, entry)
  return entry
}

const ID_TOKEN_ALGORITHMS: jwt.Algorithm[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512']

export interface IdClaims { sub: string; email?: string; email_verified?: boolean; name?: string; preferred_username?: string; nonce?: string }

export async function verifyIdToken(
  idToken: string, settings: OidcSettings, discovery: Discovery, expectedNonce: string, fetchImpl: FetchLike = fetch,
): Promise<IdClaims> {
  const decoded = jwt.decode(idToken, { complete: true })
  if (!decoded || typeof decoded.payload === 'string') throw new OidcError('The sign-in provider returned an unreadable identity token.')
  const kid = decoded.header.kid
  let keys = await loadKeys(discovery.jwks_uri, fetchImpl)
  let key = kid ? keys.keys.get(kid) : keys.all.length === 1 ? keys.all[0] : undefined
  if (!key && kid) { keys = await loadKeys(discovery.jwks_uri, fetchImpl, true); key = keys.keys.get(kid) } // key rotation
  if (!key) throw new OidcError('The identity token was signed with a key the provider does not publish.')
  let claims: jwt.JwtPayload
  try {
    claims = jwt.verify(idToken, key, {
      algorithms: ID_TOKEN_ALGORITHMS, issuer: settings.issuer, audience: settings.clientId, clockTolerance: 60,
    }) as jwt.JwtPayload
  } catch (error) { throw new OidcError(`The identity token was rejected: ${(error as Error).message}.`) }
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== settings.clientId) throw new OidcError('The identity token was issued to another application.')
  if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, expectedNonce)) throw new OidcError('The identity token does not belong to this sign-in (nonce mismatch).')
  if (typeof claims.sub !== 'string' || !claims.sub) throw new OidcError('The identity token has no subject.')
  if (typeof claims.exp !== 'number') throw new OidcError('The identity token has no expiry.')
  return claims as IdClaims
}

// ── Login flow ──────────────────────────────────────────────────────────────────────────────────
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const random = (bytes = 32) => randomBytes(bytes).toString('base64url')

/** Only same-site paths: never a full URL or protocol-relative //host (open redirect). */
export function safeReturnTo(value: unknown): string {
  const v = typeof value === 'string' ? value : ''
  return /^\/(?![/\\])[^\s]*$/.test(v) ? v : '/'
}

export async function startLogin(
  pool: pg.Pool, settings: OidcSettings, returnTo: unknown, fetchImpl: FetchLike = fetch,
): Promise<{ authorizationUrl: string; browserBinding: string }> {
  const discovery = await discover(settings, fetchImpl)
  const state = random(), nonce = random(), verifier = random(48), browserBinding = random()
  await pool.query(`DELETE FROM oidc_login_states WHERE expires_at < now()`)
  await pool.query(
    `INSERT INTO oidc_login_states (state_hash, browser_hash, code_verifier, nonce, return_to, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes')`,
    [sha(state), sha(browserBinding), verifier, nonce, safeReturnTo(returnTo)],
  )
  const url = new URL(discovery.authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', settings.clientId)
  url.searchParams.set('redirect_uri', settings.redirectUri)
  url.searchParams.set('scope', settings.scopes.includes('openid') ? settings.scopes.join(' ') : ['openid', ...settings.scopes].join(' '))
  url.searchParams.set('state', state)
  url.searchParams.set('nonce', nonce)
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
  url.searchParams.set('code_challenge_method', 'S256')
  return { authorizationUrl: url.toString(), browserBinding }
}

async function exchangeCode(settings: OidcSettings, discovery: Discovery, code: string, verifier: string, fetchImpl: FetchLike) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: settings.redirectUri, code_verifier: verifier })
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
  if (settings.clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(settings.clientId)}:${encodeURIComponent(settings.clientSecret)}`).toString('base64')}`
  } else body.set('client_id', settings.clientId)
  let response: Response
  try { response = await fetchImpl(discovery.token_endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) }) }
  catch (error) { throw new OidcError(`Can't reach the sign-in provider to finish signing in (${(error as Error).message}).`, 502, 'oidc_unreachable') }
  const data = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok || typeof data.id_token !== 'string') {
    throw new OidcError(`The sign-in provider refused to finish the sign-in${data.error ? ` (${String(data.error)})` : ''}.`, 401)
  }
  return data.id_token
}

export interface LoginOutcome { principal: Principal; returnTo: string; created: boolean }

export async function finishLogin(
  pool: pg.Pool, settings: OidcSettings,
  params: { code?: unknown; state?: unknown; error?: unknown; browserBinding?: string | null },
  fetchImpl: FetchLike = fetch,
): Promise<LoginOutcome> {
  if (typeof params.error === 'string' && params.error) {
    throw new OidcError(params.error === 'access_denied' ? 'Sign-in was cancelled.' : `The sign-in provider reported an error (${params.error}).`, 401)
  }
  if (typeof params.code !== 'string' || typeof params.state !== 'string' || !params.code || !params.state) {
    throw new OidcError('The sign-in response is incomplete. Start again from the sign-in page.')
  }
  // Single use: the row is deleted as it is read, so a replayed callback finds nothing.
  const row = (await pool.query(
    `DELETE FROM oidc_login_states WHERE state_hash = $1 RETURNING browser_hash, code_verifier, nonce, return_to, expires_at`,
    [sha(params.state)],
  )).rows[0]
  if (!row || new Date(row.expires_at).getTime() < Date.now()) throw new OidcError('This sign-in link has expired or was already used. Start again from the sign-in page.')
  if (!params.browserBinding || !safeEqual(sha(params.browserBinding), row.browser_hash)) {
    throw new OidcError('This sign-in was started in a different browser. Start again from the sign-in page in this browser.', 403)
  }
  const discovery = await discover(settings, fetchImpl)
  const idToken = await exchangeCode(settings, discovery, params.code, row.code_verifier, fetchImpl)
  const claims = await verifyIdToken(idToken, settings, discovery, row.nonce, fetchImpl)
  const { principal, created } = await resolveAccount(pool, settings, claims)
  return { principal, returnTo: row.return_to, created }
}

/** Map a verified identity to a Semaje user and workspace, following the policy in docs/sso.md. */
export async function resolveAccount(pool: pg.Pool, settings: OidcSettings, claims: IdClaims): Promise<{ principal: Principal; created: boolean }> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Same lock as password registration: "first account on this server" is exact under concurrency.
    await client.query(`SELECT pg_advisory_xact_lock(7312, 1)`)
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : ''
    let userId: string | null = (await client.query(
      `SELECT user_id FROM user_identities WHERE issuer = $1 AND subject = $2`, [settings.issuer, claims.sub],
    )).rows[0]?.user_id ?? null
    let created = false
    if (!userId) {
      if (!email || claims.email_verified !== true) {
        throw new OidcError('Your sign-in provider did not confirm your email address, so Semaje cannot match you to an invite. Ask your administrator to mark it verified.', 403, 'oidc_email_unverified')
      }
      const existing = (await client.query(`SELECT id, password_hash FROM users WHERE email = $1 FOR UPDATE`, [email])).rows[0]
      if (existing) {
        if (!settings.linkExistingEmail) {
          throw new OidcError(`${email} already has a Semaje account that signs in with a password. Sign in with the password, or ask the operator to allow linking (OIDC_LINK_EXISTING_EMAIL=true).`, 409, 'oidc_account_exists')
        }
        userId = existing.id
      } else {
        userId = (await client.query(
          `INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id`,
          [email, (claims.name || claims.preferred_username || email.split('@')[0]).slice(0, 120)],
        )).rows[0].id
        created = true
      }
      await client.query(`INSERT INTO user_identities (issuer, subject, user_id, email) VALUES ($1, $2, $3, $4)`, [settings.issuer, claims.sub, userId, email])
    }
    // Pending invites for this email become memberships.
    if (email && claims.email_verified === true) {
      const invites = (await client.query(
        `UPDATE invites SET accepted_at = now() WHERE email = $1 AND accepted_at IS NULL AND expires_at > now() RETURNING org_id, role`, [email],
      )).rows
      for (const invite of invites) {
        await client.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, $3) ON CONFLICT (user_id, org_id) DO NOTHING`, [userId, invite.org_id, invite.role])
      }
    }
    let membership = (await client.query(
      `SELECT org_id, role FROM memberships WHERE user_id = $1 ORDER BY created_at LIMIT 1`, [userId],
    )).rows[0]
    if (!membership) {
      const others = (await client.query(
        `SELECT 1 FROM users u WHERE u.id <> $1 AND (u.password_hash IS NOT NULL OR EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id)) LIMIT 1`, [userId],
      )).rowCount
      const domain = email.split('@')[1] || ''
      if (!others) {
        const org = (await client.query(`INSERT INTO orgs (name) VALUES ($1) RETURNING id`, [`${email.split('@')[0]}'s workspace`])).rows[0]
        await client.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`, [userId, org.id])
        membership = { org_id: org.id, role: 'owner' }
      } else if (settings.autoJoinRole && claims.email_verified === true && settings.allowedDomains.includes(domain)) {
        const org = (await client.query(`SELECT id FROM orgs ORDER BY created_at LIMIT 1`)).rows[0]
        await client.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, $3)`, [userId, org.id, settings.autoJoinRole])
        membership = { org_id: org.id, role: settings.autoJoinRole }
      } else {
        throw new OidcError(`You signed in as ${email || claims.sub}, but no workspace on this server has invited you. Ask a workspace admin for an invite.`, 403, 'oidc_no_workspace')
      }
    }
    await client.query(`UPDATE user_identities SET last_login_at = now(), email = COALESCE($3, email) WHERE issuer = $1 AND subject = $2`, [settings.issuer, claims.sub, email || null])
    await client.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [userId])
    await client.query('COMMIT')
    return { principal: { userId: userId!, orgId: membership.org_id, role: membership.role, scopes: [], via: 'jwt' }, created }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally { client.release() }
}

// ── Hand-off to the browser ─────────────────────────────────────────────────────────────────────
export async function createHandoff(pool: pg.Pool, principal: Principal): Promise<string> {
  const code = random()
  await pool.query(`DELETE FROM oidc_handoffs WHERE expires_at < now()`)
  await pool.query(
    `INSERT INTO oidc_handoffs (code_hash, user_id, org_id, expires_at) VALUES ($1, $2, $3, now() + interval '60 seconds')`,
    [sha(code), principal.userId, principal.orgId],
  )
  return code
}

/** Single use. Returns the principal with its current role, or null when unknown, used or expired. */
export async function redeemHandoff(pool: pg.Pool, code: unknown): Promise<Principal | null> {
  if (typeof code !== 'string' || !code) return null
  const row = (await pool.query(
    `DELETE FROM oidc_handoffs h USING memberships m
      WHERE h.code_hash = $1 AND h.expires_at > now() AND m.user_id = h.user_id AND m.org_id = h.org_id
      RETURNING h.user_id, h.org_id, m.role`, [sha(code)],
  )).rows[0]
  return row ? { userId: row.user_id, orgId: row.org_id, role: row.role, scopes: [], via: 'jwt' } : null
}

export const OIDC_BINDING_COOKIE = 'semaje_oidc'
export function readCookie(header: string | undefined, name: string): string | null {
  for (const part of (header || '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return null
}
