// Safe removal of uploaded audio (audio_blobs rows + their stored objects).
//
// Invariant: a blob is never deleted while a committed row references it, and no row can come to
// reference it after the reference check. References are:
//   transcripts.audio_blob_id, meeting_bot_runs.audio_blob_id  (FKs, ON DELETE SET NULL)
//   jobs.input->>'audioBlobId'                                  (JSON, no FK)
// How it holds:
// - The deleter locks the blob row FOR UPDATE, re-checks every reference, deletes the row and
//   commits; only then is the stored object removed.
// - Attaching takes a conflicting lock on the same row: FK inserts take FOR KEY SHARE automatically,
//   and job creation takes it explicitly (lockBlobForReference) in the transaction that inserts the job.
//   So either the deleter waits for the attacher's commit and then sees the reference, or the attacher
//   waits for the delete and then finds no blob (a definite error, no dangling job).
// Key reuse: a key is retired in the deleting transaction, and a trigger
// (migrations/1720000000012_blob_key_guard.sql) serializes on the key and refuses retired or live keys,
// so no new row can take over a key between the delete's COMMIT and the object's removal.
// Tested with controlled concurrent transactions in services/api/tests-pg/blobs.pg.test.ts.
import type pg from 'pg'
import type { StorageAdapter } from './index.ts'
import { logWarn } from '../../observability/src/logger.ts'

export type BlobRemoval = 'deleted' | 'referenced' | 'missing'

type Queryable = Pick<pg.PoolClient, 'query'>

/** Take a share lock that blocks concurrent deletion until this transaction ends. Throws if the blob is gone. */
export async function lockBlobForReference(client: Queryable, orgId: string, blobId: string): Promise<void> {
  const res = await client.query(
    `SELECT 1 FROM audio_blobs WHERE id = $1 AND org_id = $2 FOR KEY SHARE`, [blobId, orgId],
  )
  if (!res.rowCount) {
    const error = new Error('That audio upload no longer exists. Upload the recording again.') as Error & { status?: number }
    error.status = 404
    throw error
  }
}

/**
 * Delete a blob and its stored object only if nothing references it.
 * Order: lock row, check references, lock key, check siblings, delete row + retire key, COMMIT, and
 * only then remove the object. Seams (tests only): `afterLock` (row locked), `afterKeyLock` (key
 * locked), `beforeObjectDelete` (committed, object not yet removed).
 */
export async function deleteBlobIfUnreferenced(
  pool: pg.Pool, storage: StorageAdapter, orgId: string, blobId: string,
  { afterLock, afterKeyLock, beforeObjectDelete }: {
    afterLock?: () => Promise<void>; afterKeyLock?: () => Promise<void>; beforeObjectDelete?: () => Promise<void>
  } = {},
): Promise<BlobRemoval> {
  const client = await pool.connect()
  let storageKey: string | null = null
  try {
    await client.query('BEGIN')
    const locked = await client.query(
      `SELECT storage_key FROM audio_blobs WHERE id = $1 AND org_id = $2 FOR UPDATE`, [blobId, orgId],
    )
    if (!locked.rowCount) { await client.query('ROLLBACK'); return 'missing' }
    await afterLock?.()
    const refs = await client.query(
      `SELECT EXISTS (SELECT 1 FROM jobs WHERE input->>'audioBlobId' = $1::text)
           OR EXISTS (SELECT 1 FROM transcripts WHERE audio_blob_id = $1::uuid)
           OR EXISTS (SELECT 1 FROM meeting_bot_runs WHERE audio_blob_id = $1::uuid) AS used`,
      [blobId],
    )
    if (refs.rows[0].used) { await client.query('ROLLBACK'); return 'referenced' }
    const key: string = locked.rows[0].storage_key
    // Serialize with every producer on this key (the same lock the insert trigger takes), then look for
    // another row using it. Only legacy rows can share a key; new ones are rejected by the trigger.
    await client.query(`SELECT pg_advisory_xact_lock(7311, hashtext($1))`, [key])
    await afterKeyLock?.()
    const shared = (await client.query(
      `SELECT 1 FROM audio_blobs WHERE storage_key = $1 AND id <> $2 LIMIT 1`, [key, blobId],
    )).rowCount
    await client.query(`DELETE FROM audio_blobs WHERE id = $1`, [blobId])
    // Retire the key in the same transaction: once committed, no new row can ever use it.
    await client.query(`INSERT INTO audio_blob_retired_keys (storage_key) VALUES ($1) ON CONFLICT DO NOTHING`, [key])
    await client.query('COMMIT')
    // Set only once COMMIT has been acknowledged. If COMMIT throws, the outcome is unknown (the row may
    // or may not be gone), so the object is kept: a row must never outlive its file.
    if (!shared) storageKey = key
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
  // Boundary: the row deletion is durable. A crash or failure from here on can only leave an
  // unreferenced object (wasted space), never a row without its file.
  if (storageKey) {
    await beforeObjectDelete?.()
    try { await storage.delete(storageKey) } catch (error: any) {
      logWarn('blob.object_orphaned', { blobId, storageKey, error: error?.message })
    }
  }
  return 'deleted'
}

/**
 * True only when the failed request certainly did not commit anything that references the upload:
 * our own refusals raised before the insert (400/404/409/429), or a constraint violation (SQLSTATE
 * class 23: the statement was rejected). Connection loss, timeouts and unknown errors are ambiguous:
 * the commit may have happened, so the caller must keep the blob for later reconciliation.
 */
export function isDefiniteNoCommit(error: unknown): boolean {
  const e = error as { status?: number; code?: string } | null
  if (!e) return false
  if (typeof e.code === 'string' && /^23[0-9A-Z]{3}$/.test(e.code)) return true
  if (typeof e.code === 'string') return false
  return e.status === 400 || e.status === 404 || e.status === 409 || e.status === 429
}

/** The storage-key trigger refused the row: the key belongs to another (live or retired) blob. */
export function isStorageKeyConflict(error: unknown): boolean {
  return (error as { constraint?: string } | null)?.constraint === 'audio_blobs_storage_key_guard'
}
