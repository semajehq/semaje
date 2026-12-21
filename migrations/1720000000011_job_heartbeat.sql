-- Job recovery. A worker that dies mid-job used to leave its row 'running' forever:
-- redelivery skips non-queued rows and the UI only retries 'failed'. The worker now
-- touches heartbeat_at while it works; a sweep fails rows whose heartbeat went stale
-- so they can be retried (services/jobs/src/recovery.ts).
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;

CREATE INDEX IF NOT EXISTS jobs_running_heartbeat_idx
  ON jobs (heartbeat_at)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS jobs_queued_created_idx
  ON jobs (created_at)
  WHERE status = 'queued';
