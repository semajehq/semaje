// Real-Postgres lane for job recovery (services/jobs/src/recovery.ts, worker.ts finishJob).
// Needs TEST_DATABASE_URL pointing at an EMPTY, disposable database:
//   TEST_DATABASE_URL=postgres://... npm run test:pg
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import PgBoss from 'pg-boss'
import { INTERRUPTED_ERROR, failStaleRunning, findOrphanQueued, sweepJobs } from '../src/recovery.ts'
import { markJob, retryJob, QUEUE_TRANSCRIBE } from '../src/index.ts'
import { finishJob, startHeartbeat } from '../src/worker.ts'

const URL = process.env.TEST_DATABASE_URL
const skip = URL ? false : 'TEST_DATABASE_URL not set'

let pool: pg.Pool
let boss: PgBoss
let orgId = '', userId = ''
const principal = () => ({ userId, orgId, role: 'owner' as const, scopes: [], via: 'jwt' as const })

before(async () => {
  if (!URL) return
  pool = new pg.Pool({ connectionString: URL, max: 10 })
  const dir = join(import.meta.dirname, '..', '..', '..', 'migrations')
  // Several pg test files share one database in `npm run test:pg`: migrate only an empty one.
  const migrated = (await pool.query(`SELECT to_regclass('public.orgs') AS t`)).rows[0].t
  if (!migrated) for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(join(dir, f), 'utf8'))
  boss = new PgBoss({ connectionString: URL })
  await boss.start()
  await boss.createQueue(QUEUE_TRANSCRIBE)
  orgId = (await pool.query(`INSERT INTO orgs (name) VALUES ('recovery') RETURNING id`)).rows[0].id
  userId = (await pool.query(`INSERT INTO users (email) VALUES ($1) RETURNING id`, [`recovery-${Date.now()}@example.com`])).rows[0].id
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1,$2,'owner')`, [userId, orgId])
})
after(async () => { if (URL) { await boss.stop({ graceful: false }); await pool.end() } })
beforeEach(async () => {
  if (!URL) return
  await pool.query(`DELETE FROM transcripts WHERE org_id = $1`, [orgId])
  await pool.query(`DELETE FROM jobs WHERE org_id = $1`, [orgId])
  await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data ? 'jobId' AND NOT EXISTS (SELECT 1 FROM jobs WHERE id::text = data->>'jobId')`, [QUEUE_TRANSCRIBE])
})

async function queuedJob(createdSecondsAgo = 0) {
  return (await pool.query(
    `INSERT INTO jobs (org_id, owner_id, type, status, input, created_at)
     VALUES ($1, $2, 'transcribe', 'queued', '{"task":"transcription","source":"upload","options":{}}', now() - make_interval(secs => $3))
     RETURNING *`,
    [orgId, userId, createdSecondsAgo],
  )).rows[0]
}
const insertTranscript = (text: string) => async (client: pg.PoolClient) => (await client.query(
  `INSERT INTO transcripts (org_id, owner_id, title, source, task, text) VALUES ($1,$2,'t','upload','transcription',$3) RETURNING id`,
  [orgId, userId, text],
)).rows[0] as { id: string }
const transcriptCount = async () => (await pool.query(`SELECT count(*)::int n FROM transcripts WHERE org_id = $1`, [orgId])).rows[0].n as number
const ageHeartbeat = (id: string, seconds: number) =>
  pool.query(`UPDATE jobs SET heartbeat_at = now() - make_interval(secs => $2) WHERE id = $1`, [id, seconds])

test('claiming a job stamps the heartbeat and counts the attempt', { skip }, async () => {
  const job = await queuedJob()
  const running = await markJob(job.id, 'queued', 'running', {}, pool)
  assert.equal(running.status, 'running')
  assert.equal(running.attempts, 1)
  assert.ok(running.heartbeat_at, 'heartbeat_at set on claim')
})

test('a second delivery of the same job is a no-op (claim is conditional)', { skip }, async () => {
  const job = await queuedJob()
  assert.ok(await markJob(job.id, 'queued', 'running', {}, pool))
  assert.equal(await markJob(job.id, 'queued', 'running', {}, pool), null)
})

test('crashed worker: a running job with a stale heartbeat is failed as interrupted; fresh ones are left alone', { skip }, async () => {
  const dead = await queuedJob(); await markJob(dead.id, 'queued', 'running', {}, pool); await ageHeartbeat(dead.id, 600)
  const alive = await queuedJob(); await markJob(alive.id, 'queued', 'running', {}, pool); await ageHeartbeat(alive.id, 10)
  const failed = await failStaleRunning(pool, 180)
  assert.deepEqual(failed.map(r => r.id), [dead.id])
  const rows = Object.fromEntries((await pool.query(`SELECT id, status, error FROM jobs WHERE org_id = $1`, [orgId])).rows.map(r => [r.id, r]))
  assert.equal(rows[dead.id].status, 'failed')
  assert.equal(rows[dead.id].error, INTERRUPTED_ERROR)
  assert.equal(rows[alive.id].status, 'running')
})

