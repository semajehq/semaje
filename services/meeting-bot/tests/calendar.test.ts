// Calendar feeds: SSRF policy, guarded fetch, recurrence expansion, run sync (PGlite).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { makeDb, type TestDb } from './pglite.ts'
import {
  addressAllowed, beginPoll, expandOccurrences, expandOccurrencesBounded, fetchIcs, findJoinUrl, pollFeed, syncFeedOccurrences, zonedToUtc,
  type FetchPolicy, type FeedRow,
} from '../src/calendar.ts'
import { sealSecret } from '../src/secret-box.ts'
import type { BotClient } from '../src/runs.ts'

// ── address policy ──

test('private, loopback, CGNAT, mapped and reserved addresses are refused; public ones pass', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.10', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fd12::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1', '224.0.0.1', '198.18.0.1']) {
    assert.equal(addressAllowed(a, 'cal.example.com', []), false, a)
  }
  for (const a of ['8.8.8.8', '142.250.72.14', '2607:f8b0:4005:80a::200e']) assert.equal(addressAllowed(a, 'cal.example.com', []), true, a)
})

test('operator allowlist opens private addresses for named hosts only; metadata stays denied', () => {
  assert.equal(addressAllowed('192.168.1.5', 'nextcloud.lan', ['nextcloud.lan']), true)
  assert.equal(addressAllowed('192.168.1.5', 'other.lan', ['nextcloud.lan']), false)
  for (const a of ['169.254.169.254', 'fe80::1', 'fd00:ec2::254', '::ffff:169.254.169.254']) {
    assert.equal(addressAllowed(a, 'nextcloud.lan', ['nextcloud.lan']), false, a)
  }
})

// ── guarded fetch (local server, fake DNS) ──

let server: Server
let port = 0
let hits: string[] = []
before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url!)
    if (req.url === '/ok.ics') { res.writeHead(200, { 'content-type': 'text/calendar' }); return res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n') }
    if (req.url === '/to-internal') { res.writeHead(302, { location: `http://internal.svc:${port}/ok.ics` }); return res.end() }
    if (req.url === '/to-ok') { res.writeHead(302, { location: `/ok.ics` }); return res.end() }
    if (req.url === '/loop') { res.writeHead(302, { location: `/loop` }); return res.end() }
    if (req.url === '/big') { res.writeHead(200); return res.end(Buffer.alloc(2048, 65)) }
    if (req.url === '/slow') return // never answers
    res.writeHead(404); res.end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})
after(() => { server.closeAllConnections(); server.close() })

const fakeDns = (map: Record<string, string>): FetchPolicy['lookup'] => (host, cb) =>
  map[host] ? cb(null, [{ address: map[host], family: 4 }]) : cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), [])

const policy = (over: Partial<FetchPolicy> = {}): FetchPolicy => ({
  allowHttp: true, allowedPrivateHosts: ['cal.lan'], timeoutMs: 2000, maxBytes: 1024, maxRedirects: 3,
  lookup: fakeDns({ 'cal.lan': '127.0.0.1', 'internal.svc': '127.0.0.1', 'public.example': '127.0.0.1' }), ...over,
})

test('fetch works for an allowlisted host and follows a same-host redirect', async () => {
  assert.match(await fetchIcs(`http://cal.lan:${port}/ok.ics`, policy()), /BEGIN:VCALENDAR/)
  assert.match(await fetchIcs(`http://cal.lan:${port}/to-ok`, policy()), /BEGIN:VCALENDAR/)
})

test('a public-looking host that resolves to loopback is refused before any request', async () => {
  hits = []
  await assert.rejects(fetchIcs(`http://public.example:${port}/ok.ics`, policy()), /private or reserved/)
  assert.deepEqual(hits, [])
})

test('a redirect to an internal host is refused on that hop', async () => {
  hits = []
  await assert.rejects(fetchIcs(`http://cal.lan:${port}/to-internal`, policy()), /internal\.svc resolves to a private/)
  assert.deepEqual(hits, ['/to-internal'])
})

