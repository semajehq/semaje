// Single sign-on end to end against real Postgres and a fake OpenID provider served over HTTP that
// enforces client authentication, redirect_uri and PKCE like a real one (Keycloak/Authelia/Dex):
// start → provider → callback → hand-off → tokens, plus every refusal path.
// Uses its own throwaway database so "first account on the server" is exact.
//   TEST_DATABASE_URL=postgres://... npm run test:pg
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import jwt from 'jsonwebtoken'
import pg from 'pg'
import { _setPool } from '@semaje/db'

const URL_ = process.env.TEST_DATABASE_URL
const skip = URL_ ? false : 'TEST_DATABASE_URL not set'
const DB = `oidc_${Date.now()}`
let admin: pg.Client, pool: pg.Pool, api: Server, idp: Server, base = '', issuer = ''
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', use: 'sig', alg: 'RS256' }

// ── Fake provider ───────────────────────────────────────────────
type Pending = { nonce: string; challenge: string; redirectUri: string; user: IdUser }
type IdUser = { sub: string; email?: string; email_verified?: boolean; name?: string }
const codes = new Map<string, Pending>()
const tokenRequests: Array<{ auth: string | undefined; body: URLSearchParams }> = []
function startIdp(): Promise<void> {
  idp = createServer((req, res) => {
    const u = new URL(req.url!, issuer)
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (u.pathname === '/.well-known/openid-configuration') {
      return send(200, { issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/certs` })
    }
    if (u.pathname === '/certs') return send(200, { keys: [jwk] })
    if (u.pathname === '/token' && req.method === 'POST') {
      let raw = ''; req.on('data', c => { raw += c }); req.on('end', () => {
        const body = new URLSearchParams(raw)
        tokenRequests.push({ auth: req.headers.authorization, body })
        if (req.headers.authorization !== `Basic ${Buffer.from('semaje-web:client-secret').toString('base64')}`) return send(401, { error: 'invalid_client' })
        const p = codes.get(body.get('code') || '')
        codes.delete(body.get('code') || '')
        if (!p) return send(400, { error: 'invalid_grant' })
        if (body.get('redirect_uri') !== p.redirectUri) return send(400, { error: 'invalid_grant' })
        const verifier = body.get('code_verifier') || ''
        if (createHash('sha256').update(verifier).digest('base64url') !== p.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE' })
        const idToken = jwt.sign({ ...p.user, nonce: p.nonce }, privateKey, { algorithm: 'RS256', keyid: 'test-key', issuer, audience: 'semaje-web', expiresIn: 300 })
        send(200, { access_token: 'x', token_type: 'Bearer', id_token: idToken })
      })
      return
    }
    send(404, {})
  })
  return new Promise(r => idp.listen(0, '127.0.0.1', () => { issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`; r() }))
}
/** The user signs in at the provider: returns the callback URL the provider redirects to. */
function consent(authorizeUrl: string, user: IdUser): string {
  const u = new URL(authorizeUrl)
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  assert.match(u.searchParams.get('scope') || '', /\bopenid\b/)
  const code = randomBytes(12).toString('hex')
  codes.set(code, { nonce: u.searchParams.get('nonce')!, challenge: u.searchParams.get('code_challenge')!, redirectUri: u.searchParams.get('redirect_uri')!, user })
  const cb = new URL(u.searchParams.get('redirect_uri')!)
  cb.searchParams.set('code', code); cb.searchParams.set('state', u.searchParams.get('state')!)
  return cb.toString()
}

// ── Browser-ish helpers ─────────────────────────────────────────
async function start(returnTo = '/'): Promise<{ authorize: string; cookie: string }> {
  const r = await fetch(`${base}/api/auth/oidc/start?return=${encodeURIComponent(returnTo)}`, { redirect: 'manual' })
  assert.equal(r.status, 302, await r.text())
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0]
  assert.match(r.headers.get('set-cookie') || '', /HttpOnly; SameSite=Lax; Path=\/api\/auth\/oidc/)
  return { authorize: r.headers.get('location')!, cookie }
}
async function callback(url: string, cookie?: string): Promise<URLSearchParams> {
  const local = new URL(url); local.host = new URL(base).host
  const r = await fetch(local, { redirect: 'manual', headers: cookie ? { cookie } : {} })
  assert.equal(r.status, 302)
  const loc = new URL(r.headers.get('location')!)
  assert.equal(loc.pathname, '/login/callback')
  assert.equal(loc.search, '', 'nothing sensitive in the query string')
  return new URLSearchParams(loc.hash.slice(1))
}
async function signIn(user: IdUser, returnTo = '/') {
  const s = await start(returnTo)
  return callback(consent(s.authorize, user), s.cookie)
}
async function exchange(handoff: string) {
  const r = await fetch(`${base}/api/auth/oidc/exchange`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handoff }) })
  return { status: r.status, body: await r.json() as any }
}
const me = async (token: string) => (await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json() as any).principal

