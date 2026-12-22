# Job durability and recovery

What Semaje guarantees about an uploaded recording and its transcription job,
what it does not, and how each claim is tested. The web client's wording
follows this page: it only reports states the server has confirmed.

## Lifecycle

1. **Upload received.** The multipart body streams to `UPLOAD_TMP_DIR`. Until the
   server replies, nothing is durable; an aborted upload leaves no row and its
   temp file is removed.
2. **Upload stored.** The audio is written to storage (`STORAGE_ADAPTER`), then an
   `audio_blobs` row is inserted. If the insert fails, the stored object is
   deleted.
3. **Job committed.** In one transaction: take a share lock on the blob row,
   check queue capacity, insert the `jobs` row (`status = queued`), commit.
   The response (202) is sent only after this commit.
4. **Queued for a worker.** After the commit the job id is sent to pg-boss. If
   that send fails, the job stays `queued`, the API still returns 202, and the
   worker's sweep re-sends it once its row is older than
   `JOB_ORPHAN_QUEUED_AFTER_SEC` and pg-boss has no live message for it.
5. **Running.** A worker claims the job with a conditional `queued -> running`
   update (a second delivery is a no-op), counts the attempt, and refreshes
   `heartbeat_at` every `JOB_HEARTBEAT_MS`.
6. **Finished.** The transcript insert and the `succeeded` update commit in one
   transaction, fenced on `status = running` and the attempt number. A late
   result from an earlier attempt, or for a job canceled meanwhile, is
   discarded (`job.result_discarded`).

## Crash recovery

A worker that dies mid-job leaves the row `running` with a heartbeat that stops
moving. Every worker sweeps on start and every `JOB_SWEEP_INTERVAL_SEC`: a
running job whose heartbeat is older than `JOB_STALE_AFTER_SEC` becomes
`failed` with the error "Interrupted: the worker stopped before this job
finished. Retry to run it again." Meeting-bot runs and webhooks are told.

Interrupted jobs are **failed, not re-run automatically**. Re-running a long
recording without the user's say could double cost and surprise them; Retry
re-runs it with the stored audio.

## Uploaded audio is never deleted while something references it

References to an `audio_blobs` row: `jobs.input->>'audioBlobId'` (JSON, no
foreign key), `transcripts.audio_blob_id` and `meeting_bot_runs.audio_blob_id`
(foreign keys). Every cleanup path (a refused job, a duplicate idempotent
upload, retention) goes through `deleteBlobIfUnreferenced` in
`services/storage/src/blobs.ts`:

- It locks the blob row `FOR UPDATE`, checks all three references, deletes the
  row, commits, and only then deletes the stored object.
- Job creation holds `FOR KEY SHARE` on the same row while it inserts; foreign
  key inserts take that lock implicitly. So an attach and a delete serialize:
  either the delete sees the committed reference and keeps the blob, or the
  attach waits, finds the blob gone and fails with a definite error (404, or
  foreign-key violation 23503) and nothing dangles.

### Deletion order and its failure boundaries

`deleteBlobIfUnreferenced` runs: lock the row, check references, lock the key,
check for another row with the same key, delete the row and retire the key,
COMMIT, and only then remove the stored object. At each boundary:

| Failure | Row | Object | Why it is safe |
|---|---|---|---|
| Before COMMIT (error, crash, lost connection) | kept | kept | rolled back; nothing changed |
| COMMIT applied but acknowledgement lost | gone | **kept** | the client cannot tell, so it keeps the object |
| Crash after COMMIT, before removal | gone | kept | orphan object, key retired |
| Object removal fails | gone | kept | logged as `blob.object_orphaned` |

No outcome leaves a row without its object. The only waste is an orphan object
whose key is retired, so it can never be re-attached and is safe to remove later.

### Storage keys are never reused

Producers (upload, presigned upload, meeting-bot audio) build keys as
`org/<org>/audio/<blob id>.<ext>` with a fresh UUID. The database enforces this
for every producer (`migrations/1720000000012_blob_key_guard.sql`): a trigger
on insert and on key update takes a per-key advisory lock, the same one the
deleter takes, and refuses a key that does not contain the row's own id, a key
a live row already uses, or a key listed in `audio_blob_retired_keys`. The
deleter retires the key in its deleting transaction. So no new row can take
over a key between the delete's COMMIT and the object's removal. Producers that
lose the race get a definite constraint error (23505/23514) and keep their
object instead of deleting someone else's.

Rows written before this migration may share a key. They stay valid, and the
deleter keeps the object until the last row using it is gone. Keys deleted
before the migration were never retired; reuse would still need a UUID
collision. The check relies on READ COMMITTED, the default isolation level.

### Ambiguous failures keep the blob

The same rule applies to storing the upload: if the `audio_blobs` INSERT fails
ambiguously, the object is kept (the row may exist).

If job creation fails with a connection loss, a server shutdown, a timeout or
any error that is not a definite refusal, the commit may have happened. The
API then keeps the blob and logs `upload.retained_ambiguous` with its id. Only
these count as definite: our own 400/404/409/429 refusals raised before the
insert, and SQLSTATE class 23 constraint violations (`isDefiniteNoCommit`).

## Known limits

- **Retained ambiguous uploads are not reconciled automatically yet.** They are
  logged; an operator can remove one with `deleteBlobIfUnreferenced`, which is
  safe to call at any time. Retention also removes unreferenced audio.
- **Failures after the row commit leave an orphan object.** That wastes space
  but never breaks a reference. There is no storage scrubber yet; an orphan is
  an object whose key is in `audio_blob_retired_keys` or has no row.
- **Interrupted jobs need a manual Retry** (see above).
- **Detection is heartbeat-based.** A worker frozen but alive (heartbeat timer
  still running) is not detected; one that is merely slow keeps its job.
- **The web client does not send an idempotency key.** Resubmitting after a
  dropped connection can create a second job for the same recording.

## Tests

`npm run test:pg` with `TEST_DATABASE_URL` pointing at a disposable database:

- `services/jobs/tests-pg/recovery.pg.test.ts`: claim, duplicate delivery,
  stale sweep, heartbeat, fenced late results, atomic finish, cancel, orphan
  re-send, failure notifications.
- `services/api/tests-pg/blobs.pg.test.ts`: forced races on real connections
  (deleter blocks behind an uncommitted job insert; job and FK attaches block
  behind a deleter past its check and then fail cleanly), all three reference
  kinds, a backend killed before COMMIT is acknowledged, and the
  definite/ambiguous classification.
- `services/api/tests-pg/blob-boundaries.pg.test.ts`: failure injected at
  every deletion boundary (before COMMIT, lost connection before COMMIT,
  COMMIT applied with a lost acknowledgement, crash before object removal,
  object removal failing), the key guard for each rule, legacy duplicate keys,
  and controlled insert/delete races on one key before COMMIT, with the deleter
  aborting, and between COMMIT and object removal.
- `services/api/tests-pg/ingest.pg.test.ts`: queue unavailable returns the
  committed job, capacity refusal removes its upload, concurrent uploads with
  one idempotency key keep exactly one job and one upload.
