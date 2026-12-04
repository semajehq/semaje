# Meeting bot (issue #5) design

Date: 2026-12-04. Status: approved approach (Mark picked fork-screenapp + ICS feed on 2026-12-04).

## Intent

Last open piece of epic #3. A self-hosting team pastes a Meet, Teams, or Zoom link (or subscribes a
calendar), a clearly named bot joins as a visible participant once the host admits it, records the call
audio, and semaje transcribes it locally. Nothing leaves the operator's infrastructure. After this ships,
the epic closes and the self-host v1 launch starts.

Measurable outcome: a meeting URL produces a transcript linked to its bot run, with the run's state
history visible in the UI and API. Traced by `meeting_bot_run_events` rows and the live eval's join-rate
and audio-captured-rate per provider.

## Goals

- Real joins replacing the simulated `/api/meeting-bot/runs/:id/start` (`services/api/src/app.ts:1051`).
- Run states: `invited -> joining -> lobby -> joined -> recording -> processing -> complete`, plus
  `failed` (any non-terminal state) and `cancelled` (from `invited`).
- Failure reasons with a fixed code list (see Contract) so the UI and logs say exactly what went wrong.
- ICS calendar feed subscription: bot auto-joins upcoming meetings that carry a supported join link.
- Docs that state provider account, policy, and permission requirements plainly.

## Non-goals

- Live transcription during the call (post-call transcription only; realtime is a separate service).
- Per-speaker audio streams or speaker names from the provider UI.
- Video recording.
- Google/Microsoft calendar OAuth.

## Anti-goals (failure even if it "works")

- Detection evasion. No stealth plugins, no CAPTCHA solving, no fingerprint spoofing, no hidden bots.
  If a provider flags the bot or shows a CAPTCHA, the run fails with `provider_blocked`. The bot always
  uses the operator-configured display name (default "semaje notetaker") and waits for host admission.
- Any hosted third-party API in the data path.
- The bot reaching into semaje's Postgres. It talks to the API over HTTP only.

## Constraints

- OSI licenses only. Upstream screenappai/meeting-bot is MIT: keep its LICENSE copyright line and credit it.
- Provider reality (researched 2026-12-04): Meet refuses most anonymous guests and is screening bots, so a
  dedicated signed-in Google account is required for reliability. Teams admits guests where the tenant
  allows, but suspected bots wait in the lobby. Zoom's SDK bans bots and its web client shows bot CAPTCHAs:
  Zoom is **experimental**. None of the three providers' terms allow unattended bots; consent and
  disclosure are the operator's job, and the docs say so.
- Bot is optional: the platform must run without it (`SEMAJE_MEETING_BOT_URL` unset -> API returns 503
  `meeting_bot_not_configured` on create, UI hides the invite form and shows how to enable it).
- One meeting per bot container, one bot container per deployment in v1. Scaling replicas needs stop
  requests routed to the owning instance (follow-up), so `--scale` is not supported yet.

## Approaches considered

1. **Fork screenapp (picked).** MIT, TypeScript/Playwright like semaje, small. We own detection-churn
   maintenance. Upstream has no tests, so the fork adds them.
