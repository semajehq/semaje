// HTTP surface: public run + calendar-feed API (contract.md "Public API") and the bot callbacks.
import express, { type Request, type Response, type NextFunction, type RequestHandler } from 'express'
import type { ZodSchema } from 'zod'
import {
  CreateBotRunRequest, CreateCalendarFeedRequest, UpdateCalendarFeedRequest, type Principal,
} from '@semaje/schemas'
import {
  RunInputError, acceptAudio, preAuthorizeAudio, applyBotEvent, cancelRun, createRun, getRunWithEvents, listRuns, startNow,
  type AudioStore, type BotClient, type RunDeps,
} from './runs.ts'
import { feedPublic, pollFeed, type FeedRow, type FetchPolicy } from './calendar.ts'
import { sealSecret } from './secret-box.ts'
import { bearer } from './tokens.ts'

export interface RouterOptions {
  deps: RunDeps
  bot: BotClient
  secret: string | null
  store: AudioStore
  policy: FetchPolicy
  requireAuth: () => RequestHandler
  requireScope: (scope: string) => RequestHandler
  rateLimit: () => RequestHandler
  validate: <T>(schema: ZodSchema<T>) => RequestHandler
  maxAudioMb?: number
}

// Case-insensitive with an optional trailing slash, like Express's default routing.
const CALLBACK_RE = /^\/api\/meeting-bot\/runs\/[^/]+\/(events|audio)\/?$/i
/** Paths whose bodies the router parses itself (the app's global JSON parser must skip them). */
export function isMeetingBotCallback(path: string) { return CALLBACK_RE.test(path) }

const notConfigured = { error: 'meeting_bot_not_configured', message: 'The meeting bot is not deployed. Start it with the meeting-bot compose profile and set SEMAJE_MEETING_BOT_URL and SEMAJE_MEETING_BOT_SECRET.' }

function canWrite(p: Principal) { return p.role !== 'viewer' }

