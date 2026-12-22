// Controlled concurrency proof for storage/src/blobs.ts: a blob is never deleted while a
// committed row references it, and nothing can attach to it between the check and the delete.
// Each race is forced with real, separate connections and a pause inside the critical section.
//   TEST_DATABASE_URL=postgres://... npm run test:pg
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import type { StorageAdapter } from '../../storage/src/index.ts'
import { deleteBlobIfUnreferenced, isDefiniteNoCommit, lockBlobForReference } from '../../storage/src/blobs.ts'

const URL = process.env.TEST_DATABASE_URL
const skip = URL ? false : 'TEST_DATABASE_URL not set'

let pool: pg.Pool
let orgId = '', userId = ''
const files = new Map<string, Buffer>()
const storage: StorageAdapter = {
  name: 'memory',
  async put(key, data) { files.set(key, data) },
  async get(key) { return files.get(key)! },
  async delete(key) { files.delete(key) },
  async exists(key) { return files.has(key) },
  async presignUpload() { return null },
}

before(async () => {
  if (!URL) return
  pool = new pg.Pool({ connectionString: URL, max: 10 })
  const dir = join(import.meta.dirname, '..', '..', '..', 'migrations')
  const migrated = (await pool.query(`SELECT to_regclass('public.orgs') AS t`)).rows[0].t
  if (!migrated) for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(join(dir, f), 'utf8'))
  orgId = (await pool.query(`INSERT INTO orgs (name) VALUES ('blobs') RETURNING id`)).rows[0].id
  userId = (await pool.query(`INSERT INTO users (email) VALUES ($1) RETURNING id`, [`blobs-${Date.now()}@example.com`])).rows[0].id
})
after(async () => { if (URL) await pool.end() })

async function newBlob() {
  const id = randomUUID()
  const key = `org/${orgId}/audio/${id}.wav`
  await storage.put(key, Buffer.from('x'), 'audio/wav')
  await pool.query(`INSERT INTO audio_blobs (id, org_id, owner_id, storage_key, mime_type, size_bytes) VALUES ($1,$2,$3,$4,'audio/wav',1)`, [id, orgId, userId, key])
  return { id, key }
}
const blobRow = async (id: string) => (await pool.query(`SELECT 1 FROM audio_blobs WHERE id = $1`, [id])).rowCount
const jobInsert = (client: pg.PoolClient, blobId: string) => client.query(
  `INSERT INTO jobs (org_id, owner_id, type, status, input) VALUES ($1,$2,'transcribe','queued',$3) RETURNING id`,
  [orgId, userId, JSON.stringify({ task: 'transcription', source: 'upload', options: {}, audioBlobId: blobId })],
)
/** Resolves to 'pending' if `p` has not settled within ms. */
const settledWithin = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => 'settled', () => 'settled'), new Promise(r => setTimeout(() => r('pending'), ms))])
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r }); return { p, open } }

test('unreferenced blob: row and file are deleted', { skip }, async () => {
  const b = await newBlob()
  assert.equal(await deleteBlobIfUnreferenced(pool, storage, orgId, b.id), 'deleted')
  assert.equal(await blobRow(b.id), 0)
  assert.equal(files.has(b.key), false)
})

test('each kind of committed reference keeps the blob (job JSON, transcript FK, meeting-bot run FK)', { skip }, async () => {
  const viaJob = await newBlob()
  await pool.query(`INSERT INTO jobs (org_id, owner_id, type, status, input) VALUES ($1,$2,'transcribe','failed',$3)`,
    [orgId, userId, JSON.stringify({ task: 'transcription', source: 'upload', options: {}, audioBlobId: viaJob.id })])
  const viaTranscript = await newBlob()
  await pool.query(`INSERT INTO transcripts (org_id, owner_id, title, source, task, text, audio_blob_id) VALUES ($1,$2,'t','upload','transcription','x',$3)`,
    [orgId, userId, viaTranscript.id])
  const viaRun = await newBlob()
  await pool.query(`INSERT INTO meeting_bot_runs (org_id, calendar_event_id, provider, join_url, state, audio_blob_id) VALUES ($1,$2,'meet','https://meet.google.com/abc-defg-hij','processing',$3)`,
    [orgId, `evt-${viaRun.id}`, viaRun.id])
  for (const b of [viaJob, viaTranscript, viaRun]) {
    assert.equal(await deleteBlobIfUnreferenced(pool, storage, orgId, b.id), 'referenced')
    assert.equal(await blobRow(b.id), 1)
    assert.equal(files.has(b.key), true)
  }
})

test('race 1: a job insert holding the lock (uncommitted) makes the deleter wait, then it keeps the blob', { skip }, async () => {
  const b = await newBlob()
  const attacher = await pool.connect()
  try {
    await attacher.query('BEGIN')
    await lockBlobForReference(attacher, orgId, b.id)
    await jobInsert(attacher, b.id)                         // reference exists but is not yet visible
    const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, b.id)
    assert.equal(await settledWithin(deleting, 400), 'pending', 'deleter must block on the row lock')
    await attacher.query('COMMIT')
    assert.equal(await deleting, 'referenced')
  } finally { attacher.release() }
  assert.equal(await blobRow(b.id), 1)
  assert.equal(files.has(b.key), true)
})

