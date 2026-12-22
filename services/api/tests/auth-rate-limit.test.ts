// Gate test: sign-in is rate limited per client address and per email (password guessing).
// Limits are read when the middleware module loads, so env is set before a dynamic import.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let server: Server
let base = ''
before(async () => {
  Object.assign(process.env, {
    AUTH_ADAPTER: 'local-db', JWT_SECRET: 'rate-limit-test-signing-secret-0123456789abcdef',
    AUTH_RATE_LIMIT_POINTS: '5', AUTH_EMAIL_RATE_LIMIT_POINTS: '3', AUTH_RATE_LIMIT_WINDOW_S: '300',
    UPLOAD_TMP_DIR: mkdtempSync(join(tmpdir(), 'semaje-ratelimit-test-')),
  })
  const { _setPool } = await import('@semaje/db')
  _setPool({ query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) } as never)
  const { createApp } = await import('../src/app.ts')
  server = createServer(createApp({ enableJobs: false }))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(async () => { await new Promise<void>(r => server.close(() => r())) })

const login = (email: string) => fetch(`${base}/api/auth/token`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'guess-1234' }),
})

test('repeated guesses for one email are cut off after the per-email budget', async () => {
  const codes = []
  for (let i = 0; i < 4; i++) codes.push((await login('victim@example.com')).status)
  assert.deepEqual(codes, [401, 401, 401, 429])
})

test('spraying many emails from one address hits the per-address budget, with Retry-After', async () => {
  // 4 requests used above; the per-address budget is 5.
  const ok = await login('other1@example.com')
  assert.equal(ok.status, 401)
  const blocked = await login('other2@example.com')
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  assert.match(((await blocked.json()) as { error: string }).error, /Too many attempts/)
})
