// Run lifecycle against real Postgres (PGlite) with every migration applied.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { BotDispatchRequest } from '@semaje/schemas'
import { makeDb, type TestDb } from './pglite.ts'
import {
  QUEUE_DISPATCH, QUEUE_TRANSCRIBE, RetryDispatch, acceptAudio, applyBotEvent, cancelRun, createRun, dispatchRun,
  getRunWithEvents, onTranscribeJobFinished, runWatchdog, startNow, type AudioStore, type BotClient,
} from '../src/runs.ts'
import { deriveRunToken } from '../src/tokens.ts'

const SECRET = 's'.repeat(40)
const ENV = { secret: SECRET, callbackBaseUrl: 'http://api:3001' }
const MEET = 'https://meet.google.com/abc-defg-hij'
let db: TestDb

before(async () => { db = await makeDb() })
after(async () => { await db.close() })

function fakeBot(status = 202) {
  const calls: { dispatch: BotDispatchRequest[], stop: string[] } = { dispatch: [], stop: [] }
  const bot: BotClient & { calls: typeof calls, next: number } = {
    configured: true, calls, next: status,
    async dispatch(body) { calls.dispatch.push(body); return { status: bot.next } },
    async stop(id) { calls.stop.push(id); return { status: 204 } },
    async status() { return { status: 200 } },
  }
  return bot
}

function fakeStore() {
  const objects = new Map<string, Buffer>()
  const store: AudioStore & { objects: typeof objects } = {
    objects,
    async put(k, b) { objects.set(k, b) },
    async delete(k) { objects.delete(k) },
    keyFor: (org, id, ext) => `${org}/${id}.${ext}`,
  }
  return store
}

async function newRun(extra: Record<string, unknown> = {}) {
  return createRun(db, { orgId: db.orgId, createdBy: db.userId, req: { joinUrl: MEET, title: 'Standup', ...extra } })
}

async function dispatched() {
  const run = await newRun()
  const bot = fakeBot()
  assert.equal(await dispatchRun(db, bot, ENV, { runId: run.id, scheduleRev: run.schedule_rev }), 'dispatched')
  const body = bot.calls.dispatch[0]
  let seq = 0
  const ev = (state: string, extra: Record<string, unknown> = {}, instance = 'bot-a') => applyBotEvent(db, SECRET, run.id, body.runToken, {
    contractVersion: 1, dispatchId: body.dispatchId, botInstanceId: instance, seq: ++seq, state, at: new Date().toISOString(), ...extra,
  })
  return { run, bot, body, ev, setSeq: (n: number) => { seq = n } }
}

async function state(id: string) {
  return (await db.q.query(`SELECT * FROM meeting_bot_runs WHERE id = $1`, [id])).rows[0]
}

// ── create ──

test('create writes an invited run, an event, and a same-transaction dispatch job', async () => {
  const before = db.sent.length
  const run = await newRun()
  assert.equal(run.state, 'invited')
  assert.equal(run.provider, 'meet')
  const job = db.sent[before]
  assert.equal(job.name, QUEUE_DISPATCH)
  assert.deepEqual(job.data, { runId: run.id, scheduleRev: 1 })
  assert.ok(job.options.db, 'dispatch job must go through the transaction')
  assert.equal(job.options.singletonKey, `${run.id}:1`)
  const ev = await getRunWithEvents(db.q, db.orgId, run.id)
  assert.deepEqual(ev!.events.map((e: any) => e.state), ['invited'])
})

test('scheduled runs dispatch 60 s before start and get a deadline 10 min after', async () => {
  const startsAt = new Date(Date.now() + 3_600_000)
  const before = db.sent.length
  const run = await newRun({ startsAt: startsAt.toISOString() })
  assert.equal(new Date(db.sent[before].options.startAfter).getTime(), startsAt.getTime() - 60_000)
  assert.equal(new Date(run.dispatch_deadline_at).getTime(), startsAt.getTime() + 600_000)
})

test('create rejects non-meeting URLs and provider mismatches', async () => {
  await assert.rejects(newRun({ joinUrl: 'https://example.com/x' }), /Meet, Microsoft Teams, or Zoom/)
  await assert.rejects(newRun({ provider: 'zoom' }), /This link is meet/)
})

// ── dispatch ──

