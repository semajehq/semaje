// The transcription worker — consumes the queue and runs the full pipeline:
// storage → stt → pipeline routing → (llm?) → transcripts. Progress and
// state land on the user-facing jobs row; webhook fires on terminal states.
import type pg from 'pg'
import { getPool } from '@semaje/db'
import { JobInput } from '@semaje/schemas'
import { getStorage } from '../../storage/src/index.ts'
import { sttTranscribe } from '../../speech/stt-client.ts'
import { needsLlm, renderPlainTranscript, buildTranscriptContext, speakerCount, wantsSpeakers } from '../../pipeline/src/index.ts'
import { runWithFallback } from '../../llm/src/index.ts'
import { runMeetingWithFallback } from '../../llm/src/structured.ts'
import { getWorkspaceLlmConfig } from '../../llm/src/settings.ts'
import { indexTranscriptEmbedding } from '../../search/src/index.ts'
import { emitIntegrationEvent } from '../../integrations/src/index.ts'
import { logError, logInfo, logWarn } from '../../observability/src/logger.ts'
import { createTranscript } from '../../transcripts/src/index.ts'
import { recoveryOptions, sweepJobs } from './recovery.ts'
import {
  applyGlossary, cleanupPunctuation, speakerLabels, summarizeQuality,
} from '../../transcripts/src/quality.ts'
import { getBoss, markJob, notifyWebhook, QUEUE_TRANSCRIBE } from './index.ts'
import { notifyMeetingBotJobFinished, startMeetingBotWorker } from '../../meeting-bot/src/index.ts'
// @ts-ignore — plain JS prompt library (single source of task prompts)
import { buildPrompt } from '../../llm/src/prompts.js'