test('http is refused unless enabled; literal private IPs are refused; caps hold', async () => {
  await assert.rejects(fetchIcs(`http://cal.lan:${port}/ok.ics`, policy({ allowHttp: false })), /must use https/)
  await assert.rejects(fetchIcs(`http://127.0.0.1:${port}/ok.ics`, policy()), /private or reserved/)
  await assert.rejects(fetchIcs(`http://cal.lan:${port}/loop`, policy()), /Too many redirects/)
  await assert.rejects(fetchIcs(`http://cal.lan:${port}/big`, policy()), /larger than/)
  await assert.rejects(fetchIcs(`http://cal.lan:${port}/missing`, policy()), /HTTP 404/)
  await assert.rejects(fetchIcs(`http://cal.lan:${port}/slow`, policy({ timeoutMs: 200 })), /timed out/)
  await assert.rejects(fetchIcs(`http://u:p@cal.lan:${port}/ok.ics`, policy()), /credentials/)
})

// ── ICS expansion ──

const NOW = new Date('2026-12-07T08:00:00Z') // Monday

const GOOGLE_WEEKLY = `BEGIN:VCALENDAR
PRODID:-//Google Inc//Google Calendar 70.9054//EN
VERSION:2.0
BEGIN:VTIMEZONE
TZID:Africa/Nairobi
BEGIN:STANDARD
TZOFFSETFROM:+0300
TZOFFSETTO:+0300
TZNAME:EAT
DTSTART:19700101T000000
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
DTSTART;TZID=Africa/Nairobi:20261102T120000
DTEND;TZID=Africa/Nairobi:20261102T123000
RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR
EXDATE;TZID=Africa/Nairobi:20261208T120000
UID:standup-1@google.com
SUMMARY:Standup
X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij
DESCRIPTION:Join with Google Meet: https://meet.google.com/abc-defg-hij
END:VEVENT
BEGIN:VEVENT
DTSTART;TZID=Africa/Nairobi:20261207T150000
DTEND;TZID=Africa/Nairobi:20261207T153000
RECURRENCE-ID;TZID=Africa/Nairobi:20261207T120000
UID:standup-1@google.com
SUMMARY:Standup (moved)
X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij
END:VEVENT
END:VCALENDAR`.replace(/\n/g, '\r\n')

const OUTLOOK_TEAMS = `BEGIN:VCALENDAR
PRODID:Microsoft Exchange Server 2010
VERSION:2.0
BEGIN:VTIMEZONE
TZID:E. Africa Standard Time
BEGIN:STANDARD
DTSTART:16010101T000000
TZOFFSETFROM:+0300
TZOFFSETTO:+0300
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:040000008200E00074C5B7101A82E008
SUMMARY:Design review
DTSTART;TZID=E. Africa Standard Time:20261207T140000
DTEND;TZID=E. Africa Standard Time:20261207T150000
LOCATION:Microsoft Teams Meeting
X-MICROSOFT-SKYPETEAMSMEETINGURL:https://teams.microsoft.com/l/meetup-join/19%3ameeting_YmFk%40thread.v2/0?context=%7b%7d
END:VEVENT
BEGIN:VEVENT
UID:cancelled-1
SUMMARY:Cancelled sync
STATUS:CANCELLED
DTSTART:20261207T100000Z
LOCATION:https://us02web.zoom.us/j/81234567890?pwd=x
END:VEVENT
BEGIN:VEVENT
UID:allday-1
SUMMARY:Holiday
DTSTART;VALUE=DATE:20261207
LOCATION:https://meet.google.com/zzz-zzzz-zzz
END:VEVENT
BEGIN:VEVENT
UID:nolink-1
SUMMARY:Lunch
DTSTART:20261207T110000Z
END:VEVENT
END:VCALENDAR`.replace(/\n/g, '\r\n')

