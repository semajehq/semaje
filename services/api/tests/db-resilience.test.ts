// Gate tests: a database restart must not kill the process, and readiness must tell the truth.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPool, closePool, _setPool, connectTimeoutMs } from '@semaje/db'

test('the shared pool listens for idle-client errors, so a Postgres restart is not an uncaught exception', async () => {
  _setPool(null)
  process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:9/none'
  const pool = getPool()
  assert.ok(pool.listenerCount('error') >= 1)
  // Emitting 'error' on an EventEmitter with no listener throws; with ours it must not.
  assert.doesNotThrow(() => pool.emit('error', new Error('terminating connection due to administrator command'), {} as never))
  await closePool()
})

test('new connections time out instead of waiting forever (pg default is 0 = no limit)', () => {
  assert.equal(connectTimeoutMs({}), 5000)
  assert.equal(connectTimeoutMs({ PG_CONNECT_TIMEOUT_MS: '1500' }), 1500)
  assert.equal(connectTimeoutMs({ PG_CONNECT_TIMEOUT_MS: '0' }), 5000, 'zero would mean "hang forever"; not allowed')
  _setPool(null)
  const pool = getPool() as unknown as { options: { connectionTimeoutMillis: number } }
  assert.equal(pool.options.connectionTimeoutMillis, 5000)
  return closePool()
})

test('/api/ready is 503 and /api/health reports database.reachable=false when the database is down', async () => {
  process.env.UPLOAD_TMP_DIR = mkdtempSync(join(tmpdir(), 'semaje-ready-test-'))
  process.env.STT_URL = 'http://127.0.0.1:9'; process.env.TTS_URL = 'http://127.0.0.1:9'
  let up = false
  _setPool({ query: async () => { if (!up) throw new Error('connect ECONNREFUSED'); return { rows: [{ '?column?': 1 }] } } })
  const { createApp } = await import('../src/app.ts')
  const server = createServer(createApp({ enableJobs: false }))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const ready = await fetch(`${base}/api/ready`)
    assert.equal(ready.status, 503)
    assert.deepEqual(await ready.json(), { ready: false, database: { reachable: false } })
    const health = await fetch(`${base}/api/health`)
    assert.equal(health.status, 200, 'liveness stays up: restarting the API does not fix the database')
    assert.equal(((await health.json()) as { database: { reachable: boolean } }).database.reachable, false)
    up = true
    assert.equal((await fetch(`${base}/api/ready`)).status, 200)
  } finally {
    await new Promise<void>(r => server.close(() => r()))
    _setPool(null)
  }
})

test('unexpected 500s do not send internal error text (paths, sockets, SQL) to the client', async () => {
  process.env.UPLOAD_TMP_DIR = mkdtempSync(join(tmpdir(), 'semaje-500-test-'))
  _setPool({ query: async () => { throw new Error("connect ENOENT /secret/run/.s.PGSQL.5432") } })
  const { createApp } = await import('../src/app.ts')
  const server = createServer(createApp({ enableJobs: false }))
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const res = await fetch(`${base}/api/transcripts`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string; requestId: string }
    assert.doesNotMatch(body.error, /ENOENT|secret|PGSQL/)
    assert.equal(body.requestId, res.headers.get('x-request-id'))
    assert.ok(body.error.includes(body.requestId), 'the message quotes the reference')
  } finally {
    await new Promise<void>(r => server.close(() => r()))
    _setPool(null)
  }
})
