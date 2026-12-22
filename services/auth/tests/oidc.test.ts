// Gate tests for OpenID Connect sign-in (no database): configuration, discovery and ID-token checks
// against a fake provider that signs with real RSA keys, plus invite token signing.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createHash } from 'node:crypto'
import jwt from 'jsonwebtoken'
import {
  _clearOidcCaches, discover, inviteToken, oidcSettings, safeReturnTo, verifyIdToken, verifyInviteToken,
} from '../src/oidc.ts'

const ISSUER = 'https://id.example.test/realms/semaje'
const env = { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: 'semaje-web', OIDC_CLIENT_SECRET: 's3cret', OIDC_REDIRECT_URI: 'https://semaje.example.test/api/auth/oidc/callback' }
const settings = oidcSettings(env)

const rsa = (kid: string) => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}
let keys = [rsa('k1')]
let discoveryDoc: Record<string, unknown>
const fakeFetch = async (url: string) => {
  if (url.endsWith('/.well-known/openid-configuration')) return new Response(JSON.stringify(discoveryDoc))
  if (url.endsWith('/certs')) return new Response(JSON.stringify({ keys: keys.map(k => k.jwk) }))
  return new Response('{}', { status: 404 })
}
beforeEach(() => {
  _clearOidcCaches()
  keys = [rsa('k1')]
  discoveryDoc = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/certs` }
})
const sign = (claims: Record<string, unknown>, opts: jwt.SignOptions = {}, key = keys[0]) => {
  const options = { algorithm: 'RS256', keyid: key.kid, issuer: ISSUER, audience: 'semaje-web', expiresIn: 300, ...opts } as Record<string, unknown>
  for (const k of Object.keys(options)) if (options[k] === undefined) delete options[k] // "undefined" means "leave it out"
  const payload = { sub: 'user-123', nonce: 'n-1', email: 'ada@example.test', email_verified: true, ...claims } as Record<string, unknown>
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k]
  return jwt.sign(payload, key.privateKey, options as jwt.SignOptions)
}

test('settings: complete https config is enabled; partial, http or bad values are reported, not half-enabled', () => {
  assert.equal(settings.enabled, true)
  assert.equal(settings.webAppUrl, 'https://semaje.example.test')
  assert.equal(oidcSettings({}).enabled, false)
  assert.deepEqual(oidcSettings({}).problems, [], 'not configured is not a problem')
  const partial = oidcSettings({ OIDC_ISSUER: ISSUER })
  assert.equal(partial.enabled, false)
  assert.ok(partial.problems.some(p => /OIDC_CLIENT_ID/.test(p)))
  assert.match(oidcSettings({ ...env, OIDC_ISSUER: 'http://id.example.test' }).problems.join(), /must use https/)
  assert.equal(oidcSettings({ ...env, OIDC_ISSUER: 'http://127.0.0.1:8080/realms/x', OIDC_REDIRECT_URI: 'http://localhost:3001/cb' }).enabled, true, 'http on loopback for development')
  assert.match(oidcSettings({ ...env, OIDC_AUTO_JOIN_ROLE: 'admin' }).problems.join(), /viewer or member/)
  assert.match(oidcSettings({ ...env, OIDC_AUTO_JOIN_ROLE: 'member' }).problems.join(), /OIDC_ALLOWED_DOMAINS/)
  assert.deepEqual(oidcSettings({ ...env, OIDC_AUTO_JOIN_ROLE: 'member', OIDC_ALLOWED_DOMAINS: '@Example.test, corp.test' }).allowedDomains, ['example.test', 'corp.test'])
})

test('return path: only same-site paths; full URLs and //host are refused (open redirect)', () => {
  assert.equal(safeReturnTo('/library?q=1'), '/library?q=1')
  for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)', '', null, 42, '/a b']) assert.equal(safeReturnTo(bad), '/', String(bad))
})

test('discovery: issuer must match exactly and endpoints must be https', async () => {
  assert.equal((await discover(settings, fakeFetch)).token_endpoint, `${ISSUER}/token`)
  _clearOidcCaches(); discoveryDoc.issuer = 'https://id.example.test/realms/other'
  await assert.rejects(() => discover(settings, fakeFetch), /different issuer/)
  _clearOidcCaches(); discoveryDoc.issuer = ISSUER; discoveryDoc.token_endpoint = 'http://id.example.test/token'
  await assert.rejects(() => discover(settings, fakeFetch), /not https/)
  _clearOidcCaches()
  await assert.rejects(() => discover(settings, async () => { throw new Error('ECONNREFUSED') }), /Can't reach the sign-in provider/)
})

test('ID token: a correctly signed token for this client and nonce is accepted', async () => {
  const d = await discover(settings, fakeFetch)
  const claims = await verifyIdToken(sign({}), settings, d, 'n-1', fakeFetch)
  assert.equal(claims.sub, 'user-123')
  assert.equal(claims.email_verified, true)
})

test('ID token: wrong issuer, audience, expiry, nonce, azp, or missing exp/sub are rejected', async () => {
  const d = await discover(settings, fakeFetch)
  const bad: Array<[string, string]> = [
    [sign({}, { issuer: 'https://evil.test' }), 'jwt issuer invalid'],
    [sign({}, { audience: 'other-app' }), 'jwt audience invalid'],
    [sign({ exp: Math.floor(Date.now() / 1000) - 3600 }, { expiresIn: undefined }), 'jwt expired'],
    [sign({ nonce: 'n-2' }), 'nonce mismatch'],
    [sign({}, { audience: ['semaje-web', 'other'] }), 'another application'],
    [sign({ sub: undefined }), 'no subject'],
  ]
  for (const [token, msg] of bad) await assert.rejects(() => verifyIdToken(token, settings, d, 'n-1', fakeFetch), new RegExp(msg), msg)
  await assert.rejects(() => verifyIdToken(sign({}, { expiresIn: undefined }), settings, d, 'n-1', fakeFetch), /no expiry/)
})

test('ID token: alg=none, HS256 signed with the public key, and a key the provider does not publish are rejected', async () => {
  const d = await discover(settings, fakeFetch)
  const payload = { sub: 'user-123', nonce: 'n-1', iss: ISSUER, aud: 'semaje-web', exp: Math.floor(Date.now() / 1000) + 300 }
  const none = `${Buffer.from(JSON.stringify({ alg: 'none', kid: 'k1' })).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.`
  await assert.rejects(() => verifyIdToken(none, settings, d, 'n-1', fakeFetch), /rejected/)
  const confused = jwt.sign(payload, keys[0].publicPem, { algorithm: 'HS256', keyid: 'k1' })
  await assert.rejects(() => verifyIdToken(confused, settings, d, 'n-1', fakeFetch), /rejected/)
  const stranger = rsa('k9')
  await assert.rejects(() => verifyIdToken(sign({}, {}, stranger), settings, d, 'n-1', fakeFetch), /key the provider does not publish/)
})

test('ID token: symmetric keys in the JWKS are ignored; key rotation is picked up once', async () => {
  const d = await discover(settings, fakeFetch)
  await verifyIdToken(sign({}), settings, d, 'n-1', fakeFetch) // caches k1
  const rotated = rsa('k2'); keys = [rotated, ...keys]
  assert.equal((await verifyIdToken(sign({}, {}, rotated), settings, d, 'n-1', fakeFetch)).sub, 'user-123')
  _clearOidcCaches()
  const secret = 'shared-secret-value-shared-secret-value'
  keys = [{ kid: 'oct1', jwk: { kty: 'oct', k: Buffer.from(secret).toString('base64url'), kid: 'oct1' } } as never]
  const hs = jwt.sign({ sub: 'x', nonce: 'n-1' }, secret, { algorithm: 'HS256', keyid: 'oct1', issuer: ISSUER, audience: 'semaje-web', expiresIn: 60 })
  const d2 = await discover(settings, fakeFetch)
  await assert.rejects(() => verifyIdToken(hs, settings, d2, 'n-1', fakeFetch), /does not publish/)
})

test('invites: HMAC-signed, tamper-evident, expiring; outstanding old-format links still verify', () => {
  const invite = { email: 'a@example.test', orgId: 'org', role: 'member' as const, expiresAt: 20_000 }
  const token = inviteToken(invite, 'secret')
  assert.deepEqual(verifyInviteToken(token, 'secret', 10_000), invite)
  assert.equal(verifyInviteToken(token, 'wrong', 10_000), null)
  assert.equal(verifyInviteToken(token, 'secret', 30_000), null, 'expired')
  const [body, sig] = token.split('.')
  const forged = Buffer.from(JSON.stringify({ ...invite, role: 'owner' })).toString('base64url')
  assert.equal(verifyInviteToken(`${forged}.${sig}`, 'secret', 10_000), null, 'role cannot be edited')
  assert.equal(verifyInviteToken(`${body}.${sig}.x`, 'secret', 10_000), null)
  assert.equal(verifyInviteToken('not-a-token', 'secret', 10_000), null)
  const legacy = `${body}.${createHash('sha256').update(`${body}.secret`).digest('base64url')}`
  assert.deepEqual(verifyInviteToken(legacy, 'secret', 10_000), invite, 'pre-2026-12-22 invite links keep working until they expire')
})
