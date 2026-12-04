// Meeting bot runs: the platform half of contract.md. All state changes go through
// here, each one in a transaction with the run row locked (SELECT ... FOR UPDATE)
// and an event row written alongside.
import {
  BOT_OWNED_STATES, BotRunEvent, MEETING_BOT_CONTRACT_VERSION, canTransition, parseMeetingUrl,
  type BotDispatchRequest, type BotFailureReason, type BotRunState, type CreateBotRunRequest,
} from '@semaje/schemas'
import { bossDb, type Queryable, type TxRunner } from './db.ts'
import { deriveRunToken, safeEqual } from './tokens.ts'

export const QUEUE_DISPATCH = 'meeting-bot-dispatch'
export const QUEUE_WATCHDOG = 'meeting-bot-watchdog'
export const QUEUE_CALENDAR = 'calendar-poll'
export const QUEUE_TRANSCRIBE = 'transcribe'

export const DEFAULT_BOT_NAME = 'semaje notetaker'
export const DISPATCH_WINDOW_SEC = 600         // bot must accept within startsAt + 10 min
export const DISPATCH_LEAD_SEC = 60            // dispatch 60 s before the start time
export const DISPATCH_RETRY_DELAY_SEC = 30
export const HEARTBEAT_TIMEOUT_SEC = 180
export const CLAIM_SILENCE_SEC = 120
export const TERMINAL_GRACE_SEC = 600
export const TERMINAL: readonly BotRunState[] = ['complete', 'failed', 'cancelled']
const BOT_ACTIVE: readonly BotRunState[] = ['joining', 'lobby', 'joined', 'recording']

/** pg-boss send, narrowed to what we use. */
export type SendFn = (name: string, data: object, options: Record<string, unknown>) => Promise<string | null>

export interface RunDeps {
  tx: TxRunner
  q: Queryable
  send: SendFn
}

export const PUBLIC_RUN_COLUMNS = `id, provider, join_url, title, bot_name, starts_at, state, failure_reason, error,
  job_id, transcript_id, feed_id, created_at, updated_at, started_at, finished_at`

export type RunRow = Record<string, any> & { id: string, org_id: string, state: BotRunState }

export function publicRun(row: RunRow) {
  const out: Record<string, unknown> = {}
  for (const c of PUBLIC_RUN_COLUMNS.split(',').map(s => s.trim())) out[c] = row[c] ?? null
  return out
}