test('a heartbeat keeps a slow job from being swept', { skip }, async () => {
  const job = await queuedJob(); const running = await markJob(job.id, 'queued', 'running', {}, pool)
  await ageHeartbeat(job.id, 600)
  const hb = startHeartbeat(job.id, running.attempts, pool, 50)
  await new Promise(r => setTimeout(r, 200))
  hb.stop()
  assert.deepEqual(await failStaleRunning(pool, 180), [])
})

test('no duplicate result: after an interrupted attempt is retried, the old worker cannot publish', { skip }, async () => {
  const job = await queuedJob()
  const first = await markJob(job.id, 'queued', 'running', {}, pool)      // worker A, attempt 1
  await ageHeartbeat(job.id, 600)
  await failStaleRunning(pool, 180)                                        // A presumed dead
  assert.ok(await retryJob(principal(), job.id, pool))                     // user retries
  const second = await markJob(job.id, 'queued', 'running', {}, pool)     // worker B, attempt 2
  assert.equal(second.attempts, 2)

  // A was only paused and now tries to finish: fenced, rolled back, no transcript.
  assert.equal(await finishJob(job.id, first.attempts, pool, insertTranscript('from A')), null)
  assert.equal(await transcriptCount(), 0)
  // A's failure path is fenced too: it cannot fail B's attempt.
  assert.equal(await markJob(job.id, 'running', 'failed', { error: 'late A' }, pool, first.attempts), null)

  const done = await finishJob(job.id, second.attempts, pool, insertTranscript('from B'))
  assert.equal(done?.job.status, 'succeeded')
  assert.equal(await transcriptCount(), 1)
  const row = (await pool.query(`SELECT status, transcript_id FROM jobs WHERE id = $1`, [job.id])).rows[0]
  assert.equal(row.transcript_id, done?.transcript.id)
})

test('finishing is atomic: if writing the result throws, the job stays running and no transcript remains', { skip }, async () => {
  const job = await queuedJob(); const running = await markJob(job.id, 'queued', 'running', {}, pool)
  await assert.rejects(finishJob(job.id, running.attempts, pool, async client => {
    await insertTranscript('partial')(client)
    throw new Error('disk full')
  }), /disk full/)
  assert.equal(await transcriptCount(), 0)
  assert.equal((await pool.query(`SELECT status FROM jobs WHERE id = $1`, [job.id])).rows[0].status, 'running')
})

test('a job canceled while running is not overwritten by the late result', { skip }, async () => {
  const job = await queuedJob(); const running = await markJob(job.id, 'queued', 'running', {}, pool)
  await markJob(job.id, 'running', 'canceled', {}, pool)
  assert.equal(await finishJob(job.id, running.attempts, pool, insertTranscript('late')), null)
  assert.equal(await transcriptCount(), 0)
})

test('enqueue gap: a committed queued row with no queue message is found and re-sent once', { skip }, async () => {
  const orphan = await queuedJob(300)          // committed, but boss.send never happened
  const fresh = await queuedJob(0)             // too new to judge
  const sent = await queuedJob(300)
  await boss.send(QUEUE_TRANSCRIBE, { jobId: sent.id })
  assert.deepEqual(await findOrphanQueued(pool, QUEUE_TRANSCRIBE, 60), [orphan.id])

  const result = await sweepJobs({ pool, queue: QUEUE_TRANSCRIBE, send: (q, d) => boss.send(q, d) }, { staleAfterSec: 180, orphanQueuedAfterSec: 60 })
  assert.deepEqual(result.resent, [orphan.id])
  assert.deepEqual(await findOrphanQueued(pool, QUEUE_TRANSCRIBE, 60), [], 'second sweep sends nothing')
  const msgs = (await pool.query(`SELECT count(*)::int n FROM pgboss.job WHERE name = $1 AND data->>'jobId' = $2`, [QUEUE_TRANSCRIBE, orphan.id])).rows[0].n
  assert.equal(msgs, 1)
  assert.ok(fresh)
})

test('sweep reports interrupted jobs to the caller (meeting-bot state, webhooks)', { skip }, async () => {
  const job = await queuedJob(); await markJob(job.id, 'queued', 'running', {}, pool); await ageHeartbeat(job.id, 600)
  const seen: string[] = []
  await sweepJobs({ pool, queue: QUEUE_TRANSCRIBE, send: async () => {}, onFailed: async row => { seen.push(row.id) } }, { staleAfterSec: 180, orphanQueuedAfterSec: 60 })
  assert.deepEqual(seen, [job.id])
})