export async function processJob(jobId: string, pool: pg.Pool = getPool()): Promise<void> {
  const found = await pool.query(`SELECT * FROM jobs WHERE id = $1`, [jobId])
  const job = found.rows[0]
  if (!job || job.status !== 'queued') return

  const running = await markJob(jobId, 'queued', 'running', {}, pool)
  if (!running) return
  // This worker owns exactly this attempt. Every later write is fenced on it, so if a recovery
  // sweep declares us dead and someone retries, nothing we do afterwards lands on the new attempt.
  const attempt = Number(running.attempts)
  const heartbeat = startHeartbeat(jobId, attempt, pool)
  const queueLatencySec = Math.max(0, (Date.now() - new Date(job.created_at).getTime()) / 1000)
  logInfo('job.started', { jobId, orgId: job.org_id, queueLatencySec: Number(queueLatencySec.toFixed(3)), attempt: Number(job.attempts || 0) + 1 })

  const principal = {
    userId: job.owner_id, orgId: job.org_id,
    role: 'owner' as const, scopes: [], via: 'jwt' as const,
  }

  try {
    const input = JobInput.parse(job.input)

    // 1. Fetch audio from storage
    const blobRow = (await pool.query(
      `SELECT * FROM audio_blobs WHERE id = $1 AND org_id = $2`,
      [input.audioBlobId, job.org_id],
    )).rows[0]
    if (!blobRow) throw new Error(`audio blob ${input.audioBlobId} not found`)
    const storage = await getStorage()
    const audio = await storage.get(blobRow.storage_key)
    await pool.query(`UPDATE jobs SET progress = 20 WHERE id = $1`, [jobId])

    // 2. Speech-to-text (engine chosen per language by the STT service)
    const sttStartedAt = performance.now()
    const engine = String(input.options.engine || 'auto')
    let stt = await sttTranscribe(
      audio, blobRow.storage_key.split('/').pop() || 'audio.bin', blobRow.mime_type,
      {
        language: input.language,
        diarize: wantsSpeakers(input.task, input.options),
        speakers: speakerCount(input.options),
        engine: engine === 'whisper' || engine === 'omnilingual' ? engine : 'auto',
        enhance: input.options.enhance === true,
        requestId: `job-${jobId}`,
      },
    )
    const glossaryTerms = (await pool.query(
      `SELECT term, replacement FROM glossary_terms WHERE org_id = $1 ORDER BY length(term) DESC`,
      [job.org_id],
    )).rows
    const glossaryResult = applyGlossary(stt, glossaryTerms)
    stt = input.options.polish ? cleanupPunctuation(glossaryResult) : glossaryResult
    const qualityMeta = summarizeQuality(stt, glossaryResult.glossaryMatches)
    const runtimeSec = (performance.now() - sttStartedAt) / 1000
    const processingMeta: Record<string, unknown> = {
      backend: stt.backend,
      engine: stt.engine ?? 'whisper',
      model: stt.model,
      language: stt.language,
      languageCode: stt.languageCode ?? null,
      routing: stt.routing ?? null,
      audio: stt.audio ?? null,
      diarization: stt.diarization ?? null,
      durationSec: stt.duration,
      runtimeSec: Number(runtimeSec.toFixed(3)),
      realtimeFactor: Number((runtimeSec / Math.max(stt.duration, 0.001)).toFixed(3)),
      device: process.env.STT_DEVICE || process.env.WHISPER_DEVICE || 'auto',
      queueLatencySec: Number(queueLatencySec.toFixed(3)),
    }
    await pool.query(
      `UPDATE jobs SET progress = 70, processing_meta = processing_meta || $2::jsonb WHERE id = $1`,
      [jobId, JSON.stringify(processingMeta)],
    )

    // 3. Route: plain Whisper or LLM task
    let text: string
    let result: unknown = null
    if (!needsLlm(input.task, input.options)) {
      text = renderPlainTranscript(stt, input.options)
    } else {
      const ctx = buildTranscriptContext(input.task, stt)
      const config = await getWorkspaceLlmConfig(job.org_id, pool)
      if (input.task === 'meeting') {
        const enriched = await runMeetingWithFallback(config, ctx, config.preset)
        text = stt.text
        result = enriched.result
        processingMeta.llm = { ...enriched.meta, fallbackUsed: enriched.fallbackUsed }
      } else {
        const prompt = buildPrompt(input.task, input.options)
        const generated = await runWithFallback(config, prompt, ctx)
        text = input.task === 'transcription' ? generated.text : stt.text
        result = input.task === 'transcription' ? null : generated.text
        processingMeta.llm = { ...generated.meta, fallbackUsed: generated.fallbackUsed }
      }
    }
    await pool.query(
      `UPDATE jobs SET progress = 90, processing_meta = $2::jsonb WHERE id = $1`,
      [jobId, JSON.stringify(processingMeta)],
    )

    // 4. Persist the transcript and finish the job in one transaction, fenced on our attempt.
    const finished = await finishJob(jobId, attempt, pool, async client => {
      const created = await createTranscript(principal, {
        title: input.title,
        source: input.source,
        task: input.task,
        language: stt.languageCode || stt.language,
        durationSec: stt.duration,
        text,
        segments: stt.segments,
        result,
        audioBlobId: input.audioBlobId,
        speakerLabels: speakerLabels(stt.segments),
        qualityMeta,
      }, client as unknown as pg.Pool)
      await client.query(
        `UPDATE transcripts SET processing_meta = $2::jsonb WHERE id = $1`,
        [created.id, JSON.stringify(processingMeta)],
      )
      return created
    })
    heartbeat.stop()
    if (!finished) {
      logWarn('job.result_discarded', { jobId, attempt, reason: 'job no longer owned by this attempt' })
      return
    }
    const { job: done, transcript } = finished
    if (process.env.EMBEDDING_ENABLED === 'true') {
      try {
        const config = await getWorkspaceLlmConfig(job.org_id, pool)
        const embedded = await indexTranscriptEmbedding(principal, transcript, {
          endpoint: config.endpoint, model: process.env.EMBEDDING_MODEL || 'nomic-embed-text',
        }, pool)
        processingMeta.embedding = embedded
        await pool.query(
          `UPDATE transcripts SET processing_meta = $2::jsonb WHERE id = $1`,
          [transcript.id, JSON.stringify(processingMeta)],
        )
      } catch (error: any) {
        logWarn('embedding.skipped', { jobId, transcriptId: transcript.id, error: error.message })
      }
    }

    {
      await notifyMeetingBotJobFinished(done)
      logInfo('job.succeeded', { jobId, orgId: job.org_id, transcriptId: transcript.id, model: stt.model, runtimeSec: processingMeta.runtimeSec, realtimeFactor: processingMeta.realtimeFactor })
      await notifyWebhook(done)
      try {
        await emitIntegrationEvent(principal, 'job.succeeded', {
          jobId: done.id, transcriptId: transcript.id, title: transcript.title,
        }, pool)
      } catch (error: any) {
        logWarn('integration.skipped', { jobId, event: 'job.succeeded', error: error.message })
      }
    }
  } catch (e: any) {
    heartbeat.stop()
    logError('job.failed', { jobId, orgId: job.org_id, error: e.message })
    const failed = await markJob(jobId, 'running', 'failed', { error: e.message }, pool, attempt)
    if (failed) {
      await notifyMeetingBotJobFinished(failed)
      await notifyWebhook(failed)
      try {
        await emitIntegrationEvent(principal, 'job.failed', {
          jobId: failed.id, transcriptId: failed.transcript_id, error: failed.error,
        }, pool)
      } catch (error: any) {
        logWarn('integration.skipped', { jobId, event: 'job.failed', error: error.message })
      }
    }
  }
}