test('dispatch sends a contract-valid body with a derived token and records acceptance', async () => {
  const { run, body } = await dispatched()
  assert.ok(BotDispatchRequest.safeParse(body).success)
  const row = await state(run.id)
  assert.equal(body.dispatchId, row.dispatch_id)
  assert.equal(body.runToken, deriveRunToken(SECRET, run.id, row.dispatch_id))
  assert.ok(row.dispatched_at)
})

test('busy bot: retry keeps the same dispatch id and token, and does not mark acceptance', async () => {
  const run = await newRun()
  const bot = fakeBot(409)
  await assert.rejects(dispatchRun(db, bot, ENV, { runId: run.id, scheduleRev: 1 }), RetryDispatch)
  assert.equal((await state(run.id)).dispatched_at, null)
  bot.next = 202
  assert.equal(await dispatchRun(db, bot, ENV, { runId: run.id, scheduleRev: 1 }), 'dispatched')
  assert.equal(bot.calls.dispatch[0].dispatchId, bot.calls.dispatch[1].dispatchId)
  assert.equal(bot.calls.dispatch[0].runToken, bot.calls.dispatch[1].runToken)
})

test('unreachable bot is retried, a 400 fails the run, a missing config fails fast', async () => {
  const r1 = await newRun()
  const down: BotClient = { ...fakeBot(), async dispatch() { throw new Error('ECONNREFUSED') } }
  await assert.rejects(dispatchRun(db, down, ENV, { runId: r1.id, scheduleRev: 1 }), RetryDispatch)
  const r2 = await newRun()
  assert.equal(await dispatchRun(db, fakeBot(400), ENV, { runId: r2.id, scheduleRev: 1 }), 'failed')
  assert.equal((await state(r2.id)).failure_reason, 'bot_unavailable')
  const r3 = await newRun()
  assert.equal(await dispatchRun(db, { ...fakeBot(), configured: false }, ENV, { runId: r3.id, scheduleRev: 1 }), 'failed')
})

test('stale schedule revisions and non-invited runs are skipped', async () => {
  const { run, bot } = await dispatched()
  assert.equal(await dispatchRun(db, bot, ENV, { runId: run.id, scheduleRev: 1 }), 'dispatched') // still invited: idempotent resend
  const r2 = await newRun()
  assert.equal(await dispatchRun(db, bot, ENV, { runId: r2.id, scheduleRev: 7 }), 'skipped')
})

test('dispatch past the deadline fails with bot_unavailable', async () => {
  const run = await newRun()
  await db.q.query(`UPDATE meeting_bot_runs SET dispatch_deadline_at = now() - interval '1 minute' WHERE id = $1`, [run.id])
  assert.equal(await dispatchRun(db, fakeBot(), ENV, { runId: run.id, scheduleRev: 1 }), 'failed')
  assert.equal((await state(run.id)).failure_reason, 'bot_unavailable')
})

test('dispatch fails with owner_unavailable when nobody in the org can own the job', async () => {
  const org = (await db.q.query(`INSERT INTO orgs (name) VALUES ('Empty') RETURNING id`)).rows[0].id
  const run = await createRun(db, { orgId: org, createdBy: null, req: { joinUrl: MEET } })
  assert.equal(await dispatchRun(db, fakeBot(), ENV, { runId: run.id, scheduleRev: 1 }), 'failed')
  assert.equal((await state(run.id)).failure_reason, 'owner_unavailable')
})

// ── events ──

test('happy path: joining -> lobby -> joined -> recording, each with an event row', async () => {
  const { run, ev } = await dispatched()
  for (const s of ['joining', 'lobby', 'joined', 'recording']) assert.deepEqual(await ev(s), { status: 204 }, s)
  const row = await state(run.id)
  assert.equal(row.state, 'recording')
  assert.equal(row.bot_instance_id, 'bot-a')
  assert.ok(row.started_at)
  const { events } = (await getRunWithEvents(db.q, db.orgId, run.id))!
  assert.deepEqual(events.map((e: any) => e.state), ['invited', 'joining', 'lobby', 'joined', 'recording'])
})

test('bad token, wrong dispatch id, and unknown run are 401', async () => {
  const { run, body } = await dispatched()
  const base = { contractVersion: 1, dispatchId: body.dispatchId, botInstanceId: 'x', seq: 1, state: 'joining', at: new Date().toISOString() }
  assert.equal((await applyBotEvent(db, SECRET, run.id, 'mbt_wrong', base)).status, 401)
  assert.equal((await applyBotEvent(db, SECRET, run.id, body.runToken, { ...base, dispatchId: crypto.randomUUID() })).status, 401)
  assert.equal((await applyBotEvent(db, SECRET, crypto.randomUUID(), body.runToken, base)).status, 401)
  assert.equal((await applyBotEvent(db, null, run.id, body.runToken, base)).status, 401)
})