before(async () => {
  if (!URL_) return
  admin = new pg.Client({ connectionString: URL_ }); await admin.connect()
  await admin.query(`CREATE DATABASE ${DB}`)
  const dbUrl = (() => { const u = new URL(URL_); u.pathname = `/${DB}`; return u.toString() })()
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 })
  const dir = join(import.meta.dirname, '..', '..', '..', 'migrations')
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(join(dir, f), 'utf8'))
  await startIdp()
  const port = await new Promise<number>(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)) }) })
  base = `http://127.0.0.1:${port}`
  Object.assign(process.env, {
    AUTH_ADAPTER: 'local-db', JWT_SECRET: 'oidc-pg-test-signing-secret-0123456789abcdef', STORAGE_ADAPTER: 'memory',
    UPLOAD_TMP_DIR: mkdtempSync(join(tmpdir(), 'semaje-oidc-pg-')),
    AUTH_RATE_LIMIT_POINTS: '100000', AUTH_EMAIL_RATE_LIMIT_POINTS: '100000', RATE_LIMIT_POINTS: '100000',
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'semaje-web', OIDC_CLIENT_SECRET: 'client-secret',
    OIDC_REDIRECT_URI: `${base}/api/auth/oidc/callback`, OIDC_DISPLAY_NAME: 'Test IdP',
  })
  delete process.env.OIDC_LINK_EXISTING_EMAIL; delete process.env.OIDC_AUTO_JOIN_ROLE; delete process.env.OIDC_ALLOWED_DOMAINS
  _setPool(pool)
  const { createApp } = await import('../src/app.ts')
  api = createServer(createApp({ enableJobs: false }))
  await new Promise<void>(r => api.listen(port, '127.0.0.1', () => r()))
})
after(async () => {
  if (!URL_) return
  await new Promise<void>(r => api.close(() => r())); idp.closeAllConnections(); idp.close()
  _setPool(null); await pool.end()
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end()
})

const S: Record<string, string> = {}
const count = async (sql: string, args: unknown[] = []) => Number((await pool.query(sql, args)).rows[0].n)

test('the login page can ask whether single sign-on is on, without signing in', { skip }, async () => {
  const r = await (await fetch(`${base}/api/auth/oidc/config`)).json() as any
  assert.deepEqual(r, { enabled: true, displayName: 'Test IdP', passwordLogin: true })
})

test('first person on an empty server signs in with SSO and becomes the owner; tokens arrive by single-use hand-off', { skip }, async () => {
  const back = await signIn({ sub: 'ada-sub', email: 'Ada@Example.test', email_verified: true, name: 'Ada' }, '/library')
  assert.equal(back.get('return'), '/library')
  assert.ok(back.get('handoff'))
  const tokens = await exchange(back.get('handoff')!)
  assert.equal(tokens.status, 200)
  assert.equal(tokens.body.user.email, 'ada@example.test')
  const p = await me(tokens.body.accessToken)
  assert.equal(p.role, 'owner')
  S.ada = tokens.body.accessToken; S.adaOrg = p.orgId
  assert.equal((await exchange(back.get('handoff')!)).status, 401, 'the hand-off code works once')
  // The PKCE verifier and client secret went to the token endpoint, never the browser.
  const last = tokenRequests.at(-1)!
  assert.ok(last.body.get('code_verifier'))
  assert.equal(last.body.get('client_secret'), null, 'client secret is sent as HTTP Basic, not in the body')
  // Signing in again finds the same account by (issuer, subject), even if the email changed.
  const again = await exchange((await signIn({ sub: 'ada-sub', email: 'ada.new@example.test', email_verified: true }))!.get('handoff')!)
  assert.equal((await me(again.body.accessToken)).userId, p.userId)
  assert.equal(await count(`SELECT count(*) n FROM users`), 1)
})

test('a callback replayed, or finished in a different browser, is refused', { skip }, async () => {
  const s = await start()
  const cb = consent(s.authorize, { sub: 'ada-sub', email: 'ada@example.test', email_verified: true })
  const other = await callback(cb, 'semaje_oidc=someone-elses-browser')
  assert.match(other.get('error') || '', /different browser/)
  const s2 = await start()
  const cb2 = consent(s2.authorize, { sub: 'ada-sub', email: 'ada@example.test', email_verified: true })
  assert.ok((await callback(cb2, s2.cookie)).get('handoff'))
  assert.match((await callback(cb2, s2.cookie)).get('error') || '', /expired or was already used/)
  const missing = await callback(consent((await start()).authorize, { sub: 'x' }), undefined)
  assert.match(missing.get('error') || '', /different browser/)
})

