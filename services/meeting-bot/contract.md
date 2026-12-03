# services/meeting-bot contract (v1)

Design: `docs/superpowers/specs/2026-12-04-meeting-bot-design.md`.
Schemas: `packages/schemas/src/meeting-bot.ts`. Golden fixtures: `contract-fixtures/*.json`
(`*.invalid*.json` must be rejected, everything else must parse). The bot repo
`semajehq/semaje-meeting-bot` vendors the schemas as `src/contract.ts` and copies the fixtures
into `test/contract-fixtures/`; both repos run the same fixture test. A change bumps
`MEETING_BOT_CONTRACT_VERSION` and lands in both repos together.

## Run states

```
invited ─> joining ─> lobby ─> joined ─> recording ─> processing ─> complete
   │          │         │        │           │             │
   │          │         │        └───────────┴─────────────┴──> failed (reason code)
   └──────────┴─────────┴──> cancelled (platform-only; also failed from any of these)
```

`joining -> joined` is allowed directly (no lobby), and `joined -> processing` (audio uploaded before
a `recording` event, e.g. the meeting ended at once). `failed -> processing` is allowed only for
`transcription_failed` via a job retry (`RECOVERY_TRANSITIONS`). The bot reports `joining`, `lobby`, `joined`,
`recording`, `failed`. The platform owns `invited`, `processing` (on audio upload), `complete`
(transcription finished) and `cancelled`. Every accepted transition writes a row to
`meeting_bot_run_events`. Out-of-order or illegal events get `409` and are not applied.

## Calls

| Direction | Call | Auth |
|---|---|---|
| worker -> bot | `POST {SEMAJE_MEETING_BOT_URL}/v1/runs` body `BotDispatchRequest` -> `202 BotDispatchAccepted` / `409 BotBusy` / `400`. Idempotent on `dispatchId`. | `Bearer SEMAJE_MEETING_BOT_SECRET` |
| api -> bot | `POST /v1/runs/:runId/stop` -> `204` / `404`. Bot leaves, uploads what it recorded. | `Bearer SEMAJE_MEETING_BOT_SECRET` |
| worker -> bot | `GET /v1/status` -> `BotStatus`; `GET /healthz` -> 200 | secret (status) / none (healthz) |
| bot -> api | `POST /api/meeting-bot/runs/:id/events` body `BotRunEvent` -> `204` / `409 BotRejected` / `409` illegal / `401` | `Bearer <runToken>` |
| bot -> api | `PUT /api/meeting-bot/runs/:id/audio` raw `audio/ogg` -> `202 BotAudioAccepted` (idempotent) | `Bearer <runToken>` |

### URLs

`parseMeetingUrl` (in the schemas file, vendored by the bot) is the only gate: https, no
credentials, no explicit port, exact provider hosts and fully anchored meeting paths. An explicit
`provider` must match the URL. The bot aborts any main-frame navigation outside
`PROVIDER_NAVIGATION_HOSTS[provider]` (exact hosts, `*.` only for Zoom vanity domains); the only
non-https document allowed is `about:blank`.

### Tokens

`runToken = "mbt_" + base64url(HMAC-SHA256(SEMAJE_MEETING_BOT_SECRET, runId + "|" + dispatchId))`.
Deterministic, so a retried dispatch carries the same token; nothing secret is stored. Valid while the
run's current `dispatch_id` matches (a reschedule or re-claim clears it, which revokes the old token)
and the run is non-terminal, or terminal for under 10 minutes (so a replayed audio PUT still gets its
idempotent `202` and events get the documented `409 run_terminal`). Hard cap `dispatched_at +
lobbyTimeoutSec + maxDurationSec + 2h`. Compared in constant time.

### Events

- Order of checks: token -> terminal (`409 run_terminal`) -> ownership (`409 superseded`) -> seq ->
  transition.
- `seq` strictly increases per dispatch. `seq <= last_seq` -> `204` no-op (a replay after a lost ack).
- The bot must receive `204` for its first `joining` event before it opens the meeting page. A
  cancel or reschedule that lands first therefore stops it before it joins anything.
- A same-state event is a heartbeat: no transition, refreshes `last_event_at`. Bot sends one at least
  every 60 s in joining/lobby/joined/recording.