async function addEvent(q: Queryable, run: { id: string, org_id: string }, e: {
  state: string, reason?: string | null, step?: string | null, detail?: string | null, source: 'bot' | 'platform',
}) {
  await q.query(
    `INSERT INTO meeting_bot_run_events (run_id, org_id, state, reason, step, detail, source) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [run.id, run.org_id, e.state, e.reason ?? null, e.step ?? null, e.detail ?? null, e.source],
  )
}

async function lockRun(q: Queryable, id: string, orgId?: string): Promise<RunRow | null> {
  const res = orgId
    ? await q.query<RunRow>(`SELECT * FROM meeting_bot_runs WHERE id = $1 AND org_id = $2 FOR UPDATE`, [id, orgId])
    : await q.query<RunRow>(`SELECT * FROM meeting_bot_runs WHERE id = $1 FOR UPDATE`, [id])
  return res.rows[0] ?? null
}

async function enqueueDispatch(q: Queryable, send: SendFn, runId: string, scheduleRev: number, startsAt: Date | null) {
  const at = startsAt ? new Date(startsAt.getTime() - DISPATCH_LEAD_SEC * 1000) : new Date()
  await send(QUEUE_DISPATCH, { runId, scheduleRev }, {
    db: bossDb(q),
    startAfter: at > new Date() ? at : new Date(),
    retryLimit: Math.ceil((DISPATCH_WINDOW_SEC + DISPATCH_LEAD_SEC) / DISPATCH_RETRY_DELAY_SEC) + 2,
    retryDelay: DISPATCH_RETRY_DELAY_SEC,
    singletonKey: `${runId}:${scheduleRev}`,
  })
}

// ── Create ────────────────────────────────────────────────────

export interface CreateRunInput {
  orgId: string
  createdBy: string | null
  req: CreateBotRunRequest
  feedId?: string
  externalUid?: string
}

export class RunInputError extends Error { status = 400 }

/** Creates an invited run and its dispatch job in one transaction. */
export async function createRun(deps: RunDeps, input: CreateRunInput, q?: Queryable): Promise<RunRow> {
  const parsed = parseMeetingUrl(input.req.joinUrl)
  if (!parsed) throw new RunInputError('Use a Google Meet, Microsoft Teams, or Zoom meeting link (https).')
  if (input.req.provider && input.req.provider !== parsed.provider) throw new RunInputError(`This link is ${parsed.provider}, not ${input.req.provider}.`)
  const startsAt = input.req.startsAt ? new Date(input.req.startsAt) : null
  const work = async (tq: Queryable) => {
    const row = (await tq.query<RunRow>(
      `INSERT INTO meeting_bot_runs
         (org_id, created_by, calendar_event_id, provider, join_url, title, bot_name, starts_at,
          dispatch_deadline_at, feed_id, external_uid, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($8, now()) + make_interval(secs => $9), $10, $11, 'invited')
       RETURNING *`,
      [input.orgId, input.createdBy, input.externalUid ?? '', parsed.provider, parsed.url,
        input.req.title ?? '', input.req.botName ?? DEFAULT_BOT_NAME, startsAt, DISPATCH_WINDOW_SEC,
        input.feedId ?? null, input.externalUid ?? null],
    )).rows[0]
    await addEvent(tq, row, { state: 'invited', step: input.feedId ? 'calendar.invited' : 'platform.invited', source: 'platform' })
    await enqueueDispatch(tq, deps.send, row.id, row.schedule_rev, startsAt)
    return row
  }
  return q ? work(q) : deps.tx(work)
}

// ── Reads ─────────────────────────────────────────────────────

export async function listRuns(q: Queryable, orgId: string) {
  const res = await q.query<RunRow>(
    `SELECT * FROM meeting_bot_runs WHERE org_id = $1 ORDER BY created_at DESC LIMIT 50`, [orgId])
  return res.rows.map(publicRun)
}

export async function getRunWithEvents(q: Queryable, orgId: string, id: string) {
  const run = (await q.query<RunRow>(`SELECT * FROM meeting_bot_runs WHERE org_id = $1 AND id = $2`, [orgId, id])).rows[0]
  if (!run) return null
  const events = (await q.query(
    `SELECT state, reason, detail, step, at FROM meeting_bot_run_events WHERE run_id = $1 ORDER BY id ASC`, [id])).rows
  return { run: publicRun(run), events }
}

// ── Failure helper ────────────────────────────────────────────

async function failLocked(q: Queryable, run: RunRow, reason: BotFailureReason, detail: string, step: string, source: 'bot' | 'platform') {
  const row = (await q.query<RunRow>(
    `UPDATE meeting_bot_runs SET state = 'failed', failure_reason = $2, error = $3, terminal_at = now(),
       finished_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
    [run.id, reason, detail.slice(0, 2000)],
  )).rows[0]
  await addEvent(q, run, { state: 'failed', reason, detail, step, source })
  return row
}

export async function failRun(deps: RunDeps, runId: string, reason: BotFailureReason, detail: string, step: string) {
  return deps.tx(async q => {
    const run = await lockRun(q, runId)
    if (!run || TERMINAL.includes(run.state)) return null
    return failLocked(q, run, reason, detail, step, 'platform')
  })
}

/** Fails a run only if it is still the exact dispatch attempt we think it is (invited, same rev, same claim). */
async function failDispatch(deps: RunDeps, runId: string, rev: number, dispatchId: string | null, reason: BotFailureReason, detail: string, step: string) {
  return deps.tx(async q => {
    const run = await lockRun(q, runId)
    if (!run || run.state !== 'invited' || run.schedule_rev !== rev) return null
    if (dispatchId !== null && run.dispatch_id !== dispatchId) return null
    return failLocked(q, run, reason, detail, step, 'platform')
  })
}

// ── Dispatch (worker) ─────────────────────────────────────────

