# Operations runbook: failures and recovery

What Semaje does when a dependency fails, how to tell from the outside, and what to do. Each behaviour
below is checked by the recovery drill. The drill uses real API and worker processes, a throwaway
Postgres cluster, a throwaway blob directory and a stub speech server:

```bash
npm run drill:recovery -- --out drill-report.json   # about 2 minutes; exits 1 if any scenario fails
```

It needs the Postgres server tools (`initdb`, `pg_ctl`, `pg_dump`, `pg_restore`); set `PG_BIN` if they are not in
`/opt/homebrew/opt/postgresql@15/bin`. It touches nothing outside its own temp directory and removes that directory
when it finishes, unless you pass `--keep`.

## Health checks

| Endpoint | Answers | Use it for |
|---|---|---|
| `GET /api/health` | Always 200 while the process runs. The body reports `database.reachable`, `stt.reachable` and `tts.reachable`. | Liveness, and the status shown in the app. Restarting the API does not fix a database outage, so this check doesn't fail during one. |
| `GET /api/ready` | 200 when the database answers within 2 s, otherwise 503. | Load-balancer readiness and alerting. |

## Failure behaviour (measured 2026-12-22 by the drill)

| Failure | What users see | Recovery | Drill evidence |
|---|---|---|---|
| Speech server returns errors | The job ends `failed` with the speech server's message. No job is left running. | Retry from the app (`POST /api/jobs/:id/retry`). | Failed after 1 call; the retry succeeded. |
| Worker killed mid-job | The job stays `running` until its heartbeat is older than `JOB_STALE_AFTER_SEC` (default 180 s; 30 s in the drill). The sweep then marks it failed with "Interrupted: ... Retry it". | Restart the worker (Compose does this). Retry the job. A retry never creates a second transcript. | Swept 29.7 s after restart; the retry succeeded; exactly 1 transcript. |
| Database down | Requests fail within milliseconds with 500 and a reference ID. They don't hang: new connections time out after `PG_CONNECT_TIMEOUT_MS`, default 5000. `/api/ready` returns 503. | Start Postgres. The API and worker reconnect without a restart. | The jobs list returned 500 in 15 ms; both processes stayed up; serving again 0.06 s after Postgres started; the next job succeeded. |
| Blob storage unwritable (full disk, permissions) | Upload returns 500. No database row is created for the missing file, and the temp upload is removed. | Fix the volume; uploads work again at once. | 500 on EACCES; `audio_blobs` rows 4 → 4; 0 temp files left; the next job succeeded. |

Before 2026-12-22, a Postgres restart crashed both the API and the worker: the pg pool emitted an `'error'` event that
nothing listened for. The shared pool in `packages/db` now logs it as `db.idle_client_error` and drops the broken
connection. Tests: `services/api/tests/db-resilience.test.ts`.

Unexpected server errors (database, filesystem, library) no longer send their raw text to the client. That text can name
server paths, sockets or SQL. The client gets a generic message with a `requestId`, which matches the
`x-request-id` header and the `request.failed` log line holding the full error.

## Backup and restore drill

`deploy/backup` and `deploy/restore` are the supported tools for Docker deployments (see
[backup-restore.md](backup-restore.md)). The recovery drill checks the same steps with native tools. It runs
`pg_dump -Fc` and tars the blob directory, writes a SHA-256 manifest and verifies it, then restores both into a fresh
database and directory. Next it starts a second API on the restored copy and compares it with the original.

Measured: 5 transcripts, 5 audio blobs and 5 jobs, with row counts and job states identical. Every audio file was
byte-identical and every txt export identical. The dump was 123 KB and the blob archive 6 KB.

The drill does not cover Docker volumes, S3/MinIO storage, model archives or restore time at production size. Run
`deploy/restore` on a disposable deployment, as backup-restore.md describes, and record the timing.

## Known limits

- An interrupted job is not re-run automatically, by design: the old worker may still be alive. Someone has to retry it.
- During a database outage, uploads and job creation fail; clients must retry. Nothing is queued in memory.
- Each API process keeps its own rate-limit counters.