test('the first event must open the run with joining (or failed)', async () => {
  const { ev } = await dispatched()
  assert.deepEqual(await ev('recording'), { status: 409, body: { error: 'illegal_transition' } })
})

test('replayed seq is a no-op, same state is a heartbeat, illegal jumps are refused', async () => {
  const { run, ev, setSeq } = await dispatched()
  await ev('joining')
  setSeq(0)
  assert.deepEqual(await ev('lobby'), { status: 204 }) // seq 1 again: replay, not applied
  assert.equal((await state(run.id)).state, 'joining')
  setSeq(5)
  await db.q.query(`UPDATE meeting_bot_runs SET last_event_at = now() - interval '1 hour' WHERE id = $1`, [run.id])
  assert.deepEqual(await ev('joining'), { status: 204 })
  const hb = await state(run.id)
  assert.equal(hb.last_seq, 6)
  assert.ok(Date.now() - new Date(hb.last_event_at).getTime() < 60_000, 'heartbeat refreshes last_event_at')
  assert.deepEqual(await ev('recording'), { status: 409, body: { error: 'illegal_transition' } })
})

test('a second bot instance is superseded, even with a low seq', async () => {
  const { ev, setSeq } = await dispatched()
  await ev('joining', {}, 'bot-a')
  setSeq(0)
  assert.deepEqual(await ev('joining', {}, 'bot-b'), { status: 409, body: { error: 'superseded' } })
})

test('failed events need a reason; a failure ends the run and later events get run_terminal', async () => {
  const { run, ev } = await dispatched()
  await ev('joining')
  assert.equal((await ev('failed')).status, 400)
  assert.deepEqual(await ev('failed', { reason: 'lobby_timeout', detail: 'Nobody admitted the bot' }), { status: 204 })
  const row = await state(run.id)
  assert.equal(row.failure_reason, 'lobby_timeout')
  assert.ok(row.terminal_at)
  assert.deepEqual(await ev('lobby'), { status: 409, body: { error: 'run_terminal' } })
  await db.q.query(`UPDATE meeting_bot_runs SET terminal_at = now() - interval '11 minutes' WHERE id = $1`, [run.id])
  assert.equal((await ev('lobby')).status, 401)
})

// ── audio ──

async function recordingRun() {
  const d = await dispatched()
  await d.ev('joining'); await d.ev('joined'); await d.ev('recording')
  return d
}

test('audio upload: blob, job (same tx, idempotency key, run id in metadata), processing; replay returns the same job', async () => {
  const { run, body } = await recordingRun()
  const store = fakeStore()
  const before = db.sent.length
  const up = () => acceptAudio(db, SECRET, store, { runId: run.id, token: body.runToken, instanceId: 'bot-a', body: Buffer.from('OggS...'), mime: 'audio/ogg', durationSec: 61 })
  const first = await up()
  assert.equal(first.status, 202)
  const jobId = (first as any).body.jobId
  const job = (await db.q.query(`SELECT * FROM jobs WHERE id = $1`, [jobId])).rows[0]
  assert.equal(job.ingest_key, `meeting-bot:${run.id}`)
  assert.equal(job.capture_meta.meetingBotRunId, run.id)
  assert.equal(job.owner_id, db.userId)
  assert.equal(job.input.source, 'meeting')
  assert.equal(db.sent.length, before + 1)
  assert.equal(db.sent[before].name, QUEUE_TRANSCRIBE)
  assert.ok(db.sent[before].options.db)
  assert.equal((await state(run.id)).state, 'processing')
  assert.equal(store.objects.size, 1)

  const second = await up()
  assert.deepEqual((second as any).body, { runId: run.id, state: 'processing', jobId })
  assert.equal(db.sent.length, before + 1, 'replay must not enqueue again')
  assert.equal(store.objects.size, 1, 'replay must not leave an orphan blob')
})

test('audio is refused from a non-owner instance, in the wrong state, or empty', async () => {
  const { run, body, ev } = await dispatched()
  await ev('joining'); await ev('lobby')
  const store = fakeStore()
  const put = (instanceId: string, b = Buffer.from('x')) => acceptAudio(db, SECRET, store, { runId: run.id, token: body.runToken, instanceId, body: b, mime: 'audio/ogg', durationSec: null })
  assert.deepEqual(await put('bot-z'), { status: 409, body: { error: 'superseded' } })
  assert.deepEqual(await put('bot-a'), { status: 409, body: { error: 'illegal_transition' } })
  await ev('joined')
  assert.equal((await put('bot-a', Buffer.alloc(0))).status, 400)
  assert.equal((await put('bot-a')).status, 202, 'joined -> processing is allowed')
})