- The first `botInstanceId` that reports owns the run (`bot_instance_id`). Others get
  `409 {error:"superseded"}` and must leave without uploading. A terminal run answers
  `409 {error:"run_terminal"}` (same handling).
- Bot events can only move the run out of `BOT_OWNED_STATES`. Once `processing`, only the platform
  can fail it.
- State change + event row are written in one transaction with `SELECT ... FOR UPDATE` on the run.

### Audio

`PUT .../audio` needs `X-Semaje-Bot-Instance` equal to the run's owner and is accepted in `recording`
or `joined` (a meeting that ended right after capture started). Blob is written first (orphans are
swept by retention); then one transaction inserts the transcribe job (idempotency key
`meeting-bot:<runId>`, `meetingBotRunId` in its metadata), sets `job_id` and state `processing`,
writes the event, and sends the pg-boss job through the same connection (pg-boss `db` option), so
the job row and the queue entry commit or roll back together. A repeat PUT returns the same `jobId`.
Completion requires a mutual link: the job's `meetingBotRunId`, the same org, and `run.job_id = job.id`
(safe because the job row and the link are written in one transaction). Public job creation rejects
`meeting-bot:` idempotency keys and strips `meetingBotRunId` from caller metadata.

### Owner

Runs and feeds store `created_by` (user id). Transcribe jobs run as that user if they are still an
active member of the run's org; otherwise as the org's oldest active admin (an event records it);
if there is none, the run fails with `owner_unavailable`.

## Dispatch

Runs dispatch through pg-boss queue `meeting-bot-dispatch` with `startAfter = startsAt - 60s` (now
when no start time) and payload `{runId, scheduleRev}`. `dispatch_deadline_at = (startsAt or now) +
10 min` is persisted at creation. The handler claims atomically:

```sql
UPDATE meeting_bot_runs SET dispatch_id = COALESCE(dispatch_id, gen_random_uuid()), dispatched_at = COALESCE(dispatched_at, now())
WHERE id = $1 AND state = 'invited' AND schedule_rev = $2 RETURNING ...
```

No row -> skip (cancelled, moved, or already running). Then POST to the bot with that `dispatchId`.
`409 busy` or network error -> throw, pg-boss retries every 30 s until `dispatch_deadline_at`, then
the run fails with `bot_unavailable`. Retries reuse the same `dispatchId` and token. Before each retry
the handler re-reads the run and stops if it left `invited` (the bot already reported).

Cancel: `POST /api/meeting-bot/runs/:id/cancel` under the run lock:
- `invited`, `joining`, `lobby` -> `cancelled` (nothing recorded yet). If a bot was claimed the API also
  calls its `/stop`; the bot's next event gets `409 run_terminal` and it leaves without uploading.
- `joined`, `recording` -> the API calls `/stop`; the bot leaves and uploads what it recorded.
- `processing` and terminal states -> `409`.

`POST /v1/runs` with a `dispatchId` the bot already finished CAN arrive: a retry claims the run while
it is still `invited`, then its HTTP request may land after the first attempt finished. The bot must
answer `202` without starting another run for that `dispatchId`. `POST .../start` is idempotent: `invited` -> bump `schedule_rev`,
dispatch now, unless it is already an immediate dispatch (`starts_at <= now`, not yet past its
deadline) -> unchanged; anything else -> `200 {run}` unchanged. Rescheduling (calendar move) clears
`dispatch_id`/`dispatched_at`, bumps `schedule_rev`, and calls the bot's `/stop` if a claim existed.

## Watchdog

`meeting-bot-watchdog` runs every minute:
- `invited` past `dispatch_deadline_at` -> `failed/bot_unavailable`.
- `invited` with a claim (`dispatched_at`) older than 120 s and no event -> `failed/bot_crashed`.
- `joining`/`lobby`/`joined`/`recording` with `last_event_at` older than 180 s -> `failed/bot_crashed`.
- `recording` past `dispatched_at + lobbyTimeoutSec + maxDurationSec + 15 min` -> `failed/upload_failed`.

## Recovery

`transcription_failed` is the only recoverable failure: when a retried transcribe job for that run
succeeds, the run goes `failed -> processing -> complete` with an event noting the recovery.