const APPLE_FLOATING = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:floating-1
SUMMARY:Zoom 1:1
DTSTART:20261207T170000
DESCRIPTION:Join: <https://acme.zoom.us/j/98765432101?pwd=abc>.
END:VEVENT
BEGIN:VEVENT
UID:iana-no-vtimezone
SUMMARY:Berlin call
DTSTART;TZID=Europe/Berlin:20261207T100000
URL:https://meet.google.com/abc-defg-hij
END:VEVENT
END:VCALENDAR`.replace(/\n/g, '\r\n')

test('Google weekly series: EXDATE skips, a moved override keeps the original key', () => {
  const occ = expandOccurrences(GOOGLE_WEEKLY, { now: NOW, timezone: 'UTC' }).occurrences
  // Window: Mon 07:50Z .. Tue 08:00Z. Mon 12:00 EAT (09:00Z) moved to 15:00 EAT (12:00Z); Tue is EXDATEd.
  assert.equal(occ.length, 1)
  assert.equal(occ[0].title, 'Standup (moved)')
  assert.equal(occ[0].startsAt.toISOString(), '2026-12-07T12:00:00.000Z')
  assert.equal(occ[0].externalUid, 'standup-1@google.com|2026-12-07T09:00:00.000Z')
  assert.equal(occ[0].provider, 'meet')
})

test('Outlook: Windows TZID via VTIMEZONE, Teams URL property, cancelled flagged, all-day skipped, no-link kept for counting', () => {
  const occ = expandOccurrences(OUTLOOK_TEAMS, { now: NOW, timezone: 'UTC' }).occurrences
  const byUid = Object.fromEntries(occ.map(o => [o.externalUid, o]))
  assert.equal(byUid['040000008200E00074C5B7101A82E008'].startsAt.toISOString(), '2026-12-07T11:00:00.000Z')
  assert.equal(byUid['040000008200E00074C5B7101A82E008'].provider, 'teams')
  assert.equal(byUid['cancelled-1'].cancelled, true)
  assert.equal(byUid['allday-1'], undefined)
  assert.equal(byUid['nolink-1'].joinUrl, null)
})

test('floating times use the feed time zone; IANA TZIDs without VTIMEZONE still resolve; link punctuation is trimmed', () => {
  const occ = expandOccurrences(APPLE_FLOATING, { now: NOW, timezone: 'Africa/Nairobi' }).occurrences
  const byUid = Object.fromEntries(occ.map(o => [o.externalUid, o]))
  assert.equal(byUid['floating-1'].startsAt.toISOString(), '2026-12-07T14:00:00.000Z')
  assert.equal(byUid['floating-1'].joinUrl, 'https://acme.zoom.us/j/98765432101?pwd=abc')
  assert.equal(byUid['iana-no-vtimezone'].startsAt.toISOString(), '2026-12-07T09:00:00.000Z')
})

test('zonedToUtc handles DST edges', () => {
  assert.equal(zonedToUtc(2026, 3, 29, 3, 30, 0, 'Europe/Berlin').toISOString(), '2026-03-29T01:30:00.000Z')
  assert.equal(zonedToUtc(2026, 7, 1, 9, 0, 0, 'America/New_York').toISOString(), '2026-07-01T13:00:00.000Z')
})

test('join URL priority: conference property beats description', () => {
  const item = { getFirstPropertyValue: (p: string) => ({ 'x-google-conference': 'https://meet.google.com/aaa-bbbb-ccc', description: 'https://zoom.us/j/123456789' } as any)[p] }
  assert.equal(findJoinUrl(item)?.provider, 'meet')
})

// ── sync (PGlite) ──

let db: TestDb
before(async () => { db = await makeDb() })
after(async () => { await db.close() })

const stops: string[] = []
const bot: BotClient = {
  configured: true,
  async dispatch() { return { status: 202 } },
  async stop(id) { stops.push(id); return { status: 204 } },
  async status() { return { status: 200 } },
}

async function feed(): Promise<FeedRow> {
  return (await db.q.query(
    `INSERT INTO calendar_feeds (org_id, created_by, label, url_secret, url_host, timezone) VALUES ($1,$2,'Work',$3,'cal.lan','UTC') RETURNING *`,
    [db.orgId, db.userId, 'http://cal.lan/x.ics'])).rows[0]
}

const occ = (uid: string, startsAt: string, joinUrl = 'https://meet.google.com/abc-defg-hij') =>
  ({ externalUid: uid, title: 'Sync', startsAt: new Date(startsAt), joinUrl, provider: 'meet' as const, cancelled: false })

test('sync creates runs once, reschedules moved ones, cancels removed ones, and tells claimed bots to stop', async () => {
  const f = await feed()
  const now = new Date()
  const t1 = new Date(now.getTime() + 3_600_000).toISOString()
  const t2 = new Date(now.getTime() + 7_200_000).toISOString()
  const snap = () => beginPoll(db.q, f.id)
  const r1 = await syncFeedOccurrences(db, bot, f, [occ('a', t1), occ('b', t2), { ...occ('c', t2), joinUrl: null }], now, await snap())
  assert.deepEqual([r1.created, r1.skippedNoLink], [2, 1])
  const again = await syncFeedOccurrences(db, bot, f, [occ('a', t1), occ('b', t2)], now, await snap())
  assert.deepEqual([again.created, again.rescheduled, again.cancelled], [0, 0, 0])

  await db.q.query(`UPDATE meeting_bot_runs SET dispatch_id = gen_random_uuid() WHERE feed_id = $1 AND external_uid = 'b'`, [f.id])
  const moved = new Date(now.getTime() + 5_400_000).toISOString()
  const r3 = await syncFeedOccurrences(db, bot, f, [occ('a', moved)], now, await snap())
  assert.deepEqual([r3.rescheduled, r3.cancelled], [1, 1])
  const rows = Object.fromEntries((await db.q.query(`SELECT * FROM meeting_bot_runs WHERE feed_id = $1`, [f.id])).rows.map((r: any) => [r.external_uid, r]))
  assert.equal(new Date(rows.a.starts_at).toISOString(), moved)
  assert.equal(rows.a.schedule_rev, 2)
  assert.equal(rows.b.state, 'cancelled')
  assert.equal(stops.length, 1, 'only the claimed run gets a stop')
})

test('pollFeed records a readable error without leaking the URL', async () => {
  const f = await feed()
  const res = await pollFeed(db, bot, f, { ...policy(), lookup: fakeDns({}) })
  assert.equal(res, null)
  const row = (await db.q.query(`SELECT last_error, url_secret FROM calendar_feeds WHERE id = $1`, [f.id])).rows[0]
  assert.match(row.last_error, /Could not resolve cal\.lan/)
  assert.doesNotMatch(row.last_error, /x\.ics/)
})

test('secret box: sealed values round-trip, carry no plaintext, and need the key', async () => {
  const { openSecret } = await import('../src/secret-box.ts')
  const env = { DATA_ENCRYPTION_KEY: 'k1' }
  const sealed = sealSecret('https://calendar.google.com/calendar/ical/me/private-abc/basic.ics', env)
  assert.match(sealed, /^enc:v1:/)
  assert.doesNotMatch(sealed, /private-abc/)
  assert.equal(openSecret(sealed, env), 'https://calendar.google.com/calendar/ical/me/private-abc/basic.ics')
  assert.notEqual(sealSecret('x', env), sealSecret('x', env), 'random IV per seal')
  assert.throws(() => openSecret(sealed, {}), /DATA_ENCRYPTION_KEY/)
  assert.throws(() => openSecret(sealed, { DATA_ENCRYPTION_KEY: 'wrong' }))
  assert.equal(sealSecret('plain', {}), 'plain')
})

// ── Codex review regressions (2026-12-04) ──

const TWO_SERIES = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:series-a
SUMMARY:A
DTSTART:20261207T090000Z
RRULE:FREQ=DAILY;COUNT=3
LOCATION:https://meet.google.com/aaa-aaaa-aaa
END:VEVENT
BEGIN:VEVENT
UID:series-b
SUMMARY:B
DTSTART:20261207T090000Z
RRULE:FREQ=DAILY;COUNT=3
LOCATION:https://meet.google.com/bbb-bbbb-bbb
END:VEVENT
BEGIN:VEVENT
UID:series-b
RECURRENCE-ID:20261207T090000Z
SUMMARY:B moved
DTSTART:20261207T100000Z
LOCATION:https://meet.google.com/bbb-bbbb-bbb
END:VEVENT
END:VCALENDAR`.replace(/\n/g, '\r\n')