export interface BotClient {
  configured: boolean
  dispatch(body: BotDispatchRequest): Promise<{ status: number, body?: any }>
  stop(runId: string): Promise<{ status: number }>
  status(): Promise<{ status: number, body?: any }>
}

export interface DispatchEnv {
  secret: string | null
  callbackBaseUrl: string
}

export class RetryDispatch extends Error {}

export async function resolveOwner(q: Queryable, orgId: string, createdBy: string | null): Promise<string | null> {
  if (createdBy) {
    const m = await q.query(`SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2`, [orgId, createdBy])
    if (m.rows[0]) return createdBy
  }
  const admin = await q.query<{ user_id: string }>(
    `SELECT user_id FROM memberships WHERE org_id = $1 AND role IN ('owner','admin') ORDER BY created_at ASC LIMIT 1`, [orgId])
  return admin.rows[0]?.user_id ?? null
}

/**
 * pg-boss handler body for one dispatch job. Returns what happened; throws RetryDispatch
 * when the bot is busy or unreachable (pg-boss retries until the deadline).
 */
export async function dispatchRun(deps: RunDeps, bot: BotClient, env: DispatchEnv, job: { runId: string, scheduleRev: number }):
  Promise<'skipped' | 'dispatched' | 'failed'> {
  if (!bot.configured || !env.secret) {
    const failed = await failDispatch(deps, job.runId, job.scheduleRev, null, 'bot_unavailable',
      'The meeting bot is not configured (SEMAJE_MEETING_BOT_URL / SEMAJE_MEETING_BOT_SECRET).', 'dispatch.not_configured')
    return failed ? 'failed' : 'skipped'
  }
  const claim = await deps.tx(async q => {
    const run = await lockRun(q, job.runId)
    if (!run || run.state !== 'invited' || run.schedule_rev !== job.scheduleRev) return { kind: 'skip' as const }
    if (new Date(run.dispatch_deadline_at) < new Date()) {
      await failLocked(q, run, 'bot_unavailable', 'No meeting bot accepted the run before its deadline.', 'dispatch.deadline', 'platform')
      return { kind: 'failed' as const }
    }
    const owner = await resolveOwner(q, run.org_id, run.created_by)
    if (!owner) {
      await failLocked(q, run, 'owner_unavailable', 'The person who scheduled this run left the workspace and there is no admin to run it as.', 'dispatch.owner', 'platform')
      return { kind: 'failed' as const }
    }
    const claimed = (await q.query<RunRow>(
      `UPDATE meeting_bot_runs SET dispatch_id = COALESCE(dispatch_id, gen_random_uuid()), updated_at = now()
       WHERE id = $1 RETURNING *`, [run.id])).rows[0]
    return { kind: 'claimed' as const, run: claimed }
  })
  if (claim.kind === 'skip') return 'skipped'
  if (claim.kind === 'failed') return 'failed'
  const run = claim.run
  const body: BotDispatchRequest = {
    contractVersion: MEETING_BOT_CONTRACT_VERSION,
    runId: run.id,
    dispatchId: run.dispatch_id,
    provider: run.provider,
    joinUrl: run.join_url,
    botName: run.bot_name,
    callbackBaseUrl: env.callbackBaseUrl,
    runToken: deriveRunToken(env.secret, run.id, run.dispatch_id),
    lobbyTimeoutSec: run.lobby_timeout_sec,
    maxDurationSec: run.max_duration_sec,
    aloneTimeoutSec: run.alone_timeout_sec,
  }
  let res: { status: number, body?: any }
  try {
    res = await bot.dispatch(body)
  } catch (e: any) {
    throw new RetryDispatch(`bot unreachable: ${e?.message || e}`)
  }
  if (res.status === 202) {
    await deps.q.query(
      `UPDATE meeting_bot_runs SET dispatched_at = COALESCE(dispatched_at, now()), updated_at = now()
       WHERE id = $1 AND dispatch_id = $2`, [run.id, run.dispatch_id])
    return 'dispatched'
  }
  if (res.status === 409 || res.status >= 500) throw new RetryDispatch(`bot busy or failing (HTTP ${res.status})`)
  const failed = await failDispatch(deps, run.id, run.schedule_rev, run.dispatch_id, 'bot_unavailable',
    `The meeting bot rejected the run (HTTP ${res.status}).`, 'dispatch.rejected')
  return failed ? 'failed' : 'skipped'
}