export function createMeetingBotRouter(o: RouterOptions) {
  const r = express.Router()
  const { deps, bot } = o
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next) }
  const writer: RequestHandler = (req, res, next) =>
    canWrite(req.principal!) ? next() : res.status(403).json({ error: 'Viewers cannot manage the meeting bot.' })
  const read = [o.requireAuth(), o.requireScope('read'), o.rateLimit()]
  const write = [o.requireAuth(), o.requireScope('transcribe'), o.rateLimit(), writer]

  // ── status + runs ──
  r.get('/api/meeting-bot/status', ...read, wrap(async (_req, res) => {
    if (!bot.configured) return res.json({ configured: false, reachable: false, googleSignedIn: false, busy: false })
    const s = await bot.status().catch(() => ({ status: 0, body: undefined }))
    res.json({ configured: true, reachable: s.status === 200, googleSignedIn: Boolean(s.body?.googleSignedIn), busy: Boolean(s.body?.busy) })
  }))

  r.get('/api/meeting-bot/runs', ...read, wrap(async (req, res) => {
    res.json({ runs: await listRuns(deps.q, req.principal!.orgId), botConfigured: bot.configured })
  }))

  r.get('/api/meeting-bot/runs/:id', ...read, wrap(async (req, res) => {
    const out = await getRunWithEvents(deps.q, req.principal!.orgId, String(req.params.id))
    out ? res.json(out) : res.status(404).json({ error: 'Bot run not found' })
  }))

  r.post('/api/meeting-bot/runs', ...write, o.validate(CreateBotRunRequest), wrap(async (req, res) => {
    if (!bot.configured) return res.status(503).json(notConfigured)
    try {
      const run = await createRun(deps, { orgId: req.principal!.orgId, createdBy: req.principal!.userId, req: req.body })
      const out = await getRunWithEvents(deps.q, req.principal!.orgId, run.id)
      res.status(201).json({ run: out!.run })
    } catch (e) {
      if (e instanceof RunInputError) return res.status(400).json({ error: e.message })
      throw e
    }
  }))

  r.post('/api/meeting-bot/runs/:id/start', ...write, wrap(async (req, res) => {
    if (!bot.configured) return res.status(503).json(notConfigured)
    const run = await startNow(deps, req.principal!.orgId, String(req.params.id))
    run ? res.json({ run }) : res.status(404).json({ error: 'Bot run not found' })
  }))

  r.post('/api/meeting-bot/runs/:id/cancel', ...write, wrap(async (req, res) => {
    const out = await cancelRun(deps, bot, req.principal!.orgId, String(req.params.id))
    if (out.status === 404) return res.status(404).json({ error: 'Bot run not found' })
    if (out.status === 409) return res.status(409).json({ error: out.error })
    if (out.status === 502) return res.status(502).json({ error: out.error, run: out.run })
    res.json({ run: out.run })
  }))

  // ── bot callbacks (run token, no user auth) ──
  r.post('/api/meeting-bot/runs/:id/events', express.json({ limit: '64kb' }), wrap(async (req, res) => {
    const out = await applyBotEvent(deps, o.secret, String(req.params.id), bearer(req.header('authorization')), req.body)
    'body' in out ? res.status(out.status).json(out.body) : res.status(out.status).end()
  }))

  const maxAudioBytes = (o.maxAudioMb ?? 600) * 1024 * 1024
  r.put('/api/meeting-bot/runs/:id/audio',
    // Gate BEFORE reading the body: type, declared size, run token, owning instance, state.
    (req: Request, res: Response, next: NextFunction) => {
      const mime = String(req.header('content-type') || '').split(';')[0].trim()
      if (mime !== 'audio/ogg') return void res.status(415).json({ error: 'Send audio/ogg (Opus).' })
      const declared = Number(req.header('content-length'))
      if (!req.header('content-length') || !Number.isFinite(declared)) return void res.status(411).json({ error: 'Content-Length is required.' })
      if (declared > maxAudioBytes) return void res.status(413).json({ error: 'Recording is too large.' })
      preAuthorizeAudio(deps.q, o.secret, String(req.params.id), bearer(req.header('authorization')), String(req.header('x-semaje-bot-instance') || ''))
        .then(gate => {
          if (gate.ok) return next()
          gate.body ? res.status(gate.status).json(gate.body) : res.status(gate.status).end()
        })
        .catch(next)
    },
    express.raw({ type: 'audio/ogg', limit: maxAudioBytes }),
    wrap(async (req, res) => {
      const mime = 'audio/ogg'
      const duration = Number(req.header('x-semaje-audio-duration-sec'))
      const out = await acceptAudio(deps, o.secret, o.store, {
        runId: String(req.params.id), token: bearer(req.header('authorization')), instanceId: String(req.header('x-semaje-bot-instance') || ''),
        body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), mime, durationSec: Number.isFinite(duration) && duration >= 0 ? duration : null,
      })
      'body' in out ? res.status(out.status).json(out.body) : res.status(out.status).end()
    }))

  // ── calendar feeds ──
  const upcoming = async (orgId: string) => {
    const rows = (await deps.q.query<{ feed_id: string, n: number }>(
      `SELECT feed_id, count(*)::int n FROM meeting_bot_runs WHERE org_id = $1 AND feed_id IS NOT NULL AND state = 'invited' GROUP BY feed_id`, [orgId])).rows
    return new Map(rows.map(x => [x.feed_id, x.n]))
  }
  const loadFeed = async (orgId: string, id: string) =>
    (await deps.q.query<FeedRow & Record<string, any>>(`SELECT * FROM calendar_feeds WHERE org_id = $1 AND id = $2`, [orgId, id])).rows[0] ?? null

  r.get('/api/calendar-feeds', ...read, wrap(async (req, res) => {
    const orgId = req.principal!.orgId
    const [rows, counts] = await Promise.all([
      deps.q.query<FeedRow & Record<string, any>>(`SELECT * FROM calendar_feeds WHERE org_id = $1 ORDER BY created_at DESC`, [orgId]),
      upcoming(orgId),
    ])
    res.json({ feeds: rows.rows.map(f => feedPublic(f, counts.get(f.id) ?? 0)) })
  }))

  r.post('/api/calendar-feeds', ...write, o.validate(CreateCalendarFeedRequest), wrap(async (req, res) => {
    if (!bot.configured) return res.status(503).json(notConfigured)
    const url = new URL(req.body.url)
    if (url.protocol !== 'https:' && !(o.policy.allowHttp && url.protocol === 'http:')) return res.status(400).json({ error: 'Use the https address of the calendar feed.' })
    if (url.username || url.password) return res.status(400).json({ error: 'Calendar URLs with a username or password are not supported.' })
    const p = req.principal!
    const feed = (await deps.q.query<FeedRow & Record<string, any>>(
      `INSERT INTO calendar_feeds (org_id, created_by, label, url_secret, url_host, timezone, bot_name, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [p.orgId, p.userId, req.body.label, sealSecret(url.toString()), url.hostname, req.body.timezone, req.body.botName ?? null, req.body.enabled])).rows[0]
    if (feed.enabled) await pollFeed(deps, bot, feed, o.policy)
    const fresh = await loadFeed(p.orgId, feed.id)
    if (!fresh) return res.status(404).json({ error: 'Calendar feed not found' })
    res.status(201).json({ feed: feedPublic(fresh, (await upcoming(p.orgId)).get(feed.id) ?? 0) })
  }))

  r.patch('/api/calendar-feeds/:id', ...write, o.validate(UpdateCalendarFeedRequest), wrap(async (req, res) => {
    const p = req.principal!
    const b = req.body
    const row = (await deps.q.query<FeedRow & Record<string, any>>(
      `UPDATE calendar_feeds SET label = COALESCE($3, label), bot_name = COALESCE($4, bot_name), enabled = COALESCE($5, enabled),
         timezone = COALESCE($6, timezone), updated_at = now() WHERE org_id = $1 AND id = $2 RETURNING *`,
      [p.orgId, String(req.params.id), b.label ?? null, b.botName ?? null, b.enabled ?? null, b.timezone ?? null])).rows[0]
    if (!row) return res.status(404).json({ error: 'Calendar feed not found' })
    res.json({ feed: feedPublic(row, (await upcoming(p.orgId)).get(row.id) ?? 0) })
  }))

  r.delete('/api/calendar-feeds/:id', ...write, wrap(async (req, res) => {
    const p = req.principal!
    const id = String(req.params.id)
    const toStop: string[] = []
    const found = await deps.tx(async q => {
      const feed = (await q.query(`SELECT id FROM calendar_feeds WHERE org_id = $1 AND id = $2 FOR UPDATE`, [p.orgId, id])).rows[0]
      if (!feed) return false
      const cancelled = (await q.query<{ id: string, org_id: string, dispatch_id: string | null }>(
        `UPDATE meeting_bot_runs SET state = 'cancelled', terminal_at = now(), finished_at = now(), updated_at = now()
         WHERE feed_id = $1 AND state = 'invited' RETURNING id, org_id, dispatch_id`, [id])).rows
      for (const c of cancelled) {
        await q.query(`INSERT INTO meeting_bot_run_events (run_id, org_id, state, step, detail, source) VALUES ($1,$2,'cancelled','calendar.feed_deleted','The calendar feed was removed.','platform')`, [c.id, c.org_id])
        if (c.dispatch_id) toStop.push(c.id)
      }
      await q.query(`DELETE FROM calendar_feeds WHERE id = $1`, [id])
      return true
    })
    if (!found) return res.status(404).json({ error: 'Calendar feed not found' })
    for (const runId of toStop) await bot.stop(runId).catch(() => null)
    res.status(204).end()
  }))

  r.post('/api/calendar-feeds/:id/poll', ...write, wrap(async (req, res) => {
    const p = req.principal!
    const feed = await loadFeed(p.orgId, String(req.params.id))
    if (!feed) return res.status(404).json({ error: 'Calendar feed not found' })
    if (!bot.configured) return res.status(503).json(notConfigured)
    await pollFeed(deps, bot, feed, o.policy)
    const fresh = await loadFeed(p.orgId, feed.id)
    if (!fresh) return res.status(404).json({ error: 'Calendar feed not found' })
    res.json({ feed: feedPublic(fresh, (await upcoming(p.orgId)).get(feed.id) ?? 0) })
  }))

  return r
}