test('a creator who left the org: the job runs as the oldest admin and an event says so', async () => {
  const { run, body } = await recordingRun()
  await db.q.query(`DELETE FROM memberships WHERE user_id = $1`, [db.userId])
  try {
    const res = await acceptAudio(db, SECRET, fakeStore(), { runId: run.id, token: body.runToken, instanceId: 'bot-a', body: Buffer.from('x'), mime: 'audio/ogg', durationSec: 1 })
    const job = (await db.q.query(`SELECT owner_id FROM jobs WHERE id = $1`, [(res as any).body.jobId])).rows[0]
    assert.equal(job.owner_id, db.adminId)
    const { events } = (await getRunWithEvents(db.q, db.orgId, run.id))!
    assert.ok(events.some((e: any) => e.step === 'audio.owner_fallback'))
  } finally {
    await db.q.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1,$2,'member')`, [db.userId, db.orgId])
  }
})

// ── transcription outcome ──

async function processingRun() {
  const d = await recordingRun()
  const res = await acceptAudio(db, SECRET, fakeStore(), { runId: d.run.id, token: d.body.runToken, instanceId: 'bot-a', body: Buffer.from('x'), mime: 'audio/ogg', durationSec: 5 })
  const jobId = (res as any).body.jobId as string
  const transcript = (await db.q.query(`INSERT INTO transcripts (org_id, owner_id, source) VALUES ($1,$2,'meeting') RETURNING id`, [db.orgId, db.userId])).rows[0].id
  const job = { id: jobId, org_id: db.orgId, transcript_id: transcript, error: null, capture_meta: { meetingBotRunId: d.run.id } }
  return { ...d, job }
}

test('a succeeded job completes the run and links the transcript', async () => {
  const { run, job } = await processingRun()
  await onTranscribeJobFinished(db, { ...job, status: 'succeeded' })
  const row = await state(run.id)
  assert.equal(row.state, 'complete')
  assert.equal(row.transcript_id, job.transcript_id)
})

test('a failed job fails the run; a successful retry recovers it', async () => {
  const { run, job } = await processingRun()
  await onTranscribeJobFinished(db, { ...job, status: 'failed', error: 'stt down' })
  assert.equal((await state(run.id)).failure_reason, 'transcription_failed')
  await onTranscribeJobFinished(db, { ...job, status: 'succeeded' })
  const row = await state(run.id)
  assert.equal(row.state, 'complete')
  assert.equal(row.failure_reason, null)
  const steps = (await getRunWithEvents(db.q, db.orgId, run.id))!.events.map((e: any) => e.step)
  assert.deepEqual(steps.slice(-3), ['transcribe.failed', 'transcribe.retry', 'transcribe.succeeded'])
})

test('jobs without a run id are ignored', async () => {
  assert.equal(await onTranscribeJobFinished(db, { id: crypto.randomUUID(), org_id: db.orgId, status: 'succeeded', transcript_id: null, error: null, capture_meta: {} }), null)
})

// ── user actions ──

test('cancel: invited -> cancelled, and a bot that was already claimed is told to stop and gets run_terminal', async () => {
  const { run, bot, ev } = await dispatched()
  const res = await cancelRun(db, bot, db.orgId, run.id)
  assert.equal(res.status, 200)
  assert.equal((res.run as any).state, 'cancelled')
  assert.deepEqual(bot.calls.stop, [run.id])
  assert.deepEqual(await ev('joining'), { status: 409, body: { error: 'run_terminal' } })
})

test('cancel of an active run asks the bot to leave; past recording it is refused; other orgs get 404', async () => {
  const { run, bot } = await recordingRun()
  const res = await cancelRun(db, bot, db.orgId, run.id)
  assert.equal((res.run as any).state, 'recording')
  assert.deepEqual(bot.calls.stop, [run.id])
  const p = await processingRun()
  assert.equal((await cancelRun(db, bot, db.orgId, p.run.id)).status, 409)
  assert.equal((await cancelRun(db, bot, crypto.randomUUID(), run.id)).status, 404)
})

test('start now moves a future run to now once; repeating it changes nothing', async () => {
  const run = await newRun({ startsAt: new Date(Date.now() + 86_400_000).toISOString() })
  const before = db.sent.length
  const started = await startNow(db, db.orgId, run.id)
  const row = await state(run.id)
  assert.equal(row.schedule_rev, 2)
  assert.equal(db.sent.length, before + 1)
  assert.deepEqual(db.sent[before].data, { runId: run.id, scheduleRev: 2 })
  assert.equal((started as any).state, 'invited')
  await startNow(db, db.orgId, run.id)
  assert.equal((await state(run.id)).schedule_rev, 2)
  assert.equal(db.sent.length, before + 1)
})

test('rescheduling revokes the old dispatch token', async () => {
  const { run, ev } = await dispatched()
  await db.q.query(`UPDATE meeting_bot_runs SET starts_at = now() + interval '1 day', dispatch_deadline_at = now() + interval '1 day' WHERE id = $1`, [run.id])
  await startNow(db, db.orgId, run.id) // future -> moves to now: new revision, claim cleared
  assert.equal((await ev('joining')).status, 401)
})

// ── watchdog ──

test('watchdog fails unclaimed, silently claimed, and silent active runs, and reconciles finished jobs', async () => {
  const unclaimed = await newRun()
  await db.q.query(`UPDATE meeting_bot_runs SET dispatch_deadline_at = now() - interval '1 second' WHERE id = $1`, [unclaimed.id])
  const silentClaim = await dispatched()
  await db.q.query(`UPDATE meeting_bot_runs SET dispatched_at = now() - interval '3 minutes' WHERE id = $1`, [silentClaim.run.id])
  const silent = await recordingRun()
  await db.q.query(`UPDATE meeting_bot_runs SET last_event_at = now() - interval '4 minutes' WHERE id = $1`, [silent.run.id])
  const healthy = await recordingRun()
  const stuck = await processingRun()
  await db.q.query(`UPDATE jobs SET status = 'succeeded', transcript_id = $2 WHERE id = $1`, [stuck.job.id, stuck.job.transcript_id])
  await db.q.query(`UPDATE meeting_bot_runs SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [stuck.run.id])

  const out = await runWatchdog(db)
  assert.ok(out.unclaimed >= 1 && out.silentClaim >= 1 && out.silent >= 1 && out.reconciled >= 1, JSON.stringify(out))
  assert.equal((await state(unclaimed.id)).failure_reason, 'bot_unavailable')
  assert.equal((await state(silentClaim.run.id)).failure_reason, 'bot_crashed')
  assert.equal((await state(silent.run.id)).failure_reason, 'bot_crashed')
  assert.equal((await state(healthy.run.id)).state, 'recording')
  assert.equal((await state(stuck.run.id)).state, 'complete')
  assert.equal((await getRunWithEvents(db.q, db.orgId, silent.run.id))!.events.at(-1).step, 'watchdog.heartbeat')
})