// ── Token check shared by both callbacks ──────────────────────

type AuthResult = { ok: true } | { ok: false, status: 401 } | { ok: false, status: 409, error: 'run_terminal' | 'superseded' }

export function checkCallbackAuth(run: RunRow | null, token: string, secret: string | null, dispatchId: string | null, instanceId: string | null, now = new Date()): AuthResult {
  if (!run || !secret || !run.dispatch_id || !token) return { ok: false, status: 401 }
  if (dispatchId && dispatchId !== run.dispatch_id) return { ok: false, status: 401 }
  if (!safeEqual(token, deriveRunToken(secret, run.id, run.dispatch_id))) return { ok: false, status: 401 }
  const base = new Date(run.dispatched_at || run.dispatch_deadline_at || run.created_at).getTime()
  const cap = base + (run.lobby_timeout_sec + run.max_duration_sec + 7200) * 1000
  if (now.getTime() > cap) return { ok: false, status: 401 }
  if (TERMINAL.includes(run.state)) {
    const since = now.getTime() - new Date(run.terminal_at || run.updated_at).getTime()
    return since <= TERMINAL_GRACE_SEC * 1000 ? { ok: false, status: 409, error: 'run_terminal' } : { ok: false, status: 401 }
  }
  if (run.bot_instance_id && instanceId && run.bot_instance_id !== instanceId) return { ok: false, status: 409, error: 'superseded' }
  return { ok: true }
}

// ── Bot events ────────────────────────────────────────────────

export type CallbackResult = { status: 204 } | { status: 202, body: object } | { status: 401 } | { status: 400, body: object }
  | { status: 409, body: { error: string } }

export async function applyBotEvent(deps: RunDeps, secret: string | null, runId: string, token: string, raw: unknown): Promise<CallbackResult> {
  const parsed = BotRunEvent.safeParse(raw)
  if (!parsed.success) return { status: 400, body: { error: 'invalid_event', issues: parsed.error.issues } }
  const ev = parsed.data
  return deps.tx(async q => {
    const run = await lockRun(q, runId)
    const auth = checkCallbackAuth(run, token, secret, ev.dispatchId, ev.botInstanceId)
    if (!auth.ok) return auth.status === 401 ? { status: 401 } : { status: 409, body: { error: auth.error } }
    const r = run as RunRow
    if (!r.bot_instance_id) {
      // First report from any instance must open the run; it claims ownership.
      if (r.state !== 'invited' || !['joining', 'failed'].includes(ev.state)) return { status: 409, body: { error: 'illegal_transition' } }
      // A bot that reports has accepted the dispatch, even if its 202 was lost on the way back.
      await q.query(`UPDATE meeting_bot_runs SET bot_instance_id = $2, dispatched_at = COALESCE(dispatched_at, now()) WHERE id = $1`, [r.id, ev.botInstanceId])
    }
    if (ev.seq <= r.last_seq) return { status: 204 }
    if (ev.state === r.state) {
      await q.query(`UPDATE meeting_bot_runs SET last_seq = $2, last_event_at = now() WHERE id = $1`, [r.id, ev.seq])
      return { status: 204 }
    }
    if (!BOT_OWNED_STATES.includes(r.state) || !canTransition(r.state, ev.state)) {
      return { status: 409, body: { error: 'illegal_transition' } }
    }
    const failed = ev.state === 'failed'
    await q.query(
      `UPDATE meeting_bot_runs SET state = $2, last_seq = $3, last_event_at = now(), updated_at = now(),
         failure_reason = CASE WHEN $4::text IS NOT NULL THEN $4 ELSE failure_reason END,
         error = CASE WHEN $5::boolean THEN $6 ELSE error END,
         started_at = CASE WHEN $2 = 'joined' THEN COALESCE(started_at, now()) ELSE started_at END,
         terminal_at = CASE WHEN $5::boolean THEN now() ELSE terminal_at END,
         finished_at = CASE WHEN $5::boolean THEN now() ELSE finished_at END
       WHERE id = $1`,
      [r.id, ev.state, ev.seq, failed ? ev.reason : null, failed, ev.detail ?? null],
    )
    await addEvent(q, r, { state: ev.state, reason: ev.reason, step: ev.step, detail: ev.detail, source: 'bot' })
    return { status: 204 }
  })
}

