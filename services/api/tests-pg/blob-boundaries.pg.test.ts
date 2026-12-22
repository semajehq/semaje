// Failure injection at every boundary of deleteBlobIfUnreferenced, and the storage-key reuse races.
// Invariant checked after each case: no audio_blobs row exists whose stored object is missing.
// Allowed outcome under failure: an object with no row (an orphan), retained for reconciliation.
// All objects live in an in-memory store and all rows in a disposable database.
//   TEST_DATABASE_URL=postgres://... npm run test:pg
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import type { StorageAdapter } from '../../storage/src/index.ts'
import { deleteBlobIfUnreferenced, isDefiniteNoCommit, isStorageKeyConflict } from '../../storage/src/blobs.ts'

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
  orgId = (await pool.query(`INSERT INTO orgs (name) VALUES ('blob-boundaries') RETURNING id`)).rows[0].id
  userId = (await pool.query(`INSERT INTO users (email) VALUES ($1) RETURNING id`, [`blob-boundaries-${Date.now()}@example.com`])).rows[0].id
})
after(async () => { if (URL) await pool.end() })

const insertRow = (q: Pick<pg.PoolClient, 'query'>, id: string, key: string) => q.query(
  `INSERT INTO audio_blobs (id, org_id, owner_id, storage_key, mime_type, size_bytes) VALUES ($1,$2,$3,$4,'audio/wav',1)`,
  [id, orgId, userId, key],
)
async function newBlob(key?: (id: string) => string) {
  const id = randomUUID()
  const k = key ? key(id) : `org/${orgId}/audio/${id}.wav`
  await storage.put(k, Buffer.from('x'), 'audio/wav')
  await insertRow(pool, id, k)
  return { id, key: k }
}
const rowExists = async (id: string) => (await pool.query(`SELECT 1 FROM audio_blobs WHERE id = $1`, [id])).rowCount === 1
const retired = async (key: string) => (await pool.query(`SELECT 1 FROM audio_blob_retired_keys WHERE storage_key = $1`, [key])).rowCount === 1
/** The invariant: every row of this org still has its object. */
async function assertNoRowWithoutObject() {
  const rows = (await pool.query(`SELECT id, storage_key FROM audio_blobs WHERE org_id = $1`, [orgId])).rows
  const missing = rows.filter(r => !files.has(r.storage_key))
  assert.deepEqual(missing, [], 'a row lost its stored object')
}
const settledWithin = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => 'settled', () => 'settled'), new Promise(r => setTimeout(() => r('pending'), ms))])
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r }); return { p, open } }
const boom = (msg: string) => async () => { throw new Error(msg) }