const HEARTBEAT_MS = Math.max(1000, Number(process.env.JOB_HEARTBEAT_MS || 15_000))

/** Touch heartbeat_at while this attempt still owns the job. Errors are logged, not thrown. */
export function startHeartbeat(jobId: string, attempt: number, pool: pg.Pool, everyMs = HEARTBEAT_MS) {
  const timer = setInterval(() => {
    pool.query(
      `UPDATE jobs SET heartbeat_at = now() WHERE id = $1 AND status = 'running' AND attempts = $2`,
      [jobId, attempt],
    ).catch((error: Error) => logWarn('job.heartbeat_failed', { jobId, error: error.message }))
  }, everyMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}

/**
 * Write the result and mark the job succeeded atomically. Locks the job row; if it is no longer
 * 'running' at our attempt (a sweep failed it, it was canceled or retried), rolls back so no
 * transcript is created, and returns null.
 */
export async function finishJob<T extends { id: string }>(
  jobId: string, attempt: number, pool: pg.Pool,
  write: (client: pg.PoolClient) => Promise<T>,
): Promise<{ job: any; transcript: T } | null> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const owned = await client.query(
      `SELECT 1 FROM jobs WHERE id = $1 AND status = 'running' AND attempts = $2 FOR UPDATE`,
      [jobId, attempt],
    )
    if (!owned.rowCount) { await client.query('ROLLBACK'); return null }
    const transcript = await write(client)
    const job = await markJob(jobId, 'running', 'succeeded', { transcript_id: transcript.id, progress: 100 }, client, attempt)
    if (!job) { await client.query('ROLLBACK'); return null }
    await client.query('COMMIT')
    return { job, transcript }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/**
 * How often an idle worker slot asks the queue for work. pg-boss defaults to 2 s, which the load test
 * measured as the bottleneck for short recordings (about 28 jobs/min whatever the concurrency, against
 * a 300 ms speech stub). One poll is one indexed query; 0.5 s is pg-boss's minimum.
 */
export function jobPollIntervalSec(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.JOB_POLL_INTERVAL_SEC)
  return Number.isFinite(n) && n >= 0.5 ? n : 1
}

export async function startWorker(): Promise<void> {
  const boss = await getBoss()
  const concurrency = Math.max(1, Number(process.env.WORKER_CONCURRENCY || 1))
  const pollingIntervalSeconds = jobPollIntervalSec()
  for (let slot = 0; slot < concurrency; slot += 1) {
    await boss.work(QUEUE_TRANSCRIBE, { batchSize: 1, pollingIntervalSeconds }, async (jobs) => {
      for (const j of jobs) {
        const { jobId } = j.data as { jobId: string }
        await processJob(jobId)
      }
    })
  }
  await startMeetingBotWorker(boss)
  await startRecoveryLoop(boss)
  logInfo('worker.ready', { queue: QUEUE_TRANSCRIBE, concurrency, pollingIntervalSeconds })
}

/** Recovery sweep at start-up and then every JOB_SWEEP_INTERVAL_SEC (default 60 s). See recovery.ts. */
async function startRecoveryLoop(boss: { send: (queue: string, data: object) => Promise<unknown> }) {
  const options = recoveryOptions()
  const deps = {
    pool: getPool(), queue: QUEUE_TRANSCRIBE,
    send: (queue: string, data: { jobId: string }) => boss.send(queue, data),
    onFailed: async (row: any) => { await notifyMeetingBotJobFinished(row); await notifyWebhook(row) },
  }
  const run = () => sweepJobs(deps, options).catch((error: Error) => logWarn('job.recovery_sweep_failed', { error: error.message }))
  await run()
  const every = Math.max(10, Number(process.env.JOB_SWEEP_INTERVAL_SEC || 60)) * 1000
  setInterval(run, every).unref?.()
}