// ── Audio upload ──────────────────────────────────────────────

export interface AudioStore {
  put(key: string, body: Buffer, mime: string): Promise<void>
  delete?(key: string): Promise<void>
  keyFor(orgId: string, blobId: string, ext: string): string
}

/**
 * Cheap read-only gate run BEFORE the audio body is read, so unauthenticated or misdirected uploads
 * never get buffered. acceptAudio re-checks everything under the row lock.
 */
export async function preAuthorizeAudio(q: Queryable, secret: string | null, runId: string, token: string, instanceId: string):
  Promise<{ ok: true } | { ok: false, status: 401 | 409, body?: object }> {
  if (!instanceId) return { ok: false, status: 401 }
  const run = (await q.query<RunRow>(`SELECT * FROM meeting_bot_runs WHERE id = $1`, [runId])).rows[0] ?? null
  const auth = checkCallbackAuth(run, token, secret, null, instanceId)
  if (!auth.ok) {
    // A terminal run inside its grace window may still answer a replay of an accepted upload.
    if (auth.status === 409 && auth.error === 'run_terminal' && run?.job_id && run.bot_instance_id === instanceId) return { ok: true }
    return auth.status === 401 ? { ok: false, status: 401 } : { ok: false, status: 409, body: { error: auth.error } }
  }
  if (run!.bot_instance_id !== instanceId) return { ok: false, status: 409, body: { error: 'superseded' } }
  if (!['joined', 'recording', 'processing', 'complete'].includes(run!.state)) return { ok: false, status: 409, body: { error: 'illegal_transition' } }
  return { ok: true }
}

