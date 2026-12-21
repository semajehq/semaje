// Real-Postgres lane: proves row locking and same-transaction enqueue with separate connections
// and a real pg-boss. Needs TEST_DATABASE_URL pointing at an EMPTY database (CI: postgres service).
// Run: TEST_DATABASE_URL=postgres://... npm run test:pg
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import PgBoss from 'pg-boss'
import { pgTx, type Queryable } from '../src/db.ts'
import {
  QUEUE_DISPATCH, QUEUE_TRANSCRIBE, acceptAudio, applyBotEvent, cancelRun, createRun, dispatchRun, runWatchdog,
  type AudioStore, type BotClient, type RunDeps,
} from '../src/runs.ts'

const URL = process.env.TEST_DATABASE_URL
const skip = URL ? false : 'TEST_DATABASE_URL not set (runs in CI against a postgres service)'
const SECRET = 'p'.repeat(40)
const MEET = 'https://meet.google.com/abc-defg-hij'

let pool: pg.Pool
let boss: PgBoss
let deps: RunDeps
let orgId = '', userId = ''

before(async () => {
  if (!URL) return
  pool = new pg.Pool({ connectionString: URL, max: 10 })
  const dir = join(import.meta.dirname, '..', '..', '..', 'migrations')
  // Several pg test files share one database in `npm run test:pg`: migrate only an empty one.
  const migrated = (await pool.query(`SELECT to_regclass('public.orgs') AS t`)).rows[0].t
  if (!migrated) for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await pool.query(readFileSync(join(dir, f), 'utf8'))
  boss = new PgBoss({ connectionString: URL })
  await boss.start()
  for (const qn of [QUEUE_TRANSCRIBE, QUEUE_DISPATCH]) await boss.createQueue(qn)
  deps = { tx: pgTx(pool), q: pool as unknown as Queryable, send: (n, d, o) => boss.send(n, d, o as any) }
  orgId = (await pool.query(`INSERT INTO orgs (name) VALUES ('pg') RETURNING id`)).rows[0].id
  userId = (await pool.query(`INSERT INTO users (email) VALUES ('pg@example.com') RETURNING id`)).rows[0].id
  await pool.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1,$2,'owner')`, [userId, orgId])
})
after(async () => { if (URL) { await boss.stop({ graceful: false }); await pool.end() } })

const bot: BotClient = {
  configured: true,
  async dispatch() { return { status: 202 } },
  async stop() { return { status: 204 } },
  async status() { return { status: 200 } },
}
const store: AudioStore = { async put() {}, async delete() {}, keyFor: (o, i, e) => `${o}/${i}.${e}` }

async function queued(queue: string, key: string, value: string) {
  return (await pool.query(`SELECT count(*)::int n FROM pgboss.job WHERE name = $1 AND data->>$2 = $3`, [queue, key, value])).rows[0].n as number
}

async function dispatched() {
  const run = await createRun(deps, { orgId, createdBy: userId, req: { joinUrl: MEET } })
  let body: any
  await dispatchRun(deps, { ...bot, async dispatch(b) { body = b; return { status: 202 } } }, { secret: SECRET, callbackBaseUrl: 'http://api' }, { runId: run.id, scheduleRev: 1 })
  let seq = 0
  const ev = (state: string, extra = {}) => applyBotEvent(deps, SECRET, run.id, body.runToken, {
    contractVersion: 1, dispatchId: body.dispatchId, botInstanceId: 'bot-a', seq: ++seq, state, at: new Date().toISOString(), ...extra })
  return { run, body, ev }
}

test('a rolled-back transaction leaves neither the run nor its pg-boss dispatch job', { skip }, async () => {
  let runId = ''
  await assert.rejects(deps.tx(async q => {
    const run = await createRun(deps, { orgId, createdBy: userId, req: { joinUrl: MEET } }, q)
    runId = run.id
    assert.equal(await queued(QUEUE_DISPATCH, 'runId', run.id), 0, 'not visible outside the tx yet')
    throw new Error('boom')
  }), /boom/)
  assert.equal((await pool.query(`SELECT count(*)::int n FROM meeting_bot_runs WHERE id = $1`, [runId])).rows[0].n, 0)
  assert.equal(await queued(QUEUE_DISPATCH, 'runId', runId), 0)
})

test('a committed create has exactly one dispatch job in pg-boss', { skip }, async () => {
  const run = await createRun(deps, { orgId, createdBy: userId, req: { joinUrl: MEET } })
  assert.equal(await queued(QUEUE_DISPATCH, 'runId', run.id), 1)
})

test('ten concurrent audio uploads on separate connections -> one job row, one queue entry', { skip }, async () => {
  const { run, body, ev } = await dispatched()
  await ev('joining'); await ev('joined'); await ev('recording')
  const blobsBefore = (await pool.query(`SELECT count(*)::int n FROM audio_blobs WHERE org_id = $1`, [orgId])).rows[0].n
  const results = await Promise.all(Array.from({ length: 10 }, () => acceptAudio(deps, SECRET, store,
    { runId: run.id, token: body.runToken, instanceId: 'bot-a', body: Buffer.from('x'), mime: 'audio/ogg', durationSec: 1 })))
  const jobIds = new Set(results.map(r => (r as any).body?.jobId))
  assert.equal(jobIds.size, 1, JSON.stringify(results))
  const jobId = [...jobIds][0]
  assert.equal(await queued(QUEUE_TRANSCRIBE, 'jobId', jobId), 1)
  const blobsAfter = (await pool.query(`SELECT count(*)::int n FROM audio_blobs WHERE org_id = $1`, [orgId])).rows[0].n
  assert.equal(blobsAfter - blobsBefore, 1, 'exactly one blob row persisted')
  const job = (await pool.query(`SELECT input FROM jobs WHERE id = $1`, [jobId])).rows[0]
  const runRow = (await pool.query(`SELECT audio_blob_id FROM meeting_bot_runs WHERE id = $1`, [run.id])).rows[0]
  assert.equal(job.input.audioBlobId, runRow.audio_blob_id)
})

test('cancel racing the first joining event: the run ends cancelled and no bot event lands after the cancel', { skip }, async () => {
  // Since contract d9c857a, cancel before admission (invited/joining/lobby) always ends the run.
  for (let i = 0; i < 15; i += 1) {
    const { run, ev } = await dispatched()
    const [joined, cancelled] = await Promise.all([ev('joining'), cancelRun(deps, bot, orgId, run.id)])
    const final = (await pool.query(`SELECT state FROM meeting_bot_runs WHERE id = $1`, [run.id])).rows[0].state
    assert.equal(final, 'cancelled', `iteration ${i}`)
    assert.equal(cancelled.status, 200)
    const order = (await pool.query(`SELECT state FROM meeting_bot_run_events WHERE run_id = $1 ORDER BY id`, [run.id])).rows.map(r => r.state)
    assert.equal(order.at(-1), 'cancelled', `iteration ${i}: nothing after the cancel (${order.join(',')})`)
    if (joined.status === 204) assert.deepEqual(order, ['invited', 'joining', 'cancelled'])
    else { assert.deepEqual(joined, { status: 409, body: { error: 'run_terminal' } }); assert.deepEqual(order, ['invited', 'cancelled']) }
  }
})

test('watchdog racing a heartbeat: a failed run never also records a newer heartbeat', { skip }, async () => {
  for (let i = 0; i < 15; i += 1) {
    const { run, ev } = await dispatched()
    await ev('joining')
    await pool.query(`UPDATE meeting_bot_runs SET last_event_at = now() - interval '10 minutes' WHERE id = $1`, [run.id])
    const [hb] = await Promise.all([ev('joining'), runWatchdog(deps)])
    const row = (await pool.query(`SELECT state, last_event_at FROM meeting_bot_runs WHERE id = $1`, [run.id])).rows[0]
    if (row.state === 'failed') assert.notEqual(hb.status, 204, `iteration ${i}: heartbeat accepted on a failed run`)
    else assert.equal(hb.status, 204)
  }
})