test('two concurrent audio uploads produce one job, one queue send, and no orphan blob', async () => {
  const { run, body } = await recordingRun()
  const store = fakeStore()
  const before = db.sent.length
  const put = () => acceptAudio(db, SECRET, store, { runId: run.id, token: body.runToken, instanceId: 'bot-a', body: Buffer.from('x'), mime: 'audio/ogg', durationSec: 1 })
  const [a, b] = await Promise.all([put(), put()])
  assert.equal(a.status, 202); assert.equal(b.status, 202)
  assert.equal((a as any).body.jobId, (b as any).body.jobId)
  assert.equal(db.sent.length, before + 1)
  assert.equal(store.objects.size, 1)
  const jobs = (await db.q.query(`SELECT count(*)::int n FROM jobs WHERE ingest_key = $1`, [`meeting-bot:${run.id}`])).rows[0].n
  assert.equal(jobs, 1)
})

// ── Codex review regressions (2026-12-04) ──

test('a forged meetingBotRunId (other job, other org) cannot complete or fail a run', async () => {
  const { run, job } = await processingRun()
  assert.equal(await onTranscribeJobFinished(db, { ...job, id: crypto.randomUUID(), status: 'failed' }), null)
  assert.equal(await onTranscribeJobFinished(db, { ...job, org_id: crypto.randomUUID(), status: 'succeeded' }), null)
  assert.equal((await state(run.id)).state, 'processing')
})