export async function acceptAudio(
  deps: RunDeps, secret: string | null, store: AudioStore,
  a: { runId: string, token: string, instanceId: string, body: Buffer, mime: string, durationSec: number | null },
): Promise<CallbackResult> {
  if (!a.instanceId) return { status: 401 }
  // Phase 1: authorize + idempotency without holding a lock during the storage write.
  const pre = (await deps.q.query<RunRow>(`SELECT * FROM meeting_bot_runs WHERE id = $1`, [a.runId])).rows[0] ?? null
  // Idempotent replay of an accepted upload, only ever for the instance that owns the run.
  const replay = (run: RunRow) => run.job_id && run.audio_blob_id && run.bot_instance_id === a.instanceId
    && (['processing', 'complete'].includes(run.state) || (run.state === 'failed' && run.failure_reason === 'transcription_failed'))
    ? { status: 202 as const, body: { runId: run.id, state: run.state === 'complete' ? 'complete' : 'processing', jobId: run.job_id } } : null
  const auth = checkCallbackAuth(pre, a.token, secret, null, a.instanceId)
  if (!auth.ok) {
    if (auth.status === 409 && auth.error === 'run_terminal' && pre && replay(pre)) return replay(pre)!
    return auth.status === 401 ? { status: 401 } : { status: 409, body: { error: auth.error } }
  }
  if (replay(pre!)) return replay(pre!)!
  if (!pre!.bot_instance_id || pre!.bot_instance_id !== a.instanceId) return { status: 409, body: { error: 'superseded' } }
  if (!['joined', 'recording'].includes(pre!.state)) return { status: 409, body: { error: 'illegal_transition' } }
  if (!a.body.length) return { status: 400, body: { error: 'empty_audio' } }

  const blobId = crypto.randomUUID()
  const key = store.keyFor(pre!.org_id, blobId, 'ogg')
  await store.put(key, a.body, a.mime || 'audio/ogg')

  const out = await deps.tx(async q => {
    const run = await lockRun(q, a.runId)
    const again = checkCallbackAuth(run, a.token, secret, null, a.instanceId)
    if (!again.ok) {
      if (again.status === 409 && again.error === 'run_terminal' && run && replay(run)) return { result: replay(run)!, orphan: true }
      return { result: again.status === 401 ? { status: 401 as const } : { status: 409 as const, body: { error: again.error } }, orphan: true }
    }
    const r = run as RunRow
    if (replay(r)) return { result: replay(r)!, orphan: true }
    if (r.bot_instance_id !== a.instanceId) return { result: { status: 409 as const, body: { error: 'superseded' } }, orphan: true }
    if (!['joined', 'recording'].includes(r.state)) return { result: { status: 409 as const, body: { error: 'illegal_transition' } }, orphan: true }
    const owner = await resolveOwner(q, r.org_id, r.created_by)
    if (!owner) {
      await failLocked(q, r, 'owner_unavailable', 'No workspace member is left to own the transcript.', 'audio.owner', 'platform')
      return { result: { status: 409 as const, body: { error: 'run_terminal' } }, orphan: true }
    }
    if (owner !== r.created_by) await addEvent(q, r, { state: r.state, step: 'audio.owner_fallback', detail: 'Creator left the workspace; transcript owned by an admin.', source: 'platform' })
    await q.query(
      `INSERT INTO audio_blobs (id, org_id, owner_id, storage_key, mime_type, size_bytes) VALUES ($1,$2,$3,$4,$5,$6)`,
      [blobId, r.org_id, owner, key, a.mime || 'audio/ogg', a.body.length],
    )
    const input = {
      audioBlobId: blobId, task: 'meeting', source: 'meeting',
      title: r.title || `${String(r.provider).toUpperCase()} meeting`,
      options: { speakerLabels: true, timestamps: true },
    }
    const job = (await q.query<{ id: string }>(
      `INSERT INTO jobs (org_id, owner_id, type, status, input, webhook_url, ingest_key, capture_meta)
       VALUES ($1, $2, 'transcribe', 'queued', $3, NULL, $4, $5)
       ON CONFLICT (org_id, ingest_key) WHERE ingest_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [r.org_id, owner, JSON.stringify(input), `meeting-bot:${r.id}`,
        JSON.stringify({ meetingBotRunId: r.id, provider: r.provider, durationSec: a.durationSec })],
    )).rows[0]
    let jobId = job?.id
    if (!jobId) {
      // Key already taken. Reuse only a job that really belongs to this run (the API reserves the
      // `meeting-bot:` namespace, so anything else is corruption, not a replay).
      const existing = (await q.query<{ id: string, capture_meta: any }>(
        `SELECT id, capture_meta FROM jobs WHERE org_id = $1 AND ingest_key = $2`, [r.org_id, `meeting-bot:${r.id}`])).rows[0]
      if (!existing || existing.capture_meta?.meetingBotRunId !== r.id) throw new Error(`ingest key meeting-bot:${r.id} is held by an unrelated job`)
      jobId = existing.id
    }
    if (job) await deps.send(QUEUE_TRANSCRIBE, { jobId }, { db: bossDb(q) })
    await q.query(
      `UPDATE meeting_bot_runs SET state = 'processing', job_id = $2, audio_blob_id = $3, last_event_at = now(), updated_at = now()
       WHERE id = $1`, [r.id, jobId, blobId])
    await addEvent(q, r, { state: 'processing', step: 'audio.accepted', detail: a.durationSec ? `${Math.round(a.durationSec)} s of audio` : null, source: 'platform' })
    return { result: { status: 202 as const, body: { runId: r.id, state: 'processing', jobId } }, orphan: false }
  })
  if (out.orphan) await store.delete?.(key).catch(() => {})
  return out.result
}

// ── Transcription outcome (worker) ────────────────────────────

/** Called by the worker after a transcribe job reaches succeeded/failed. Matches by job metadata. */
export async function onTranscribeJobFinished(deps: RunDeps, job: {
  id: string, org_id: string, status: string, transcript_id: string | null, error: string | null, capture_meta?: any,
}) {
  const runId = job.capture_meta?.meetingBotRunId
  if (!runId || !['succeeded', 'failed'].includes(job.status)) return null
  return deps.tx(async q => {
    const run = await lockRun(q, runId)
    // The link must be mutual: same org, and the run points at this job (written in the same
    // transaction as the job row, so there is no window where it is missing).
    if (!run || run.org_id !== job.org_id || run.job_id !== job.id) return null
    if (job.status === 'succeeded') {
      const recovering = run.state === 'failed' && run.failure_reason === 'transcription_failed'
      if (run.state !== 'processing' && !recovering) return run
      if (recovering) await addEvent(q, run, { state: 'processing', step: 'transcribe.retry', detail: 'Transcription retry succeeded.', source: 'platform' })
      const row = (await q.query<RunRow>(
        `UPDATE meeting_bot_runs SET state = 'complete', failure_reason = NULL, error = NULL, transcript_id = $2,
           job_id = $3, terminal_at = now(), finished_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
        [run.id, job.transcript_id, job.id])).rows[0]
      await addEvent(q, run, { state: 'complete', step: 'transcribe.succeeded', source: 'platform' })
      return row
    }
    if (run.state !== 'processing') return run
    return failLocked(q, run, 'transcription_failed', job.error || 'Transcription failed.', 'transcribe.failed', 'platform')
  })
}

