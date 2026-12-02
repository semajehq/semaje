// HTTP surface end to end on PGlite: public API, bot callbacks (raw audio), calendar feeds.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express, { type RequestHandler } from 'express'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Principal } from '@semaje/schemas'
import { makeDb, type TestDb } from './pglite.ts'
import { createMeetingBotRouter } from '../src/routes.ts'
import { dispatchRun, onTranscribeJobFinished, type BotClient } from '../src/runs.ts'
import type { FetchPolicy } from '../src/calendar.ts'

const SECRET = 'r'.repeat(40)
let db: TestDb
let api: Server, ics: Server
let base = '', icsPort = 0
let role: Principal['role'] = 'owner'
let botConfigured = true
const stops: string[] = []
const dispatches: any[] = []

const bot: BotClient = {
  get configured() { return botConfigured },
  async dispatch(b) { dispatches.push(b); return { status: 202 } },
  async stop(id) { stops.push(id); return { status: 204 } },
  async status() { return { status: 200, body: { busy: false, googleSignedIn: true } } },
}

const icsBody = (start: Date) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:weekly-sync\r\nSUMMARY:Weekly sync\r\nDTSTART:${start.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}\r\nLOCATION:https://teams.microsoft.com/meet/1234567890?p=abc\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`
let icsStart = new Date(Date.now() + 2 * 3_600_000)

before(async () => {
  db = await makeDb()
  const auth: RequestHandler = (req, res, next) => {
    if (!req.header('authorization')?.startsWith('Bearer user')) return res.status(401).json({ error: 'auth' })
    req.principal = { userId: db.userId, orgId: db.orgId, role, scopes: [], via: 'jwt' }; next()
  }
  const policy: FetchPolicy = {
    allowHttp: true, allowedPrivateHosts: ['cal.lan'], timeoutMs: 2000, maxBytes: 1 << 20, maxRedirects: 2,
    lookup: (h, cb) => h === 'cal.lan' ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(new Error('nx'), []),
  }
  const objects = new Map<string, Buffer>()
  const app = express()
  app.use(express.json())
  app.use(createMeetingBotRouter({
    deps: db, bot, secret: SECRET, policy,
    store: { keyFor: (o, i, e) => `${o}/${i}.${e}`, put: async (k, b) => { objects.set(k, b) }, delete: async k => { objects.delete(k) } },
    requireAuth: () => auth, requireScope: () => (_q, _s, n) => n(), rateLimit: () => (_q, _s, n) => n(),
    validate: schema => (req, res, next) => {
      const p = schema.safeParse(req.body)
      if (!p.success) return res.status(400).json({ error: 'Invalid request', details: p.error.issues })
      req.body = p.data; next()
    },
  }))
  app.use(((err, _req, res, _next) => res.status(500).json({ error: String(err?.message || err) })) as express.ErrorRequestHandler)
  api = createServer(app); await new Promise<void>(r => api.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  ics = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/calendar' }); res.end(icsBody(icsStart)) })
  await new Promise<void>(r => ics.listen(0, '127.0.0.1', r))
  icsPort = (ics.address() as AddressInfo).port
})
after(async () => { api.closeAllConnections(); api.close(); ics.closeAllConnections(); ics.close(); await db.close() })

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method, headers: { authorization: 'Bearer user', 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })

test('full run over HTTP: create, dispatch, bot events, raw audio upload, transcription, detail with events', async () => {
  const created = await call('POST', '/api/meeting-bot/runs', { joinUrl: 'https://meet.google.com/abc-defg-hij', title: 'Board call' })
  assert.equal(created.status, 201)
  const { run } = await created.json() as any
  assert.equal(run.state, 'invited')
  assert.equal(run.bot_name, 'semaje notetaker')
  assert.equal('org_id' in run, false, 'public run shape only')

  await dispatchRun(db, bot, { secret: SECRET, callbackBaseUrl: base }, { runId: run.id, scheduleRev: 1 })
  const d = dispatches.at(-1)
  const botHeaders = { authorization: `Bearer ${d.runToken}` }
  let seq = 0
  const ev = (state: string) => fetch(`${base}/api/meeting-bot/runs/${run.id}/events`, {
    method: 'POST', headers: { ...botHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ contractVersion: 1, dispatchId: d.dispatchId, botInstanceId: 'bot-1', seq: ++seq, state, at: new Date().toISOString() }),
  })
  for (const s of ['joining', 'lobby', 'joined', 'recording']) assert.equal((await ev(s)).status, 204, s)

  const wrongType = await fetch(`${base}/api/meeting-bot/runs/${run.id}/audio`, { method: 'PUT', headers: { ...botHeaders, 'content-type': 'audio/webm', 'x-semaje-bot-instance': 'bot-1' }, body: 'x' })
  assert.equal(wrongType.status, 415)
  const audio = Buffer.from('OggS fake opus payload')
  const up = await fetch(`${base}/api/meeting-bot/runs/${run.id}/audio`, {
    method: 'PUT', headers: { ...botHeaders, 'content-type': 'audio/ogg', 'x-semaje-bot-instance': 'bot-1', 'x-semaje-audio-duration-sec': '42.5' }, body: audio,
  })
  assert.equal(up.status, 202)
  const accepted = await up.json() as any
  const blob = (await db.q.query(`SELECT b.size_bytes FROM audio_blobs b JOIN meeting_bot_runs r ON r.audio_blob_id = b.id WHERE r.id = $1`, [run.id])).rows[0]
  assert.equal(Number(blob.size_bytes), audio.length, 'raw body arrived intact')

  const transcript = (await db.q.query(`INSERT INTO transcripts (org_id, owner_id, source) VALUES ($1,$2,'meeting') RETURNING id`, [db.orgId, db.userId])).rows[0].id
  await onTranscribeJobFinished(db, { id: accepted.jobId, org_id: db.orgId, status: 'succeeded', transcript_id: transcript, error: null, capture_meta: { meetingBotRunId: run.id } })

  const detail = await (await call('GET', `/api/meeting-bot/runs/${run.id}`)).json() as any
  assert.equal(detail.run.state, 'complete')
  assert.equal(detail.run.transcript_id, transcript)
  assert.deepEqual(detail.events.map((e: any) => e.state), ['invited', 'joining', 'lobby', 'joined', 'recording', 'processing', 'complete'])
  const list = await (await call('GET', '/api/meeting-bot/runs')).json() as any
  assert.equal(list.botConfigured, true)
  assert.ok(list.runs.some((r: any) => r.id === run.id))
})

