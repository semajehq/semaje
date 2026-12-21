// Job recovery: what happens to work that a crash, restart or failed enqueue left behind.
//
// Guarantees (tested in services/jobs/tests-pg/recovery.pg.test.ts against real Postgres + pg-boss):
// - A 'running' job whose worker stopped heartbeating for `staleAfterSec` becomes 'failed' with a
//   message saying it was interrupted. It is NOT re-run automatically: the old worker may still be
//   alive (paused VM, network partition), so a person or client decides to retry.
// - A stale worker can never publish a result for a job it no longer owns: finishing is fenced on
//   (status = 'running' AND attempts = the attempt it claimed), in the same transaction as the
//   transcript insert (worker.ts). So a retry cannot produce a second transcript.
// - A 'queued' job with no live queue message (the API committed the row, then boss.send failed or
//   the process died between the two) is sent again. Duplicate messages are harmless: the worker
//   claims a job only by moving it queued → running in one conditional UPDATE.
import type pg from 'pg'
import { logInfo, logWarn } from '../../observability/src/logger.ts'

export const INTERRUPTED_ERROR = 'Interrupted: the worker stopped while transcribing this recording. Retry it to transcribe it again.'

export interface RecoveryOptions {
  /** Seconds without a heartbeat before a running job counts as abandoned. */
  staleAfterSec: number
  /** Seconds a queued row may wait without a queue message before it is sent again. */
  orphanQueuedAfterSec: number
}

export function recoveryOptions(env: NodeJS.ProcessEnv = process.env): RecoveryOptions {
  const num = (value: string | undefined, fallback: number, min: number) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= min ? n : fallback
  }
  return {
    staleAfterSec: num(env.JOB_STALE_AFTER_SEC, 180, 30),
    orphanQueuedAfterSec: num(env.JOB_ORPHAN_QUEUED_AFTER_SEC, 60, 5),
  }
}

/** Fail running jobs whose heartbeat is older than staleAfterSec. Returns the failed rows. */
export async function failStaleRunning(pool: pg.Pool, staleAfterSec: number) {
  const res = await pool.query(
    `UPDATE jobs SET status = 'failed', error = $2, finished_at = now()
      WHERE status = 'running'
        AND COALESCE(heartbeat_at, started_at, created_at) < now() - make_interval(secs => $1)
      RETURNING *`,
    [staleAfterSec, INTERRUPTED_ERROR],
  )
  for (const row of res.rows) logWarn('job.interrupted', { jobId: row.id, orgId: row.org_id, attempt: row.attempts })
  return res.rows
}

/**
 * Queued jobs older than `olderThanSec` that have no pg-boss message waiting or active.
 * Reads pg-boss's own table (schema 'pgboss'), as the meeting-bot pg tests do.
 */
export async function findOrphanQueued(pool: pg.Pool, queue: string, olderThanSec: number): Promise<string[]> {
  const res = await pool.query(
    `SELECT j.id FROM jobs j
      WHERE j.status = 'queued'
        AND j.created_at < now() - make_interval(secs => $2)
        AND NOT EXISTS (
          SELECT 1 FROM pgboss.job b
           WHERE b.name = $1 AND b.data->>'jobId' = j.id::text
             AND b.state IN ('created', 'retry', 'active')
        )
      ORDER BY j.created_at`,
    [queue, olderThanSec],
  )
  return res.rows.map(row => row.id)
}

export interface SweepDeps {
  pool: pg.Pool
  queue: string
  send: (queue: string, data: { jobId: string }) => Promise<unknown>
  /** Called for each job failed by the sweep (meeting-bot run state, webhooks). */
  onFailed?: (row: any) => Promise<void>
}

/** One recovery pass. Safe to run from several workers at once. */
export async function sweepJobs(deps: SweepDeps, options: RecoveryOptions = recoveryOptions()) {
  const failed = await failStaleRunning(deps.pool, options.staleAfterSec)
  for (const row of failed) {
    try { await deps.onFailed?.(row) } catch (error: any) { logWarn('job.interrupted_notify_failed', { jobId: row.id, error: error.message }) }
  }
  const orphans = await findOrphanQueued(deps.pool, deps.queue, options.orphanQueuedAfterSec)
  let resent = 0
  for (const jobId of orphans) {
    try { await deps.send(deps.queue, { jobId }); resent += 1 }
    catch (error: any) { logWarn('job.resend_failed', { jobId, error: error.message }) }
  }
  if (failed.length || resent) logInfo('job.recovery_sweep', { interrupted: failed.length, resent })
  return { interrupted: failed.map(row => row.id), resent: orphans.slice(0, resent) }
}