// ── User actions ──────────────────────────────────────────────

export async function cancelRun(deps: RunDeps, bot: BotClient, orgId: string, id: string):
  Promise<{ status: 200 | 404 | 409 | 502, run?: object, error?: string }> {
  const out = await deps.tx(async q => {
    const run = await lockRun(q, id, orgId)
    if (!run) return { status: 404 as const }
    if (run.state === 'invited') {
      const row = (await q.query<RunRow>(
        `UPDATE meeting_bot_runs SET state = 'cancelled', terminal_at = now(), finished_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`, [run.id])).rows[0]
      await addEvent(q, run, { state: 'cancelled', step: 'platform.cancelled', source: 'platform' })
      return { status: 200 as const, run: row, stop: Boolean(run.dispatch_id) }
    }
    if (run.state === 'joining' || run.state === 'lobby') {
      // Not admitted yet, nothing recorded: the run ends here. The bot's next event gets
      // 409 run_terminal and it leaves; /stop below makes that immediate.
      const row = (await q.query<RunRow>(
        `UPDATE meeting_bot_runs SET state = 'cancelled', terminal_at = now(), finished_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`, [run.id])).rows[0]
      await addEvent(q, run, { state: 'cancelled', step: 'platform.cancelled_before_admission', source: 'platform' })
      return { status: 200 as const, run: row, stop: true }
    }
    if (BOT_ACTIVE.includes(run.state)) {
      await addEvent(q, run, { state: run.state, step: 'platform.stop_requested', detail: 'Asked the bot to leave and transcribe what it recorded.', source: 'platform' })
      return { status: 200 as const, run, stop: true }
    }
    return { status: 409 as const, error: `Run is already ${run.state}.` }
  })
  if (out.status !== 200) return out
  if (out.stop) {
    const res = await bot.stop(id).catch(() => ({ status: 0 }))
    // 404 = the bot no longer has this run (already left): fine. Anything else on an ACTIVE run means
    // the bot may still be in the meeting, so say so and let the user retry.
    if (res.status !== 204 && res.status !== 404 && out.run.state !== 'cancelled') {
      await deps.q.query(`INSERT INTO meeting_bot_run_events (run_id, org_id, state, step, detail, source) VALUES ($1,$2,$3,'platform.stop_failed',$4,'platform')`,
        [out.run.id, out.run.org_id, out.run.state, `The bot did not confirm it is leaving (HTTP ${res.status || 'unreachable'}).`])
      return { status: 502, run: publicRun(out.run), error: 'The bot did not confirm it is leaving. Try again.' }
    }
  }
  return { status: 200, run: publicRun(out.run) }
}

/** Dispatch now. Idempotent: an already-immediate or active run is returned unchanged. */
export async function startNow(deps: RunDeps, orgId: string, id: string) {
  return deps.tx(async q => {
    const run = await lockRun(q, id, orgId)
    if (!run) return null
    if (run.state !== 'invited') return publicRun(run)
    // Already due and still inside its dispatch window: the pending (or claimed) dispatch stands.
    const immediate = (!run.starts_at || new Date(run.starts_at) <= new Date()) && new Date(run.dispatch_deadline_at) > new Date()
    if (immediate) return publicRun(run)
    const row = await rescheduleLocked(q, deps.send, run, new Date())
    return publicRun(row)
  })
}

