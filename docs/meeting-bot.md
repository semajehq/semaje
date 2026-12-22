# Meeting bot

The meeting bot joins a Google Meet, Microsoft Teams, or Zoom call as a visible participant, records
the call audio, and hands it to semaje for local transcription. Nothing is sent to a hosted AI or
recording service. It is optional: semaje runs fine without it, and the browser extension or desktop
capture remain the most dependable way to record a meeting you are already in.

## What to expect per provider

| Provider | Support | What the bot needs |
|---|---|---|
| Google Meet | Supported | A **dedicated Google account** signed in once (below). Most meetings refuse anonymous guests, and Google screens suspected bots. |
| Microsoft Teams | Supported | Nothing for guest join, but the tenant must allow anonymous users and someone must **admit the bot from the lobby**. Admins can block suspected bots entirely. |
| Zoom | **Experimental** | Joins through the Zoom web client as a guest. Zoom's Meeting SDK does not allow bots, and the web client may show a bot-detection CAPTCHA. |

semaje never tries to hide the bot, solve CAPTCHAs, or get around a provider's bot screening. When a
provider blocks the bot, the run fails with **"The meeting provider blocked the bot"** and the bot
leaves. That is deliberate.

## Consent and policy

- The bot always joins under the name you set (default **semaje notetaker**) and waits to be admitted.
- None of Google, Microsoft, or Zoom grant permission for unattended bots in their terms. Running the
  bot, telling participants they are being recorded, and getting any consent your law requires is the
  operator's responsibility.
- Recordings are stored in your semaje storage and follow your retention policy like any upload.

## Turn it on

1. Generate a shared secret and set it in `.env`:

    ```bash
    # Run once. Never regenerate DATA_ENCRYPTION_KEY: saved calendar feeds become unreadable.
    grep -q '^SEMAJE_MEETING_BOT_SECRET=.' .env || echo "SEMAJE_MEETING_BOT_SECRET=$(openssl rand -hex 32)" >> .env
    grep -q '^SEMAJE_MEETING_BOT_URL=.' .env    || echo "SEMAJE_MEETING_BOT_URL=http://meeting-bot:3000" >> .env
    grep -q '^DATA_ENCRYPTION_KEY=.' .env       || echo "DATA_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env
    ```

2. Start semaje with the bot profile:

    ```bash
    docker compose --profile meeting-bot up -d
    ```

3. Open **Meetings** in semaje. The status line shows whether the bot is reachable and whether a
   Google account is signed in.

### Sign the bot into Google (for Meet)

On a machine with a desktop (not the server):

```bash
git clone https://github.com/semajehq/semaje-meeting-bot && cd semaje-meeting-bot
npm ci
npx playwright install chromium        # or pass --browser "<path to Chrome>"
npm run login:google                   # sign in with the bot's Google account, then press Enter
```

The script exports one portable `storage-state.json` file. A raw browser profile won't work, because
Chromium encrypts its cookies with a key tied to your laptop's OS. Copy the file into the bot, from the
platform directory:

```bash
docker compose cp ~/.semaje/google-profile/storage-state.json meeting-bot:/data/profiles/google/storage-state.json
docker compose exec -u root meeting-bot chown node:node /data/profiles/google/storage-state.json
```

The Meetings page shows the bot as signed in to Google once the file holds a valid session, and the
bot refreshes it after every Meet run. Use an account made for the bot, not a personal one.

## Inviting the bot

- **Now or at a time:** paste the meeting link on the Meetings page, optionally with a start time.
  The bot is sent 60 seconds before the start and must get in within 10 minutes.
- **From your calendar:** add your calendar's secret iCal address under **Calendar feeds**. semaje
  checks it every 5 minutes and invites the bot to every meeting in the next 24 hours that has a Meet,
  Teams, or Zoom link. Moved meetings are rescheduled; deleted or cancelled ones are cancelled.
    - Google Calendar: Settings, your calendar, **Secret address in iCal format**.
    - Outlook: Settings, Calendar, Shared calendars, **Publish a calendar**, ICS link.
    - Apple iCloud: share the calendar as **Public Calendar** and copy the link.
- The feed URL is a secret. semaje encrypts it (when `DATA_ENCRYPTION_KEY` is set) and never shows it
  again after you save it.
- Calendars on your own network (for example Nextcloud) are blocked by default as a safety measure.
  An admin can allow named hosts with `SEMAJE_ICS_ALLOWED_PRIVATE_HOSTS=nextcloud.lan`.

## Run states

| State | Meaning |
|---|---|
| invited | Waiting for its start time |
| joining | The bot is opening the meeting |
| lobby | Waiting to be admitted: **admit the bot in your meeting** |
| joined / recording | In the meeting, recording audio |
| processing | Meeting over, transcribing locally |
| complete | Transcript ready (linked from the run) |
| failed | See the reason below |
| cancelled | Cancelled by you or removed from the calendar |

| Failure | What it means / what to do |
|---|---|
| requires_sign_in | The meeting only admits signed-in users. Sign the bot into Google (Meet). |
| denied_entry | Someone refused to admit the bot. |
| lobby_timeout | Nobody admitted the bot in time (default 10 minutes). |
| meeting_ended | The meeting was over before the bot got in. |
| provider_blocked | The provider flagged the bot or showed a CAPTCHA. semaje does not get around this. |
| no_audio | The recording was silent; nothing to transcribe. |
| bot_unavailable | No bot accepted the run (not running, or busy with another meeting). One bot handles one meeting at a time; overlapping meetings wait up to 10 minutes past their start for the bot, then fail. |
| bot_crashed | The bot stopped reporting. Check `docker compose logs meeting-bot`. |
| upload_failed | The recording never reached semaje. |
| transcription_failed | Local transcription failed. Retrying the job recovers the run. |
| owner_unavailable | The person who scheduled it left the workspace and no admin remains. |

Failure screenshots and logs for each run are in the bot volume under `/data/diagnostics/<run id>/`.

## Checking it works

`npm run eval:meeting-bot` (platform repo) creates a run against a real meeting, waits for it to finish,
and reports time to join, time to transcript, and word error rate against a script you read aloud. See
`services/meeting-bot/evals/live-e2e.ts` for the exact steps and thresholds.
