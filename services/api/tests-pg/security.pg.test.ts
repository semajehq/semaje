// Security proof against real Postgres, through the real HTTP API (local-db auth):
// closed registration, invite takeover, workspace isolation on every resource route, role limits,
// and that demotion/removal end access immediately (tokens and API keys).
//   TEST_DATABASE_URL=postgres://... npm run test:pg
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import pg from 'pg'
import { _setPool } from '@semaje/db'
import { _setStorage, type StorageAdapter } from '../../storage/src/index.ts'

const URL = process.env.TEST_DATABASE_URL
const skip = URL ? false : 'TEST_DATABASE_URL not set'

let pool: pg.Pool
let server: Server
let base = ''
const files = new Map<string, Buffer>()
const memory: StorageAdapter = {
  name: 'memory',
  async put(k, d) { files.set(k, d) }, async get(k) { return files.get(k)! },
  async delete(k) { files.delete(k) }, async exists(k) { return files.has(k) }, async presignUpload() { return null },
}
const stamp = Date.now()
const email = (who: string) => `${who}-${stamp}@example.com`
const PASSWORD = 'correct horse battery staple'

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = text }
  return { status: res.status, body: json }
}

before(async () => {
  if (!URL) return
  Object.assign(process.env, {
    AUTH_ADAPTER: 'local-db', JWT_SECRET: 'security-pg-test-signing-secret-0123456789abcdef',
    STORAGE_ADAPTER: 'memory', UPLOAD_TMP_DIR: mkdtempSync(join(tmpdir(), 'semaje-security-pg-')),
    // This file makes many sign-ins from one address; the limiter itself has its own gate test.
    AUTH_RATE_LIMIT_POINTS: '100000', AUTH_EMAIL_RATE_LIMIT_POINTS: '100000', RATE_LIMIT_POINTS: '100000',
  })
  delete process.env.ALLOW_PUBLIC_REGISTRATION
  pool = new pg.Pool({ connectionString: URL, max: 10 })
  const dir = join(import.meta.dirname, '..', '..', '..', 'migrations')
  if (!(await pool.query(`SELECT to_regclass('public.orgs') AS t`)).rows[0].t) {
    for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(join(dir, f), 'utf8'))
  }
  _setPool(pool); _setStorage(memory)
  const { createApp } = await import('../src/app.ts')
  server = createServer(createApp({ enableJobs: false }))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(async () => {
  if (!URL) return
  await new Promise<void>(r => server.close(() => r()))
  _setPool(null); await pool.end()
})

const S: Record<string, any> = {}

test('registration is closed except for the very first account, even under a concurrent rush', { skip }, async (t) => {
  const existing = (await pool.query(`SELECT count(*)::int n FROM users WHERE password_hash IS NOT NULL`)).rows[0].n
  if (existing) { t.skip('database already has password accounts; the first-account rule needs a fresh one'); return }
  const rush = await Promise.all([0, 1, 2, 3, 4].map(i =>
    call('POST', '/api/auth/register', undefined, { email: email(`first${i}`), password: PASSWORD, displayName: `First ${i}` })))
  const won = rush.filter(r => r.status === 201)
  assert.equal(won.length, 1, `exactly one first account: ${rush.map(r => r.status)}`)
  assert.ok(rush.filter(r => r.status === 403).every(r => /Registration is closed/.test(r.body.error)))
  S.ownerA = won[0].body.accessToken
  S.ownerAEmail = rush.indexOf(won[0])
  assert.equal((await call('POST', '/api/auth/register', undefined, { email: email('late'), password: PASSWORD })).status, 403)
  process.env.ALLOW_PUBLIC_REGISTRATION = 'true'
  const b = await call('POST', '/api/auth/register', undefined, { email: email('ownerb'), password: PASSWORD, displayName: 'Owner B' })
  delete process.env.ALLOW_PUBLIC_REGISTRATION
  assert.equal(b.status, 201, 'operator opt-in allows sign-up')
  S.ownerB = b.body.accessToken
})

test('invites: new users join with the invited role; an existing account cannot be taken over', { skip }, async () => {
  assert.ok(S.ownerA && S.ownerB, 'previous test set up both owners')
  for (const [who, role] of [['viewer', 'viewer'], ['member', 'member']] as const) {
    const inv = await call('POST', '/api/admin/invites', S.ownerA, { email: email(who), role })
    assert.equal(inv.status, 201)
    const acc = await call('POST', '/api/auth/invites/accept', undefined, { token: inv.body.token, password: PASSWORD })
    assert.equal(acc.status, 201)
    assert.equal(acc.body.principal.role, role)
    S[who] = acc.body.accessToken; S[`${who}Refresh`] = acc.body.refreshToken; S[`${who}Id`] = acc.body.principal.userId
  }
  // Owner B invites owner A's email and tries to accept it: B holds the token, not A's password.
  const aEmail = email(`first${S.ownerAEmail}`)
  const inv = await call('POST', '/api/admin/invites', S.ownerB, { email: aEmail, role: 'admin' })
  assert.equal(inv.status, 201)
  const takeover = await call('POST', '/api/auth/invites/accept', undefined, { token: inv.body.token, password: 'attacker-chosen-password' })
  assert.equal(takeover.status, 403, 'existing account needs its own password')
  assert.ok(!takeover.body.accessToken)
  const aId = (await pool.query(`SELECT id FROM users WHERE email = $1`, [aEmail])).rows[0].id
  const bOrg = (await call('GET', '/api/me', S.ownerB)).body.principal.orgId
  assert.equal((await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND org_id = $2`, [aId, bOrg])).rowCount, 0)
  // Old password still works: nothing about the account changed.
  assert.equal((await call('POST', '/api/auth/token', undefined, { email: aEmail, password: PASSWORD })).status, 200)
})

test('workspace isolation: no route lets workspace A read, change, share or delete workspace B data', { skip }, async () => {
  const tb = await call('POST', '/api/transcripts', S.ownerB, { title: `B secret ${stamp}`, text: `zebracorn-${stamp} confidential`, source: 'upload' })
  assert.equal(tb.status, 201)
  const id = tb.body.transcript?.id || tb.body.id
  assert.ok(id, JSON.stringify(tb.body))
  const gl = await call('POST', '/api/glossary', S.ownerB, { term: 'zebracorn', replacement: 'Zebracorn' })
  const col = await call('POST', '/api/collections', S.ownerB, { name: `B collection ${stamp}` })
  const glId = gl.body.term?.id || gl.body.id, colId = col.body.collection?.id || col.body.id
  const probes: Array<[string, string, unknown?]> = [
    ['GET', `/api/transcripts/${id}`], ['PATCH', `/api/transcripts/${id}`, { title: 'pwned' }],
    ['GET', `/api/transcripts/${id}/revisions`], ['GET', `/api/transcripts/${id}/audio`],
    ['GET', `/api/transcripts/${id}/export/txt`], ['POST', `/api/transcripts/${id}/shares`, {}],
    ['POST', `/api/transcripts/${id}/actions`, { task: 'exfiltrate' }], ['POST', `/api/transcripts/${id}/speakers/A`, { name: 'x' }],
    ['POST', `/api/search/index/${id}`], ['DELETE', `/api/transcripts/${id}`],
    ['DELETE', `/api/glossary/${glId}`], ['DELETE', `/api/collections/${colId}`],
  ]
  for (const [method, path, body] of probes) {
    const r = await call(method, path, S.ownerA, body)
    // Exactly 404: same as a missing object, and proves the ownership check ran (a 400 would only mean bad input).
    assert.equal(r.status, 404, `${method} ${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`)
  }
  const list = await call('GET', '/api/transcripts', S.ownerA)
  assert.ok(!JSON.stringify(list.body).includes(`zebracorn-${stamp}`))
  const search = await call('GET', `/api/search?q=zebracorn-${stamp}`, S.ownerA)
  assert.ok(!JSON.stringify(search.body).includes(`zebracorn-${stamp}`), 'search never crosses workspaces')
  // B's rows are intact.
  const row = (await pool.query(`SELECT title FROM transcripts WHERE id = $1`, [id])).rows[0]
  assert.equal(row?.title, `B secret ${stamp}`)
  if (glId) assert.equal((await pool.query(`SELECT 1 FROM glossary_terms WHERE id = $1`, [glId]).catch(() => ({ rowCount: 1 }))).rowCount, 1)
  if (colId) assert.equal((await pool.query(`SELECT 1 FROM collections WHERE id = $1`, [colId]).catch(() => ({ rowCount: 1 }))).rowCount, 1)
  S.bTranscript = id
})

test('roles: a viewer reads and exports but cannot upload, edit, share, delete or administer', { skip }, async () => {
  const own = await call('POST', '/api/transcripts', S.ownerA, { title: 'A doc', text: 'hello world', source: 'upload' })
  const id = own.body.transcript?.id || own.body.id
  assert.equal((await call('GET', `/api/transcripts/${id}`, S.viewer)).status, 200)
  assert.equal((await call('GET', `/api/transcripts/${id}/export/txt`, S.viewer)).status, 200)
  for (const [method, path, body] of [
    ['POST', '/api/transcripts', { title: 'v', text: 'v', source: 'upload' }],
    ['PATCH', `/api/transcripts/${id}`, { title: 'viewer edit' }],
    ['POST', `/api/transcripts/${id}/shares`, {}],
    ['DELETE', `/api/transcripts/${id}`],
    ['POST', '/api/glossary', { term: 'a', replacement: 'b' }],
    ['GET', '/api/admin/security'], ['GET', '/api/api-keys'],
  ] as Array<[string, string, unknown?]>) {
    const r = await call(method, path, S.viewer, body)
    assert.equal(r.status, 403, `viewer ${method} ${path} -> ${r.status}`)
  }
  assert.equal((await call('POST', '/api/transcripts', S.member, { title: 'm', text: 'm', source: 'upload' })).status, 201)
  assert.equal((await call('GET', '/api/admin/security', S.member)).status, 403)
  assert.equal((await pool.query(`SELECT title FROM transcripts WHERE id = $1`, [id])).rows[0].title, 'A doc')
  S.aTranscript = id
})

test('demotion and removal end access immediately: sessions, refresh tokens and API keys', { skip }, async () => {
  // Promote member to admin; the admin creates an API key.
  assert.equal((await call('PATCH', `/api/admin/members/${S.memberId}`, S.ownerA, { role: 'admin' })).status, 200)
  const key = await call('POST', '/api/api-keys', S.member, { name: 'member key', scopes: ['read', 'write'] })
  assert.equal(key.status, 201, JSON.stringify(key.body))
  assert.equal((await call('GET', '/api/transcripts', key.body.token)).status, 200)
  // Demote to viewer: the same, unexpired session token can no longer write.
  assert.equal((await call('PATCH', `/api/admin/members/${S.memberId}`, S.ownerA, { role: 'viewer' })).status, 200)
  assert.equal((await call('POST', '/api/transcripts', S.member, { title: 'x', text: 'x', source: 'upload' })).status, 403)
  // The API key follows its owner's current role too.
  assert.equal((await call('POST', '/api/transcripts', key.body.token, { title: 'x', text: 'x', source: 'upload' })).status, 403)
  // Remove: session, refresh and API key all stop.
  const removed = await call('DELETE', `/api/admin/members/${S.memberId}`, S.ownerA)
  assert.equal(removed.status, 200)
  assert.equal(removed.body.apiKeysRevoked, 1)
  assert.equal((await call('GET', '/api/transcripts', S.member)).status, 401)
  assert.equal((await call('POST', '/api/auth/refresh', undefined, { refreshToken: S.memberRefresh })).status, 401)
  assert.equal((await call('GET', '/api/transcripts', key.body.token)).status, 401)
  const audit = (await pool.query(`SELECT action FROM audit_events WHERE target_id = $1 ORDER BY created_at`, [S.memberId])).rows.map(r => r.action)
  assert.ok(audit.includes('member.removed'), audit.join(','))
})

test('the last owner cannot be removed or demoted; non-owners cannot remove anyone', { skip }, async () => {
  const me = (await call('GET', '/api/me', S.ownerA)).body.principal
  assert.equal((await call('DELETE', `/api/admin/members/${me.userId}`, S.ownerA)).status, 409)
  assert.equal((await call('PATCH', `/api/admin/members/${me.userId}`, S.ownerA, { role: 'admin' })).status, 409)
  assert.equal((await call('DELETE', `/api/admin/members/${me.userId}`, S.viewer)).status, 403)
})

test('tokens are rejected when forged with a placeholder secret, and when the signing key differs', { skip }, async () => {
  const jwt = (await import('jsonwebtoken')).default
  const me = (await call('GET', '/api/me', S.ownerA)).body.principal
  const forged = jwt.sign({ sub: me.userId, org: me.orgId, role: 'owner', scopes: [], typ: 'access' }, 'change-me-in-production')
  assert.equal((await call('GET', '/api/transcripts', forged)).status, 401)
})