/** Moves an invited run to a new start; clears any claim (revokes its token). Caller holds the lock. */
export async function rescheduleLocked(q: Queryable, send: SendFn, run: RunRow, startsAt: Date): Promise<RunRow> {
  const row = (await q.query<RunRow>(
    `UPDATE meeting_bot_runs SET schedule_rev = schedule_rev + 1, starts_at = $2, dispatch_id = NULL, dispatched_at = NULL,
       bot_instance_id = NULL, last_seq = 0, dispatch_deadline_at = $2::timestamptz + make_interval(secs => $3), updated_at = now()
     WHERE id = $1 RETURNING *`, [run.id, startsAt, DISPATCH_WINDOW_SEC])).rows[0]
  await addEvent(q, run, { state: 'invited', step: 'platform.rescheduled', detail: `Start ${startsAt.toISOString()}`, source: 'platform' })
  await enqueueDispatch(q, send, row.id, row.schedule_rev, startsAt)
  return row
}

// ── Watchdog (worker, every minute) ───────────────────────────

export async function runWatchdog(deps: RunDeps): Promise<Record<string, number>> {
  const q = deps.q
  const sweep = async (reason: BotFailureReason, detail: string, step: string, where: string) => {
    const res = await q.query(
      `WITH f AS (
         UPDATE meeting_bot_runs SET state = 'failed', failure_reason = $1, error = $2, terminal_at = now(),
           finished_at = now(), updated_at = now()
         WHERE ${where} RETURNING id, org_id)
       INSERT INTO meeting_bot_run_events (run_id, org_id, state, reason, detail, step, source)
       SELECT id, org_id, 'failed', $1, $2, $3, 'platform' FROM f RETURNING run_id`,
      [reason, detail, step])
    return res.rows.length
  }
  const out: Record<string, number> = {}
  out.unclaimed = await sweep('bot_unavailable', 'No meeting bot accepted the run before its deadline.', 'watchdog.deadline',
    `state = 'invited' AND dispatch_deadline_at < now() AND (dispatched_at IS NULL OR dispatched_at < now() - interval '${CLAIM_SILENCE_SEC} seconds')`)
  out.silentClaim = await sweep('bot_crashed', 'The bot accepted the run but never reported back.', 'watchdog.silent_claim',
    `state = 'invited' AND dispatched_at < now() - interval '${CLAIM_SILENCE_SEC} seconds'`)
  out.silent = await sweep('bot_crashed', 'The bot stopped sending heartbeats.', 'watchdog.heartbeat',
    `state IN ('joining','lobby','joined','recording') AND COALESCE(last_event_at, dispatched_at, updated_at) < now() - interval '${HEARTBEAT_TIMEOUT_SEC} seconds'`)
  out.overdue = await sweep('upload_failed', 'The recording never reached semaje.', 'watchdog.overdue',
    `state IN ('joining','lobby','joined','recording') AND COALESCE(dispatched_at, dispatch_deadline_at) + make_interval(secs => lobby_timeout_sec + max_duration_sec + 900) < now()`)
  // Reconcile processing runs whose job finished while the worker hook was missed.
  const stuck = await q.query<{ id: string, org_id: string, status: string, transcript_id: string | null, error: string | null, capture_meta: any }>(
    `SELECT j.id, j.org_id, j.status, j.transcript_id, j.error, j.capture_meta FROM meeting_bot_runs r JOIN jobs j ON j.id = r.job_id
     WHERE r.updated_at < now() - interval '2 minutes' AND (
       (r.state = 'processing' AND j.status IN ('succeeded','failed'))
       OR (r.state = 'failed' AND r.failure_reason = 'transcription_failed' AND j.status = 'succeeded'))`)
  out.reconciled = 0
  for (const job of stuck.rows) if (await onTranscribeJobFinished(deps, job)) out.reconciled += 1
  return out
}