test('an override from one series never leaks into another series at the same time', () => {
  const { occurrences } = expandOccurrences(TWO_SERIES, { now: NOW, timezone: 'UTC' })
  const a = occurrences.find(o => o.externalUid === 'series-a|2026-12-07T09:00:00.000Z')!
  const b = occurrences.find(o => o.externalUid === 'series-b|2026-12-07T09:00:00.000Z')!
  assert.equal(a.title, 'A'); assert.equal(a.startsAt.toISOString(), '2026-12-07T09:00:00.000Z')
  assert.equal(b.title, 'B moved'); assert.equal(b.startsAt.toISOString(), '2026-12-07T10:00:00.000Z')
})

const OLD_HOURLY = `BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
UID:hourly
DTSTART:20200101T000000Z
RRULE:FREQ=HOURLY
LOCATION:https://meet.google.com/hhh-hhhh-hhh
END:VEVENT
END:VCALENDAR`.replace(/\n/g, '\r\n')

test('a series that hits the iteration cap is reported incomplete, and sync never cancels its runs', async () => {
  const exp = expandOccurrences(OLD_HOURLY, { now: NOW, timezone: 'UTC', maxIterations: 100 })
  assert.deepEqual(exp.incompleteUids, ['hourly'])
  const f = await feed()
  const now = new Date()
  const soon = new Date(now.getTime() + 3_600_000).toISOString()
  await syncFeedOccurrences(db, bot, f, [occ('hourly|x', soon), occ('hourly|with|pipe|y', soon)], now, await beginPoll(db.q, f.id))
  const res = await syncFeedOccurrences(db, bot, f, { occurrences: [], incompleteUids: ['hourly', 'hourly|with|pipe'] }, now, await beginPoll(db.q, f.id))
  assert.equal(res.cancelled, 0)
})