test('race 2: deleter past its reference check; a job insert waits, then fails cleanly (no dangling job)', { skip }, async () => {
  const b = await newBlob()
  const checked = gate(); const release = gate()
  const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, b.id, { afterLock: async () => { checked.open(); await release.p } })
  await checked.p
  const attacher = await pool.connect()
  let attachError: any = null
  const attaching = (async () => {
    try {
      await attacher.query('BEGIN')
      await lockBlobForReference(attacher, orgId, b.id)
      await jobInsert(attacher, b.id)
      await attacher.query('COMMIT')
    } catch (error) { attachError = error; await attacher.query('ROLLBACK').catch(() => {}) }
  })()
  assert.equal(await settledWithin(attaching, 400), 'pending', 'attacher must block on the row lock')
  release.open()
  assert.equal(await deleting, 'deleted')
  await attaching
  attacher.release()
  assert.equal(attachError?.status, 404)
  assert.equal(isDefiniteNoCommit(attachError), true)
  const dangling = (await pool.query(`SELECT count(*)::int n FROM jobs WHERE input->>'audioBlobId' = $1`, [b.id])).rows[0].n
  assert.equal(dangling, 0)
})

test('race 3: an FK attach (transcript) during the deleter\'s critical section waits, then is rejected by the FK', { skip }, async () => {
  const b = await newBlob()
  const checked = gate(); const release = gate()
  const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, b.id, { afterLock: async () => { checked.open(); await release.p } })
  await checked.p
  const inserting = pool.query(`INSERT INTO transcripts (org_id, owner_id, title, source, task, text, audio_blob_id) VALUES ($1,$2,'t','upload','transcription','x',$3)`, [orgId, userId, b.id])
  const outcome = inserting.then(() => 'inserted', (e: any) => e.code)
  assert.equal(await settledWithin(outcome, 400), 'pending', 'FK insert must block on the row lock')
  release.open()
  assert.equal(await deleting, 'deleted')
  assert.equal(await outcome, '23503', 'foreign key violation: the transcript cannot point at a deleted blob')
})

test('race 4: an FK attach that commits first is seen by the deleter', { skip }, async () => {
  const b = await newBlob()
  const attacher = await pool.connect()
  try {
    await attacher.query('BEGIN')
    await attacher.query(`INSERT INTO transcripts (org_id, owner_id, title, source, task, text, audio_blob_id) VALUES ($1,$2,'t','upload','transcription','x',$3)`, [orgId, userId, b.id])
    const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, b.id)
    assert.equal(await settledWithin(deleting, 400), 'pending')
    await attacher.query('COMMIT')
    assert.equal(await deleting, 'referenced')
  } finally { attacher.release() }
  assert.equal(files.has(b.key), true)
})

test('ambiguous outcomes are never treated as a definite rollback', () => {
  // Definite: our own refusals before the insert, and constraint violations (statement rejected).
  for (const e of [{ status: 429 }, { status: 400 }, { status: 404 }, { code: '23505' }, { code: '23503' }]) assert.equal(isDefiniteNoCommit(e), true, JSON.stringify(e))
  // Ambiguous: connection loss (possibly during COMMIT), admin shutdown, timeouts, anything unknown.
  for (const e of [
    { code: '08006' }, { code: '08003' }, { code: '57P01' }, { code: '57014' }, { code: 'ECONNRESET' },
    new Error('Connection terminated unexpectedly'), { status: 500 }, { status: 503 }, null, undefined,
  ]) assert.equal(isDefiniteNoCommit(e), false, JSON.stringify(e))
})

test('connection killed after the job INSERT, before COMMIT is acknowledged: the blob survives either way', { skip }, async () => {
  const b = await newBlob()
  const attacher = await pool.connect()
  await attacher.query('BEGIN')
  await lockBlobForReference(attacher, orgId, b.id)
  await jobInsert(attacher, b.id)
  const pid = (await attacher.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
  attacher.on('error', () => {})
  await pool.query('SELECT pg_terminate_backend($1)', [pid])
  const commitError = await attacher.query('COMMIT').then(() => null, (e: any) => e)
  attacher.release(true)
  assert.ok(commitError, 'client sees a failure it cannot interpret')
  assert.equal(isDefiniteNoCommit(commitError), false, 'classified as ambiguous: ingest keeps the blob')
  // Even if a cleanup ran anyway, it can only delete when no committed job references the blob.
  const outcome = await deleteBlobIfUnreferenced(pool, storage, orgId, b.id)
  const jobs = (await pool.query(`SELECT count(*)::int n FROM jobs WHERE input->>'audioBlobId' = $1`, [b.id])).rows[0].n
  if (jobs) assert.equal(outcome, 'referenced'); else assert.equal(outcome, 'deleted')
})
