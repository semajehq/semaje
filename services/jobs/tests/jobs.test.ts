// Gate tests: job state machine + webhook payload shape. Pure, no DB/queue.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canTransition, assertTransition, buildWebhookPayload,
  nextWebhookDelayMs, signWebhookBody, verifyWebhookSignature,
} from '../src/state.ts'

test('legal transitions', () => {
  assert.equal(canTransition('queued', 'running'), true)
  assert.equal(canTransition('queued', 'canceled'), true)
  assert.equal(canTransition('running', 'succeeded'), true)
  assert.equal(canTransition('running', 'failed'), true)
  assert.equal(canTransition('failed', 'queued'), true) // manual retry
})

test('illegal transitions throw', () => {
  assert.equal(canTransition('queued', 'succeeded'), false)   // must run first
  assert.equal(canTransition('succeeded', 'running'), false)  // terminal
  assert.equal(canTransition('canceled', 'queued'), false)    // terminal
  assert.throws(() => assertTransition('succeeded', 'failed'), /Illegal job transition/)
})

test('webhook payload has the stable contract shape', () => {
  const p = buildWebhookPayload({
    id: 'job-1', status: 'succeeded' as never, transcript_id: 't-1', error: null,
  })
  assert.equal(p.event, 'job.succeeded')
  assert.equal(p.jobId, 'job-1')
  assert.equal(p.transcriptId, 't-1')
  assert.equal(p.error, null)
  assert.ok(!Number.isNaN(Date.parse(p.ts)))
  assert.deepEqual(Object.keys(p).sort(), ['error', 'event', 'jobId', 'status', 'transcriptId', 'ts'])
})

test('failed webhook payload carries the error', () => {
  const p = buildWebhookPayload({
    id: 'job-2', status: 'failed' as never, transcript_id: null, error: 'stt unreachable',
  })
  assert.equal(p.event, 'job.failed')
  assert.equal(p.error, 'stt unreachable')
  assert.equal(p.transcriptId, null)
})

test('webhook signatures are HMAC timestamped and verified with tolerance', () => {
  const body = JSON.stringify({ event: 'job.succeeded' })
  const header = signWebhookBody(body, 'secret', 1_000)
  const realNow = Date.now
  Date.now = () => 1_100_000
  try {
    assert.equal(verifyWebhookSignature(body, header, 'secret'), true)
    assert.equal(verifyWebhookSignature(body, header, 'wrong'), false)
  } finally {
    Date.now = realNow
  }
})

test('webhook retry delay backs off with a cap', () => {
  assert.equal(nextWebhookDelayMs(0), 1000)
  assert.equal(nextWebhookDelayMs(3), 8000)
  assert.equal(nextWebhookDelayMs(20), 60000)
})

test('public job creation cannot use the meeting-bot key namespace or forge a run link', async () => {
  const { enqueueTranscribeJob } = await import('../src/index.ts')
  const principal = { userId: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222', role: 'owner' as const, scopes: [], via: 'jwt' as const }
  const input = { audioBlobId: '33333333-3333-4333-8333-333333333333', task: 'transcription' as const, options: {}, source: 'upload' as const }
  const never = { query() { throw new Error('must not reach the database') } } as any
  await assert.rejects(enqueueTranscribeJob(principal, input, null, { idempotencyKey: 'meeting-bot:abc' }, never), /reserved/)
  const seen: unknown[][] = []
  // enqueue inserts inside a transaction that also locks the audio blob: the fake hands out itself as the client.
  const fake: any = {
    async query(_t: string, v: unknown[] = []) { seen.push(v); return { rows: [{ count: 0, id: 'j1' }], rowCount: 1 } },
    async connect() { return { query: fake.query, release() {} } },
  }
  await enqueueTranscribeJob(principal, input, null, { captureMeta: { meetingBotRunId: 'x', note: 'ok' } }, fake).catch(() => {})
  const insert = seen.find(v => typeof v[5] === 'string' && String(v[5]).includes('note'))
  assert.ok(insert, 'insert ran')
  assert.doesNotMatch(String(insert![5]), /meetingBotRunId/)
})

test('worker polling interval: 1 s default, configurable, never below the pg-boss minimum of 0.5 s', async () => {
  const { jobPollIntervalSec } = await import('../src/worker.ts')
  assert.equal(jobPollIntervalSec({}), 1)
  assert.equal(jobPollIntervalSec({ JOB_POLL_INTERVAL_SEC: '0.5' }), 0.5)
  assert.equal(jobPollIntervalSec({ JOB_POLL_INTERVAL_SEC: '5' }), 5)
  assert.equal(jobPollIntervalSec({ JOB_POLL_INTERVAL_SEC: '0.1' }), 1)
  assert.equal(jobPollIntervalSec({ JOB_POLL_INTERVAL_SEC: 'x' }), 1)
})
