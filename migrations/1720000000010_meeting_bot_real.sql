-- Real meeting bot (issue #5). Contract: services/meeting-bot/contract.md
-- Replaces the simulated lifecycle: new states, dispatch claims, run tokens (derived, not stored),
-- event history, calendar (ICS) feeds.

-- 1. Calendar feeds (before runs reference them).
CREATE TABLE IF NOT EXISTS calendar_feeds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  label          text NOT NULL,
  url_secret     text NOT NULL,            -- 'enc:v1:...' (AES-256-GCM) or plaintext when no key is set
  url_host       text NOT NULL,            -- shown in the UI instead of the URL
  timezone       text NOT NULL DEFAULT 'UTC',
  bot_name       text,
  enabled        boolean NOT NULL DEFAULT true,
  last_polled_at timestamptz,
  last_error     text,
  poll_generation   integer NOT NULL DEFAULT 0,  -- allocated before each fetch
  synced_generation integer NOT NULL DEFAULT 0,  -- last applied; older generations are dropped
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calendar_feeds_org_idx ON calendar_feeds (org_id, created_at DESC);

-- 2. Runs: widen states, add dispatch/ownership/calendar columns.
ALTER TABLE meeting_bot_runs DROP CONSTRAINT IF EXISTS meeting_bot_runs_state_check;
UPDATE meeting_bot_runs SET state = 'complete' WHERE state = 'left';
ALTER TABLE meeting_bot_runs ADD CONSTRAINT meeting_bot_runs_state_check CHECK (state IN (
  'invited','joining','lobby','joined','recording','processing','complete','failed','cancelled'));

ALTER TABLE meeting_bot_runs
  ADD COLUMN IF NOT EXISTS created_by           uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS title                text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS bot_name             text NOT NULL DEFAULT 'semaje notetaker',
  ADD COLUMN IF NOT EXISTS starts_at            timestamptz,
  ADD COLUMN IF NOT EXISTS feed_id              uuid REFERENCES calendar_feeds(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS external_uid         text,
  ADD COLUMN IF NOT EXISTS failure_reason       text,
  ADD COLUMN IF NOT EXISTS audio_blob_id        uuid REFERENCES audio_blobs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS schedule_rev         integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS dispatch_id          uuid,
  ADD COLUMN IF NOT EXISTS dispatched_at        timestamptz,
  ADD COLUMN IF NOT EXISTS dispatch_deadline_at timestamptz,
  ADD COLUMN IF NOT EXISTS bot_instance_id      text,
  ADD COLUMN IF NOT EXISTS last_seq             integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_event_at        timestamptz,
  ADD COLUMN IF NOT EXISTS terminal_at          timestamptz,
  ADD COLUMN IF NOT EXISTS lobby_timeout_sec    integer NOT NULL DEFAULT 600,
  ADD COLUMN IF NOT EXISTS max_duration_sec     integer NOT NULL DEFAULT 14400,
  ADD COLUMN IF NOT EXISTS alone_timeout_sec    integer NOT NULL DEFAULT 120;

ALTER TABLE meeting_bot_runs DROP CONSTRAINT IF EXISTS meeting_bot_runs_failure_reason_check;
ALTER TABLE meeting_bot_runs ADD CONSTRAINT meeting_bot_runs_failure_reason_check CHECK (failure_reason IS NULL OR failure_reason IN (
  'invalid_url','requires_sign_in','denied_entry','lobby_timeout','meeting_ended','provider_blocked','no_audio',
  'bot_unavailable','bot_crashed','upload_failed','transcription_failed','owner_unavailable'));

-- Legacy rows: terminal ones get terminal_at so tokens/watchdog ignore them.
UPDATE meeting_bot_runs SET terminal_at = COALESCE(finished_at, updated_at)
  WHERE state IN ('complete','failed','cancelled') AND terminal_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS meeting_bot_runs_feed_uid_idx
  ON meeting_bot_runs (feed_id, external_uid) WHERE feed_id IS NOT NULL AND external_uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS meeting_bot_runs_org_created_idx ON meeting_bot_runs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS meeting_bot_runs_active_idx ON meeting_bot_runs (state)
  WHERE state IN ('invited','joining','lobby','joined','recording','processing');

-- 3. Event history (every accepted transition and notable platform action).
CREATE TABLE IF NOT EXISTS meeting_bot_run_events (
  id      bigserial PRIMARY KEY,
  run_id  uuid NOT NULL REFERENCES meeting_bot_runs(id) ON DELETE CASCADE,
  org_id  uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  state   text NOT NULL,
  reason  text,
  step    text,
  detail  text,
  source  text NOT NULL CHECK (source IN ('bot','platform')),
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS meeting_bot_run_events_run_idx ON meeting_bot_run_events (run_id, id);
