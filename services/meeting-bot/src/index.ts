// services/meeting-bot — real meeting bot orchestration (issue #5). Contract: ../contract.md
import type PgBoss from 'pg-boss'
import { getPool } from '@semaje/db'
import { getBoss } from '../../jobs/src/index.ts'
import { getStorage, audioKey } from '../../storage/src/index.ts'
import { logError, logInfo, logWarn } from '../../observability/src/logger.ts'
import { pgTx, type Queryable } from './db.ts'
import {
  QUEUE_CALENDAR, QUEUE_DISPATCH, QUEUE_WATCHDOG, RetryDispatch, dispatchRun, onTranscribeJobFinished, runWatchdog,
  type AudioStore, type RunDeps, type SendFn,
} from './runs.ts'
import { pollAllFeeds, policyFromEnv } from './calendar.ts'
import { botClientFromEnv, callbackBaseUrl } from './bot-client.ts'
import { botSecret } from './tokens.ts'

export * from './runs.ts'
export { createMeetingBotRouter, isMeetingBotCallback } from './routes.ts'
export { botClientFromEnv, callbackBaseUrl } from './bot-client.ts'
export { policyFromEnv } from './calendar.ts'
export { botSecret } from './tokens.ts'

export const MEETING_BOT_QUEUES = [QUEUE_DISPATCH, QUEUE_WATCHDOG, QUEUE_CALENDAR] as const

const queuesReady = new WeakMap<PgBoss, Promise<void>>()
export function ensureMeetingBotQueues(boss: PgBoss): Promise<void> {
  let p = queuesReady.get(boss)
  if (!p) {
    p = (async () => { for (const q of MEETING_BOT_QUEUES) await boss.createQueue(q) })()
    // A failure must not stick: drop it so the next call retries (e.g. after Postgres comes back).
    p.catch(() => queuesReady.delete(boss))
    queuesReady.set(boss, p)
  }
  return p
}

/** Production deps: the shared pg pool (resolved per call, so tests can swap it) and pg-boss. */
export function platformDeps(): RunDeps {
  const q: Queryable = { query: (text, values) => getPool().query(text, values as any[]) as any }
  const send: SendFn = async (name, data, options) => {
    const boss = await getBoss()
    await ensureMeetingBotQueues(boss)
    return boss.send(name, data, options as any)
  }
  return { q, send, tx: fn => pgTx(getPool())(fn) }
}

export function storageAudioStore(): AudioStore {
  return {
    keyFor: audioKey,
    put: async (key, body, mime) => (await getStorage()).put(key, body, mime),
    delete: async key => (await getStorage()).delete(key),
  }
}

/** Worker side: dispatch handler, watchdog (every minute), calendar poll (every 5 minutes). */
export async function startMeetingBotWorker(boss: PgBoss, deps: RunDeps = platformDeps(), env: NodeJS.ProcessEnv = process.env) {
  await ensureMeetingBotQueues(boss)
  const bot = botClientFromEnv(env)
  const dispatchEnv = { secret: botSecret(env), callbackBaseUrl: callbackBaseUrl(env) }
  await boss.work(QUEUE_DISPATCH, { batchSize: 1 }, async jobs => {
    for (const j of jobs) {
      const data = j.data as { runId: string, scheduleRev: number }
      try {
        const outcome = await dispatchRun(deps, bot, dispatchEnv, data)
        logInfo('meeting_bot.dispatch', { runId: data.runId, outcome })
      } catch (e: any) {
        if (e instanceof RetryDispatch) logWarn('meeting_bot.dispatch_retry', { runId: data.runId, reason: e.message })
        else logError('meeting_bot.dispatch_error', { runId: data.runId, error: e.message })
        throw e // pg-boss retries until the run's dispatch deadline; the watchdog closes it after that
      }
    }
  })
  await boss.schedule(QUEUE_WATCHDOG, '* * * * *')
  await boss.work(QUEUE_WATCHDOG, async () => {
    const out = await runWatchdog(deps)
    if (Object.values(out).some(n => n > 0)) logInfo('meeting_bot.watchdog', out)
  })
  await boss.schedule(QUEUE_CALENDAR, '*/5 * * * *')
  const policy = policyFromEnv(env)
  await boss.work(QUEUE_CALENDAR, async () => {
    const out = await pollAllFeeds(deps, bot, policy)
    if (out.feeds) logInfo('calendar.poll', out)
  })
  logInfo('meeting_bot.worker_ready', { botConfigured: bot.configured })
}

/**
 * Worker hook after a transcribe job reaches a terminal state. Never throws into the job path: if it
 * fails, runWatchdog's reconcile step completes/fails the run within ~3 minutes (processing run whose
 * job is terminal), so a run cannot stay `processing` forever.
 */
export async function notifyMeetingBotJobFinished(job: Parameters<typeof onTranscribeJobFinished>[1], deps: RunDeps = platformDeps()) {
  try { await onTranscribeJobFinished(deps, job) }
  catch (e: any) { logError('meeting_bot.job_hook_failed', { jobId: job.id, error: e.message }) }
}