test('callbacks without the run token are 401; bad events are 400', async () => {
  const { run } = await (await call('POST', '/api/meeting-bot/runs', { joinUrl: 'https://us02web.zoom.us/j/81234567890' })).json() as any
  const noAuth = await fetch(`${base}/api/meeting-bot/runs/${run.id}/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ contractVersion: 1, dispatchId: crypto.randomUUID(), botInstanceId: 'x', seq: 1, state: 'joining', at: new Date().toISOString() }) })
  assert.equal(noAuth.status, 401)
  const bad = await fetch(`${base}/api/meeting-bot/runs/${run.id}/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer mbt_x' }, body: '{"state":"nope"}' })
  assert.equal(bad.status, 400)
  await dispatchRun(db, bot, { secret: SECRET, callbackBaseUrl: base }, { runId: run.id, scheduleRev: 1 })
  const d = dispatches.at(-1)
  const valid = { contractVersion: 1, dispatchId: d.dispatchId, botInstanceId: 'x', seq: 1, state: 'joining', at: new Date().toISOString() }
  const user = await fetch(`${base}/api/meeting-bot/runs/${run.id}/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer user' }, body: JSON.stringify(valid) })
  assert.equal(user.status, 401, 'a user session is not a run token')
  assert.equal((await db.q.query(`SELECT state FROM meeting_bot_runs WHERE id = $1`, [run.id])).rows[0].state, 'invited')
})

test('start is idempotent, cancel works, viewers are refused, unknown runs are 404', async () => {
  const { run } = await (await call('POST', '/api/meeting-bot/runs', { joinUrl: 'https://meet.google.com/abc-defg-hij', startsAt: new Date(Date.now() + 86_400_000).toISOString() })).json() as any
  const s1 = await (await call('POST', `/api/meeting-bot/runs/${run.id}/start`)).json() as any
  const s2 = await (await call('POST', `/api/meeting-bot/runs/${run.id}/start`)).json() as any
  assert.equal(s1.run.state, 'invited'); assert.equal(s2.run.state, 'invited')
  role = 'viewer'
  try { assert.equal((await call('POST', `/api/meeting-bot/runs/${run.id}/cancel`)).status, 403) } finally { role = 'owner' }
  const c = await (await call('POST', `/api/meeting-bot/runs/${run.id}/cancel`)).json() as any
  assert.equal(c.run.state, 'cancelled')
  for (const k of ['org_id', 'dispatch_id', 'bot_instance_id', 'created_by', 'schedule_rev']) assert.equal(k in c.run, false, `cancel leaks ${k}`)
  assert.equal((await call('POST', `/api/meeting-bot/runs/${run.id}/cancel`)).status, 409)
  assert.equal((await call('GET', `/api/meeting-bot/runs/${crypto.randomUUID()}`)).status, 404)
})

test('not configured: status says so, creating runs and feeds is 503', async () => {
  botConfigured = false
  try {
    assert.deepEqual(await (await call('GET', '/api/meeting-bot/status')).json(), { configured: false, reachable: false, googleSignedIn: false, busy: false })
    assert.equal((await call('POST', '/api/meeting-bot/runs', { joinUrl: 'https://meet.google.com/abc-defg-hij' })).status, 503)
    assert.equal((await call('POST', '/api/calendar-feeds', { label: 'x', url: 'https://cal.example/x.ics' })).status, 503)
  } finally { botConfigured = true }
  assert.equal((await (await call('GET', '/api/meeting-bot/status')).json() as any).googleSignedIn, true)
})

test('calendar feed lifecycle: add polls at once, never returns the URL, poll-now, disable, delete cancels its runs', async () => {
  const url = `http://cal.lan:${icsPort}/private-SECRET123/basic.ics`
  const res = await call('POST', '/api/calendar-feeds', { label: 'Work', url, timezone: 'Africa/Nairobi' })
  assert.equal(res.status, 201)
  const { feed } = await res.json() as any
  assert.equal(feed.host, 'cal.lan')
  assert.equal(feed.upcoming_count, 1)
  assert.equal(feed.last_error, null)
  assert.doesNotMatch(JSON.stringify(feed), /SECRET123/)
  const listed = await (await call('GET', '/api/calendar-feeds')).json() as any
  assert.doesNotMatch(JSON.stringify(listed), /SECRET123|private-/)

  icsStart = new Date(Date.now() + 3 * 3_600_000)
  const polled = await (await call('POST', `/api/calendar-feeds/${feed.id}/poll`)).json() as any
  assert.equal(polled.feed.upcoming_count, 1)
  const run = (await db.q.query(`SELECT * FROM meeting_bot_runs WHERE feed_id = $1`, [feed.id])).rows[0]
  assert.equal(new Date(run.starts_at).getTime(), Math.floor(icsStart.getTime() / 1000) * 1000, 'moved meeting rescheduled the same run')
  assert.equal(run.provider, 'teams')

  const patched = await (await call('PATCH', `/api/calendar-feeds/${feed.id}`, { enabled: false, timezone: 'UTC' })).json() as any
  assert.equal(patched.feed.enabled, false); assert.equal(patched.feed.timezone, 'UTC')
  assert.equal((await call('PATCH', `/api/calendar-feeds/${feed.id}`, { timezone: 'Not/AZone' })).status, 400)

  assert.equal((await call('DELETE', `/api/calendar-feeds/${feed.id}`)).status, 204)
  assert.equal((await db.q.query(`SELECT state FROM meeting_bot_runs WHERE id = $1`, [run.id])).rows[0].state, 'cancelled')
  assert.equal((await call('DELETE', `/api/calendar-feeds/${feed.id}`)).status, 404)
})

test('feed URLs must be https by default and cannot carry credentials', async () => {
  // This router's policy allows http (test); credentials are always refused.
  assert.equal((await call('POST', '/api/calendar-feeds', { label: 'x', url: 'https://u:p@cal.example/x.ics' })).status, 400)
  const unreachable = await (await call('POST', '/api/calendar-feeds', { label: 'Bad', url: 'https://nowhere.invalid/x.ics' })).json() as any
  assert.match(unreachable.feed.last_error, /Could not resolve/)
})

test('audio uploads are refused before the body is read: bad token, wrong instance, wrong type, too big, no length', async () => {
  const { run } = await (await call('POST', '/api/meeting-bot/runs', { joinUrl: 'https://meet.google.com/abc-defg-hij' })).json() as any
  await dispatchRun(db, bot, { secret: SECRET, callbackBaseUrl: base }, { runId: run.id, scheduleRev: 1 })
  const d = dispatches.at(-1)
  await fetch(`${base}/api/meeting-bot/runs/${run.id}/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${d.runToken}` },
    body: JSON.stringify({ contractVersion: 1, dispatchId: d.dispatchId, botInstanceId: 'bot-9', seq: 1, state: 'joining', at: new Date().toISOString() }) })
  const put = (headers: Record<string, string>, body: any = Buffer.from('x')) =>
    fetch(`${base}/api/meeting-bot/runs/${run.id}/audio`, { method: 'PUT', headers: { 'content-type': 'audio/ogg', 'x-semaje-bot-instance': 'bot-9', authorization: `Bearer ${d.runToken}`, ...headers }, body })
  assert.equal((await put({ authorization: 'Bearer mbt_nope' })).status, 401)
  assert.equal((await put({ 'x-semaje-bot-instance': 'bot-other' })).status, 409)
  assert.equal((await put({ 'content-type': 'video/webm' })).status, 415)
  assert.equal((await put({})).status, 409, 'joining: not ready for audio yet')
  // A huge declared length is refused from the headers alone (the gate never reads the body).
  const { request } = await import('node:http')
  const status = await new Promise<number>((resolve, reject) => {
    const req = request(`${base}/api/meeting-bot/runs/${run.id}/audio`, { method: 'PUT', headers: { 'content-type': 'audio/ogg', 'content-length': String(700 * 1024 * 1024), 'x-semaje-bot-instance': 'bot-9', authorization: `Bearer ${d.runToken}` } },
      res => { res.resume(); resolve(res.statusCode!) })
    req.on('error', reject); req.write('x'); setTimeout(() => req.destroy(), 500)
  })
  assert.equal(status, 413)
})
