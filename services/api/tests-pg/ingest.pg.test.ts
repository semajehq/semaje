// Real-Postgres lane for POST /api/ingest persistence edges: refused jobs must not leave
// orphan audio, a queue outage must not turn a committed job into an error, and an
// idempotency race must produce one job and discard the losing upload.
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
let orgId = ''
const stored = new Map<string, Buffer>()
const storage: StorageAdapter = {
  name: 'memory',
  async put(key, data) { stored.set(key, data) },
  async get(key) { const v = stored.get(key); if (!v) throw new Error('missing'); return v },
  async delete(key) { stored.delete(key) },
  async exists(key) { return stored.has(key) },
  async presignUpload() { return null },
}

before(async () => {
  if (!URL) return
  pool = new pg.Pool({ connectionString: URL, max: 10 })
  const dir = join(import.meta.dirname, '..', '..', '..', 'migrations')
  const migrated = (await pool.query(`SELECT to_regclass('public.orgs') AS t`)).rows[0].t
  if (!migrated) for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(join(dir, f), 'utf8'))
  _setPool(pool as never)
  _setStorage(storage)
  // The queue is unreachable for the whole file: proves ingest still answers with the committed job.
  process.env.DATABASE_URL = 'postgres://nobody@127.0.0.1:1/none'
  process.env.AUTH_ADAPTER = 'single-user'
  // getStorage() returns the injected adapter only when the configured name matches it.
  process.env.STORAGE_ADAPTER = 'memory'
  process.env.UPLOAD_TMP_DIR = mkdtempSync(join(tmpdir(), 'semaje-ingest-pg-'))
  const { createApp } = await import('../src/app.ts')
  server = createServer(createApp({ enableJobs: true }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // single-user mode acts as the oldest org; make sure one exists.
  const oldest = await pool.query(`SELECT id FROM orgs ORDER BY created_at LIMIT 1`)
  orgId = oldest.rows[0]?.id ?? (await pool.query(`INSERT INTO orgs (name) VALUES ('ingest') RETURNING id`)).rows[0].id
})
after(async () => {
  if (!URL) return
  _setStorage(null)
  await new Promise(resolve => server.close(resolve))
  await pool.end()
})

const counts = async () => ({
  blobs: (await pool.query(`SELECT count(*)::int n FROM audio_blobs WHERE org_id = $1`, [orgId])).rows[0].n as number,
  jobs: (await pool.query(`SELECT count(*)::int n FROM jobs WHERE org_id = $1`, [orgId])).rows[0].n as number,
  stored: stored.size,
})

function ingest(fields: Record<string, string> = {}) {
  const form = new FormData()
  form.append('audio', new Blob([Buffer.alloc(1024)], { type: 'audio/wav' }), 'clip.wav')
  form.append('task', 'transcription')
  form.append('source', 'upload')
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  return fetch(`${base}/api/ingest`, { method: 'POST', body: form })
}

test('the test really uses the in-memory store (never the repo filesystem)', { skip }, async () => {
  const { getStorage } = await import('../../storage/src/index.ts')
  assert.equal((await getStorage()).name, 'memory')
})

test('queue unavailable: the committed job is returned as queued, not a 500', { skip }, async () => {
  const before = await counts()
  const res = await ingest({ title: 'deferred' })
  assert.equal(res.status, 202)
  const body = await res.json() as any
  assert.equal(body.job.status, 'queued')
  const after = await counts()
  assert.equal(after.jobs, before.jobs + 1)
  assert.equal(after.blobs, before.blobs + 1)
  assert.equal(after.stored, before.stored + 1)
})

test('job refused at capacity (429): the upload it stored is removed, row and file', { skip }, async () => {
  const active = (await pool.query(`SELECT count(*)::int n FROM jobs WHERE org_id = $1 AND status IN ('queued','running')`, [orgId])).rows[0].n
  process.env.MAX_QUEUED_JOBS = String(Math.max(1, active))
  try {
    const before = await counts()
    const res = await ingest({ title: 'refused' })
    assert.equal(res.status, 429)
    assert.deepEqual(await counts(), before, 'no orphan blob row, no orphan file, no job')
  } finally { delete process.env.MAX_QUEUED_JOBS }
})

test('idempotency race: concurrent uploads with one key give one job and keep one upload', { skip }, async () => {
  const before = await counts()
  const key = `race-${Date.now()}`
  const results = await Promise.all(Array.from({ length: 5 }, () => ingest({ idempotencyKey: key, title: 'race' })))
  const bodies = await Promise.all(results.map(r => r.json() as Promise<any>))
  for (const r of results) assert.ok([200, 202].includes(r.status), `status ${r.status}`)
  assert.equal(new Set(bodies.map(b => b.job.id)).size, 1, 'every caller sees the same job')
  const after = await counts()
  assert.equal(after.jobs, before.jobs + 1)
  assert.equal(after.blobs, before.blobs + 1, 'losing uploads were discarded')
  assert.equal(after.stored, before.stored + 1)
})