/** A pool whose clients route COMMIT through `onCommit(realQuery, client)`. Uses its own connections. */
function poolWithCommit(onCommit: (run: (sql: string) => Promise<unknown>, client: pg.PoolClient) => Promise<unknown>) {
  const own = new pg.Pool({ connectionString: URL, max: 2 })
  const wrapped = {
    async connect() {
      const client = await own.connect()
      client.on('error', () => {})
      const real = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>
      return new Proxy(client, {
        get(target, prop) {
          if (prop === 'query') return (sql: unknown, ...rest: unknown[]) => sql === 'COMMIT' ? onCommit(s => real(s), client) : real(sql, ...rest)
          if (prop === 'release') return () => target.release(true)  // never reuse a client we tampered with
          const v = (target as any)[prop]
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
    },
  }
  return { pool: wrapped as unknown as pg.Pool, end: () => own.end() }
}

// ── Deletion boundaries ────────────────────────────────────────────────────────────────────────

test('boundary: failure after the row lock, before COMMIT -> rolled back, row and object kept', { skip }, async () => {
  for (const seam of ['afterLock', 'afterKeyLock'] as const) {
    const b = await newBlob()
    await assert.rejects(deleteBlobIfUnreferenced(pool, storage, orgId, b.id, { [seam]: boom(seam) }), new RegExp(seam))
    assert.equal(await rowExists(b.id), true, seam)
    assert.equal(files.has(b.key), true, seam)
    assert.equal(await retired(b.key), false, `${seam}: retirement rolled back with the delete`)
  }
  await assertNoRowWithoutObject()
})

test('boundary: connection lost before COMMIT reaches the server -> row survives, object kept', { skip }, async () => {
  const b = await newBlob()
  const p = poolWithCommit(async (run, client) => {
    const pid = (await client.query('SELECT pg_backend_pid() AS pid') as any).rows[0].pid
    await pool.query('SELECT pg_terminate_backend($1)', [pid])
    return run('COMMIT')
  })
  const error = await deleteBlobIfUnreferenced(p.pool, storage, orgId, b.id).then(() => null, e => e)
  await p.end()
  assert.ok(error, 'the caller sees a failure')
  assert.equal(isDefiniteNoCommit(error), false, 'it is classified as ambiguous')
  assert.equal(await rowExists(b.id), true, 'nothing committed')
  assert.equal(files.has(b.key), true, 'the object was not touched')
  await assertNoRowWithoutObject()
})

test('boundary: COMMIT applied but its acknowledgement lost (ambiguous) -> object kept as an orphan', { skip }, async () => {
  const b = await newBlob()
  const p = poolWithCommit(async run => { await run('COMMIT'); throw new Error('Connection terminated unexpectedly') })
  const error = await deleteBlobIfUnreferenced(p.pool, storage, orgId, b.id).then(() => null, e => e)
  await p.end()
  assert.match(String(error?.message), /Connection terminated/)
  assert.equal(isDefiniteNoCommit(error), false)
  assert.equal(await rowExists(b.id), false, 'the delete did commit')
  assert.equal(await retired(b.key), true, 'and the key is retired, so the orphan can never be re-attached')
  assert.equal(files.has(b.key), true, 'the object is retained because the client could not know the outcome')
  await assertNoRowWithoutObject()
})

test('boundary: crash after COMMIT, before the object is removed -> orphan only', { skip }, async () => {
  const b = await newBlob()
  await assert.rejects(deleteBlobIfUnreferenced(pool, storage, orgId, b.id, { beforeObjectDelete: boom('process died') }), /process died/)
  assert.equal(await rowExists(b.id), false)
  assert.equal(await retired(b.key), true)
  assert.equal(files.has(b.key), true)
  await assertNoRowWithoutObject()
})

test('boundary: object removal fails after COMMIT -> reported deleted, orphan left, nothing broken', { skip }, async () => {
  const b = await newBlob()
  const failing: StorageAdapter = { ...storage, async delete() { throw new Error('disk full') } }
  assert.equal(await deleteBlobIfUnreferenced(pool, failing, orgId, b.id), 'deleted')
  assert.equal(await rowExists(b.id), false)
  assert.equal(files.has(b.key), true)
  await assertNoRowWithoutObject()
})

// ── Storage-key invariant (trigger) ─────────────────────────────────────────────────────────────

/** A key that contains both ids, so a second row could pass the id check and only the reuse rules stop it. */
const twoIdKey = (n: string) => (id: string) => `org/${orgId}/audio/${id}_${n}.wav`

test('the key guard refuses a key without the row id, a key in use, and a retired key, for any producer', { skip }, async () => {
  // Each case uses a key that already contains the new row's id, so only the rule it names can refuse it.
  const n1 = randomUUID(), n2 = randomUUID(), n3 = randomUUID()
  const live = await newBlob(twoIdKey(n1))
  const other = await newBlob()
  const liveForUpdate = await newBlob(twoIdKey(other.id))
  const gone = await newBlob(twoIdKey(n3))
  assert.equal(await deleteBlobIfUnreferenced(pool, storage, orgId, gone.id), 'deleted')
  const cases: Array<[string, () => Promise<unknown>, string]> = [
    ['no id in key', () => insertRow(pool, n2, `org/${orgId}/audio/not-mine.wav`), '23514'],
    ['key in use', () => insertRow(pool, n1, live.key), '23505'],
    ['update onto a live key', () => pool.query(`UPDATE audio_blobs SET storage_key = $1 WHERE id = $2`, [liveForUpdate.key, other.id]), '23505'],
    ['retired key', () => insertRow(pool, n3, gone.key), '23505'],
  ]
  for (const [name, attempt, code] of cases) {
    const error: any = await attempt().then(() => null, e => e)
    assert.equal(error?.code, code, name)
    assert.equal(isStorageKeyConflict(error), true, name)
    assert.equal(isDefiniteNoCommit(error), true, `${name}: a refused statement is a definite no-commit`)
  }
  assert.equal(await rowExists(n1), false)
  await assertNoRowWithoutObject()
})

test('legacy duplicate keys (rows from before the guard): the object stays until the last row goes', { skip }, async () => {
  const a = randomUUID(), b = randomUUID()
  const key = `org/${orgId}/audio/legacy-${a}-${b}.wav`
  await storage.put(key, Buffer.from('x'), 'audio/wav')
  const c = await pool.connect()
  try {   // DDL is transactional: no other session ever sees the trigger disabled
    await c.query('BEGIN')
    await c.query('ALTER TABLE audio_blobs DISABLE TRIGGER audio_blobs_storage_key_guard')
    await insertRow(c, a, key); await insertRow(c, b, key)
    await c.query('ALTER TABLE audio_blobs ENABLE TRIGGER audio_blobs_storage_key_guard')
    await c.query('COMMIT')
  } finally { c.release() }
  assert.equal(await deleteBlobIfUnreferenced(pool, storage, orgId, a), 'deleted')
  assert.equal(files.has(key), true, 'the other legacy row still uses the object')
  assert.equal(await retired(key), true, 'the key is retired: no new row may join the remaining one')
  const join: any = await insertRow(pool, randomUUID(), key).then(() => null, e => e)
  assert.equal(isStorageKeyConflict(join), true)
  await assertNoRowWithoutObject()
  assert.equal(await deleteBlobIfUnreferenced(pool, storage, orgId, b), 'deleted')
  assert.equal(files.has(key), false, 'last row gone: object removed')
  await assertNoRowWithoutObject()
})


test('key race before COMMIT: an insert reusing the key waits for the deleter, then is refused', { skip }, async () => {
  const n = randomUUID()
  const a = await newBlob(twoIdKey(n))
  const locked = gate(); const release = gate()
  const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, a.id, { afterKeyLock: async () => { locked.open(); await release.p } })
  await locked.p
  const inserting = insertRow(pool, n, a.key).then(() => 'inserted', (e: any) => e)
  assert.equal(await settledWithin(inserting, 400), 'pending', 'the producer must wait on the key lock')
  release.open()
  assert.equal(await deleting, 'deleted')
  const outcome: any = await inserting
  assert.equal(isStorageKeyConflict(outcome), true, 'refused: the key was retired by the committed delete')
  assert.equal(await rowExists(n), false)
  assert.equal(files.has(a.key), false)
  await assertNoRowWithoutObject()
})

test('key race before COMMIT, deleter aborts: the waiting insert is refused because the key is still live', { skip }, async () => {
  const n = randomUUID()
  const a = await newBlob(twoIdKey(n))
  const locked = gate(); const release = gate()
  const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, a.id, { afterKeyLock: async () => { locked.open(); await release.p; throw new Error('aborted') } })
  await locked.p
  const inserting = insertRow(pool, n, a.key).then(() => 'inserted', (e: any) => e)
  assert.equal(await settledWithin(inserting, 400), 'pending')
  release.open()
  await assert.rejects(deleting, /aborted/)
  assert.equal(isStorageKeyConflict(await inserting), true)
  assert.equal(await rowExists(a.id), true)
  assert.equal(files.has(a.key), true)
  await assertNoRowWithoutObject()
})

test('key race between COMMIT and object removal: an insert reusing the key is refused at once', { skip }, async () => {
  const n = randomUUID()
  const a = await newBlob(twoIdKey(n))
  const committed = gate(); const release = gate()
  const deleting = deleteBlobIfUnreferenced(pool, storage, orgId, a.id, { beforeObjectDelete: async () => { committed.open(); await release.p } })
  await committed.p
  const outcome: any = await insertRow(pool, n, a.key).then(() => 'inserted', e => e)
  assert.equal(isStorageKeyConflict(outcome), true, 'refused without waiting: the retirement is committed')
  release.open()
  assert.equal(await deleting, 'deleted')
  assert.equal(await rowExists(n), false)
  assert.equal(files.has(a.key), false)
  await assertNoRowWithoutObject()
})

test('two producers racing for one new key: exactly one row wins', { skip }, async () => {
  const x = randomUUID(), y = randomUUID()
  const key = `org/${orgId}/audio/${x}_${y}.wav`
  await storage.put(key, Buffer.from('x'), 'audio/wav')
  const first = await pool.connect()
  try {
    await first.query('BEGIN')
    await insertRow(first, x, key)
    const second = insertRow(pool, y, key).then(() => 'inserted', (e: any) => e)
    assert.equal(await settledWithin(second, 400), 'pending', 'second producer waits on the key lock')
    await first.query('COMMIT')
    assert.equal(isStorageKeyConflict(await second), true)
  } finally { first.release() }
  const rows = (await pool.query(`SELECT id FROM audio_blobs WHERE storage_key = $1`, [key])).rows
  assert.deepEqual(rows.map(r => r.id), [x])
  await assertNoRowWithoutObject()
})