test('an older poll generation finishing late is dropped', async () => {
  const f = await feed()
  const now = new Date()
  const soon = new Date(now.getTime() + 3_600_000).toISOString()
  const g1 = await beginPoll(db.q, f.id)
  const g2 = await beginPoll(db.q, f.id)
  const newer = await syncFeedOccurrences(db, bot, f, [occ('n1', soon)], now, g2)
  assert.equal(newer.created, 1)
  const older = await syncFeedOccurrences(db, bot, f, [], now, g1)
  assert.equal(older.stale, true)
  const state = (await db.q.query(`SELECT state FROM meeting_bot_runs WHERE feed_id = $1`, [f.id])).rows[0].state
  assert.equal(state, 'invited', 'the stale empty snapshot must not cancel the run')
})

test('bounded expansion runs in a worker and matches the in-process result', async () => {
  const inline = expandOccurrences(GOOGLE_WEEKLY, { now: NOW, timezone: 'UTC' })
  const bounded = await expandOccurrencesBounded(GOOGLE_WEEKLY, { now: NOW, timezone: 'UTC' })
  assert.deepEqual(bounded.occurrences.map(o => [o.externalUid, o.startsAt.toISOString()]), inline.occurrences.map(o => [o.externalUid, o.startsAt.toISOString()]))
})

test('bounded expansion gives up on a calendar that takes too long', async () => {
  await assert.rejects(expandOccurrencesBounded(OLD_HOURLY, { now: NOW, timezone: 'UTC', maxIterations: 50_000_000 }, 1), /took too long/)
})