test('invited people join the inviting workspace with the invited role; strangers and unverified emails are refused', { skip }, async () => {
  const inv = await fetch(`${base}/api/admin/invites`, { method: 'POST', headers: { authorization: `Bearer ${S.ada}`, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bob@example.test', role: 'member' }) })
  assert.equal(inv.status, 201)
  const bob = await exchange((await signIn({ sub: 'bob-sub', email: 'bob@example.test', email_verified: true }))!.get('handoff')!)
  const bp = await me(bob.body.accessToken)
  assert.deepEqual([bp.orgId, bp.role], [S.adaOrg, 'member'])
  const users = await count(`SELECT count(*) n FROM users`)
  const stranger = await signIn({ sub: 'eve-sub', email: 'eve@example.test', email_verified: true })
  assert.match(stranger.get('error') || '', /no workspace on this server has invited you/)
  const unverified = await signIn({ sub: 'mal-sub', email: 'bob2@example.test', email_verified: false })
  assert.match(unverified.get('error') || '', /did not confirm your email/)
  assert.equal(await count(`SELECT count(*) n FROM users`), users, 'refused sign-ins create nothing')
  assert.equal(await count(`SELECT count(*) n FROM user_identities WHERE subject IN ('eve-sub','mal-sub')`), 0)
})

test('an existing password account is not taken over by email unless the operator allows linking', { skip }, async () => {
  const hash = (await import('bcryptjs')).default.hashSync('pw-123456789', 10)
  const carol = (await pool.query(`INSERT INTO users (email, password_hash) VALUES ('carol@example.test', $1) RETURNING id`, [hash])).rows[0].id
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'viewer')`, [carol, S.adaOrg])
  const refused = await signIn({ sub: 'carol-sub', email: 'carol@example.test', email_verified: true })
  assert.match(refused.get('error') || '', /already has a Semaje account/)
  process.env.OIDC_LINK_EXISTING_EMAIL = 'true'
  try {
    const linked = await exchange((await signIn({ sub: 'carol-sub', email: 'carol@example.test', email_verified: true }))!.get('handoff')!)
    assert.equal((await me(linked.body.accessToken)).userId, carol)
  } finally { delete process.env.OIDC_LINK_EXISTING_EMAIL }
})

test('domain auto-join gives only the configured role, only to allowed domains', { skip }, async () => {
  Object.assign(process.env, { OIDC_AUTO_JOIN_ROLE: 'viewer', OIDC_ALLOWED_DOMAINS: 'corp.test' })
  try {
    const dan = await exchange((await signIn({ sub: 'dan-sub', email: 'dan@corp.test', email_verified: true }))!.get('handoff')!)
    assert.equal((await me(dan.body.accessToken)).role, 'viewer')
    assert.match((await signIn({ sub: 'x-sub', email: 'x@elsewhere.test', email_verified: true })).get('error') || '', /no workspace/)
  } finally { delete process.env.OIDC_AUTO_JOIN_ROLE; delete process.env.OIDC_ALLOWED_DOMAINS }
})

test('unsafe return paths fall back to /, provider errors are shown plainly, a removed member cannot redeem a hand-off', { skip }, async () => {
  assert.equal((await signIn({ sub: 'ada-sub', email: 'ada@example.test', email_verified: true }, 'https://evil.test/')).get('return'), '/')
  const s = await start()
  const cancelled = new URL(`${base}/api/auth/oidc/callback`); cancelled.searchParams.set('error', 'access_denied'); cancelled.searchParams.set('state', new URL(s.authorize).searchParams.get('state')!)
  assert.match((await callback(cancelled.toString(), s.cookie)).get('error') || '', /Sign-in was cancelled/)
  const back = await signIn({ sub: 'bob-sub', email: 'bob@example.test', email_verified: true })
  await pool.query(`DELETE FROM memberships WHERE user_id = (SELECT user_id FROM user_identities WHERE subject = 'bob-sub')`)
  assert.equal((await exchange(back.get('handoff')!)).status, 401)
})

test('SSO users count as accounts: open registration stays closed; AUTH_ADAPTER=oidc turns password sign-in off', { skip }, async () => {
  await pool.query(`DELETE FROM users WHERE password_hash IS NOT NULL`)
  const reg = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'new@example.test', password: 'pw-123456789' }) })
  assert.equal(reg.status, 403)
  process.env.AUTH_ADAPTER = 'oidc'
  try {
    const login = await fetch(`${base}/api/auth/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ada@example.test', password: 'x'.repeat(12) }) })
    assert.equal(login.status, 403)
    assert.equal((await login.json() as any).code, 'sso_only')
    assert.equal(((await (await fetch(`${base}/api/auth/oidc/config`)).json()) as any).passwordLogin, false)
  } finally { process.env.AUTH_ADAPTER = 'local-db' }
})