test('a finished upload is only replayed to the owning instance', async () => {
  const { run, body } = await recordingRun()
  const put = (instanceId: string) => acceptAudio(db, SECRET, fakeStore(), { runId: run.id, token: body.runToken, instanceId, body: Buffer.from('x'), mime: 'audio/ogg', durationSec: 1 })
  assert.equal((await put('bot-a')).status, 202)
  assert.deepEqual(await put('bot-b'), { status: 409, body: { error: 'superseded' } })
})

test('a late dispatch rejection does not fail a run that was rescheduled meanwhile', async () => {
  const run = await newRun()
  const slow: BotClient = { ...fakeBot(), async dispatch() {
    await db.q.query(`UPDATE meeting_bot_runs SET schedule_rev = schedule_rev + 1, dispatch_id = NULL WHERE id = $1`, [run.id])
    return { status: 400 }
  } }
  assert.equal(await dispatchRun(db, slow, ENV, { runId: run.id, scheduleRev: 1 }), 'skipped')
  assert.equal((await state(run.id)).state, 'invited')
})

test('a missing bot config does not fail a run whose revision moved on', async () => {
  const run = await newRun()
  assert.equal(await dispatchRun(db, { ...fakeBot(), configured: false }, ENV, { runId: run.id, scheduleRev: 9 }), 'skipped')
  assert.equal((await state(run.id)).state, 'invited')
})

test('stopping an active run reports 502 when the bot does not confirm', async () => {
  const { run } = await recordingRun()
  const deaf: BotClient = { ...fakeBot(), async stop() { return { status: 500 } } }
  const res = await cancelRun(db, deaf, db.orgId, run.id)
  assert.equal(res.status, 502)
  const steps = (await getRunWithEvents(db.q, db.orgId, run.id))!.events.map((e: any) => e.step)
  assert.ok(steps.includes('platform.stop_failed'))
})

test('the dispatch deadline also catches a claimed run whose acceptance was never recorded', async () => {
  const run = await newRun()
  await db.q.query(`UPDATE meeting_bot_runs SET dispatch_id = gen_random_uuid(), dispatch_deadline_at = now() - interval '1 second' WHERE id = $1`, [run.id])
  await runWatchdog(db)
  assert.equal((await state(run.id)).failure_reason, 'bot_unavailable')
})

test('a bot that reports after a lost 202 is recorded as accepted', async () => {
  const run = await newRun()
  let body: any
  const lost: BotClient = { ...fakeBot(), async dispatch(b) { body = b; throw new Error('socket hang up') } }
  await assert.rejects(dispatchRun(db, lost, ENV, { runId: run.id, scheduleRev: 1 }), RetryDispatch)
  assert.equal((await state(run.id)).dispatched_at, null)
  await applyBotEvent(db, SECRET, run.id, body.runToken, { contractVersion: 1, dispatchId: body.dispatchId, botInstanceId: 'bot-a', seq: 1, state: 'joining', at: new Date().toISOString() })
  assert.ok((await state(run.id)).dispatched_at)
})

test('watchdog reconciles a processing run whose job FAILED while the hook was missed', async () => {
  const { run, job } = await processingRun()
  await db.q.query(`UPDATE jobs SET status = 'failed', error = 'stt down' WHERE id = $1`, [job.id])
  await db.q.query(`UPDATE meeting_bot_runs SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [run.id])
  await runWatchdog(db)
  assert.equal((await state(run.id)).failure_reason, 'transcription_failed')
})

test('watchdog recovers a transcription_failed run whose retried job succeeded while the hook was missed', async () => {
  const { run, job } = await processingRun()
  await onTranscribeJobFinished(db, { ...job, status: 'failed', error: 'stt down' })
  await db.q.query(`UPDATE jobs SET status = 'succeeded', transcript_id = $2 WHERE id = $1`, [job.id, job.transcript_id])
  await db.q.query(`UPDATE meeting_bot_runs SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [run.id])
  await runWatchdog(db)
  assert.equal((await state(run.id)).state, 'complete')
})

test('cancel before admission (joining/lobby) ends the run; the bot is stopped and its next event is run_terminal', async () => {
  const { run, bot, ev } = await dispatched()
  await ev('joining'); await ev('lobby')
  const res = await cancelRun(db, bot, db.orgId, run.id)
  assert.equal(res.status, 200)
  assert.equal((res.run as any).state, 'cancelled')
  assert.deepEqual(bot.calls.stop, [run.id])
  assert.deepEqual(await ev('lobby'), { status: 409, body: { error: 'run_terminal' } })
})