2. Wrap Vexa (Apache-2.0, active). Rejected: Docker-socket access (root on host), Redis + Python, ~7,100
   files, Meet joins broken (#2059) at time of writing.
3. Bot-free (extension/desktop capture only). Rejected as the only answer because #5 asks for a visible
   participant; it remains the documented dependable path.

Calendar: **ICS feed (picked)** over provider OAuth (needs cloud app registration per self-hoster,
conflicts with "no cloud keys") and paste-only (misses #5's calendar requirement).

## Architecture

```
web ──> api ──(pg-boss 'meeting-bot-dispatch', startAfter = startsAt-60s)──> worker
                                                                          │ POST {BOT_URL}/v1/runs
                                                                          v
                                   api <── POST /api/meeting-bot/runs/:id/events ── meeting-bot container
                                   api <── PUT  /api/meeting-bot/runs/:id/audio  ──   (Chromium + PulseAudio + ffmpeg)
                                   api ── enqueueTranscribeJob ──> worker ──> run complete + transcript_id
worker (cron */5) ── fetch ICS feeds ── upsert invited runs for next 24h ── enqueue dispatch
```

### Platform (`semajehq/semaje`)

- Migration `1720000000010_meeting_bot_real.sql`: widen state CHECK to the new list (map old `left` ->
  `complete`); add `title`, `bot_name`, `starts_at`, `feed_id`, `external_uid` (unique with feed_id),
  `failure_reason`, `audio_blob_id`, `token_hash`, `token_expires_at`, `dispatch_attempts`; new tables
  `meeting_bot_run_events (id, run_id, org_id, state, reason, detail jsonb, at)` and
  `calendar_feeds (id, org_id, label, url_secret, enabled, bot_name, last_polled_at, last_error,
  created_at, updated_at)`.
- `services/meeting-bot/` owns: state machine (`src/state.ts`), contract helpers, dispatcher
  (`src/dispatch.ts`, called by the pg-boss handler), ICS feed poller (`src/calendar.ts`, ical.js),
  run token issue/verify, URL detection incl. Teams `teams.live.com` and Zoom vanity subdomains.
- API routes: create run (dispatch now or at `startsAt`), list, get (with events), `POST :id/start`
  (dispatch now), `POST :id/cancel`, bot callbacks `POST :id/events`, `PUT :id/audio`; feeds CRUD
  `/api/calendar-feeds` (URL never returned, only `host` + masked form).
- Worker: registers dispatch handler + `calendar-poll` schedule; when a transcribe job linked to a run
  finishes, sets the run `complete` + `transcript_id`, or `failed/transcription_failed`.
- Feed URL secret: AES-256-GCM with `DATA_ENCRYPTION_KEY` when set (`enc:v1:` prefix); plaintext with a
  warning in admin health when unset. Fetch rules: https only (http when `SEMAJE_ALLOW_HTTP_ICS=1`),
  15 s timeout, 5 MB cap, at most 3 redirects, never logged in full.
- Recurrence: expand occurrences in [now, now+24h] with ical.js including RRULE, EXDATE, and
  RECURRENCE-ID overrides. `external_uid = UID + '|' + occurrence start ISO`. Moved occurrence -> update
  `starts_at` and re-enqueue; removed/`STATUS:CANCELLED` -> `cancelled` if still `invited`.
- Join URL extraction order: `X-GOOGLE-CONFERENCE`, `X-MICROSOFT-SKYPETEAMSMEETINGURL`, `URL`,
  `LOCATION`, `DESCRIPTION` (first supported provider URL wins).
- Compose: `meeting-bot` service under profile `meeting-bot`, image
  `ghcr.io/semajehq/semaje-meeting-bot:${SEMAJE_MEETING_BOT_VERSION}`, volume `meetingbotdata`
  (Chrome profile + diagnostics), `shm_size: 1gb`. `compose.dev.yml` builds from `../semaje-meeting-bot`.
  `scripts/workspace.sh` clones it.

### Bot (`semajehq/semaje-meeting-bot`, fork of screenappai/meeting-bot with history)

- Keep: provider join flows (`GoogleMeetBot`, `MicrosoftTeamsBot`, `ZoomBot`), lobby/denied/ended
  detection, error categories. Remove: ScreenApp uploader/bearer/team IDs, Azure/GCS/S3 uploaders, Redis
  broker, k8s lifecycle, puppeteer, every `*-stealth`/`*-extra` package, CAPTCHA handling.
- HTTP: `POST /v1/runs` (202 accepted, 409 busy, 400 invalid), `GET /healthz`, `GET /v1/status`.
- Audio: PulseAudio null sink `semaje_bot` as default sink; Chromium plays call audio into it;
  `ffmpeg -f pulse -i semaje_bot.monitor -ac 1 -ar 16000 -c:a libopus -b:a 32k` to an `.ogg` file. One
  capture path for all providers (replaces upstream's tab-capture/x11grab split). Fake silent mic,
  camera off.
- Meet sign-in: persistent Chromium profile at `/data/profiles/google`. `npm run login:google` opens a
  headed browser on the operator's machine to sign in once; the profile directory is copied into the
  volume. No passwords in env.
- Lifecycle limits from the dispatch request: `lobbyTimeoutSec` (default 600), `maxDurationSec`
  (default 14400), `aloneTimeoutSec` (default 120 after the bot is the only participant).
- After stop: ffmpeg `volumedetect`; if `max_volume < -60 dB` -> `failed/no_audio` (no upload).
- Diagnostics: structured JSON logs with `runId`, provider, step; on failure a screenshot and the page
  URL path (query stripped) to `/data/diagnostics/<runId>/`, and a short text `detail` in the event.
- Tests: unit (contract parsing against shared fixtures, failure classification, lifecycle timers,
  silence check), and Playwright flow tests against local HTML fixtures that mimic each provider's
  pre-join, lobby, denied, in-call, and ended screens. Live eval `npm run eval:live` (paid/manual lane)
  joins real staging meetings and reports join rate, time-to-join, audio-captured rate.

### Web (`semajehq/semaje-web`)

Meetings page: invite form (URL, optional title, optional start time, bot name), run list with state
badge, failure reason in plain words, "admit the bot in your meeting" hint while `lobby`, cancel and
"join now" actions, link to transcript on `complete`, expandable event timeline. Calendar feeds panel:
add (label + ICS URL), list (label, host, last polled, last error), enable/disable, delete. Hidden with
an enable hint when the API reports the bot is not configured.

## Contract (v1)

`services/meeting-bot/contract.md` is authoritative where it and this section differ (it carries the
fixes from the Codex contract review on 2026-12-04: dispatch claims, deterministic run tokens, event
seq/heartbeats/ownership, watchdog, SSRF rules, recurrence keys).

Source of truth: `packages/schemas/src/meeting-bot.ts` (zod) + `services/meeting-bot/contract.md` +
golden fixtures in `services/meeting-bot/contract-fixtures/*.json`. The bot repo vendors the fixtures
and a copy of the schemas in `src/contract.ts`; both repos test against the same fixtures. Any change
bumps `contractVersion` and updates both sides in one coordinated change.

## Left to the builder

Exact DOM selectors per provider, timer defaults within the ranges above, UI layout details, ICS poll
batching, and log wording.