## Calendar feeds

`calendar-poll` runs every 5 minutes. For each enabled feed:

- Fetch: https only (http only with `SEMAJE_ALLOW_HTTP_ICS=1`), 15 s timeout, 5 MB cap, at most 3
  redirects. Every hop resolves DNS and rejects loopback, private, link-local, CGNAT, ULA, multicast and
  unspecified addresses (IPv4 and IPv6, incl. IPv4-mapped), then connects to the address that was
  checked (no second lookup). The operator can allow named LAN hosts (e.g. a self-hosted Nextcloud)
  with `SEMAJE_ICS_ALLOWED_PRIVATE_HOSTS=host1,host2`; feed owners cannot. Link-local / cloud metadata
  addresses (169.254.0.0/16, fe80::/10, fd00:ec2::254) are always denied.
- Parse with ical.js, registering every `VTIMEZONE`. Floating times use the feed's `timezone`.
- Expand occurrences in `[now, now + 24h]` honoring RRULE, RDATE, EXDATE and RECURRENCE-ID overrides.
- Key: standalone event -> `external_uid = UID`; recurring instance -> `UID + "|" + original start`
  (the RECURRENCE-ID for overrides, the generated start otherwise). Moving an event or one occurrence
  updates the same run; `starts_at` holds the effective start.
- Join URL: first `parseMeetingUrl` hit from `X-GOOGLE-CONFERENCE`, `X-MICROSOFT-SKYPETEAMSMEETINGURL`,
  `URL`, `LOCATION`, `DESCRIPTION`.
- New -> insert `invited` run + dispatch job. Changed start -> bump `schedule_rev`, update `starts_at`
  and `dispatch_deadline_at`, enqueue a new dispatch job (the old one no-ops). Removed or
  `STATUS:CANCELLED` -> `cancelled` if still `invited`.
- The feed URL is a secret: AES-256-GCM with `DATA_ENCRYPTION_KEY` when set, never returned by the API
  (only host + label) or written to logs.

## Public API (web / API-key clients)

All org-scoped, session or API-key auth. Run object (`run`):
`{ id, provider, join_url, title, bot_name, starts_at, state, failure_reason, error, job_id,
transcript_id, feed_id, created_at, updated_at, started_at, finished_at }` (`error` = latest detail
text; `failure_reason` is a `BotFailureReason` or null).

| Call | Result |
|---|---|
| `GET /api/meeting-bot/status` | `{ configured, reachable, googleSignedIn, busy }` (`configured=false` when `SEMAJE_MEETING_BOT_URL` is unset) |
| `GET /api/meeting-bot/runs` | `{ runs: run[], botConfigured }` newest first, max 50 |
| `GET /api/meeting-bot/runs/:id` | `{ run, events: [{ state, reason, detail, step, at }] }` oldest event first |
| `POST /api/meeting-bot/runs` body `CreateBotRunRequest` | `201 { run }` (dispatch now, or at `startsAt`); `400` bad URL; `503 { error: "meeting_bot_not_configured" }` |
| `POST /api/meeting-bot/runs/:id/start` | `200 { run }` (idempotent, see Dispatch) |
| `POST /api/meeting-bot/runs/:id/cancel` | `200 { run }`; invited/joining/lobby -> `cancelled` at once; joined/recording -> bot told to leave and state follows via events (`502 { error, run }` if the bot does not confirm); processing or terminal -> `409` |
| `GET /api/calendar-feeds` | `{ feeds: [{ id, label, host, enabled, bot_name, timezone, last_polled_at, last_error, upcoming_count, created_at }] }` (never the URL) |
| `POST /api/calendar-feeds` body `CreateCalendarFeedRequest` | `201 { feed }` (polls once immediately; `last_error` set if the fetch failed) |
| `PATCH /api/calendar-feeds/:id` body `UpdateCalendarFeedRequest` | `200 { feed }` |
| `DELETE /api/calendar-feeds/:id` | `204`; its still-`invited` runs become `cancelled` |
| `POST /api/calendar-feeds/:id/poll` | `200 { feed }` poll now |

The old simulated behaviour (`/start` returning `{ run, transcript, mode: "simulated" }`) is removed.
