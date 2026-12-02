// Calendar (ICS) feeds: guarded fetch, occurrence expansion, run sync. contract.md "Calendar feeds".
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { BlockList, isIP } from 'node:net'
import ICAL from 'ical.js'
import { parseMeetingUrl, type BotProvider } from '@semaje/schemas'
import type { Queryable } from './db.ts'
import { openSecret } from './secret-box.ts'
import {
  DEFAULT_BOT_NAME, TERMINAL, createRun, rescheduleLocked, type RunDeps, type RunRow, type BotClient,
} from './runs.ts'

// ── Address policy ────────────────────────────────────────────

const blocked = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32],
  ['100::', 64], ['2002::', 16],
] as const) blocked.addSubnet(net, prefix, 'ipv6')

const alwaysDenied = new BlockList()
alwaysDenied.addSubnet('169.254.0.0', 16, 'ipv4')
alwaysDenied.addSubnet('fe80::', 10, 'ipv6')
alwaysDenied.addAddress('fd00:ec2::254', 'ipv6')

function normalize(address: string): { addr: string, type: 'ipv4' | 'ipv6' } {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return { addr: mapped[1], type: 'ipv4' }
  return { addr: address, type: isIP(address) === 6 ? 'ipv6' : 'ipv4' }
}

/** Is this resolved address acceptable for a feed on `host`? */
export function addressAllowed(address: string, host: string, allowedPrivateHosts: readonly string[]): boolean {
  const { addr, type } = normalize(address)
  if (alwaysDenied.check(addr, type)) return false
  if (!blocked.check(addr, type)) return true
  return allowedPrivateHosts.includes(host.toLowerCase())
}

// ── Guarded fetch ─────────────────────────────────────────────

export interface FetchPolicy {
  allowHttp: boolean
  allowedPrivateHosts: readonly string[]
  timeoutMs: number
  maxBytes: number
  maxRedirects: number
  /** Test seam; defaults to node:dns lookup. */
  lookup?: (host: string, cb: (err: Error | null, addrs: LookupAddress[]) => void) => void
}

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): FetchPolicy {
  return {
    allowHttp: env.SEMAJE_ALLOW_HTTP_ICS === '1',
    allowedPrivateHosts: (env.SEMAJE_ICS_ALLOWED_PRIVATE_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    timeoutMs: 15_000,
    maxBytes: 5 * 1024 * 1024,
    maxRedirects: 3,
  }
}

export class FeedFetchError extends Error {}

/** Safe, short description for last_error / logs: never the URL (it is a secret). */
function describeHost(u: URL) { return u.hostname }

export async function fetchIcs(rawUrl: string, policy: FetchPolicy): Promise<string> {
  let url = new URL(rawUrl)
  const deadline = Date.now() + policy.timeoutMs
  for (let hop = 0; hop <= policy.maxRedirects; hop += 1) {
    if (url.protocol !== 'https:' && !(policy.allowHttp && url.protocol === 'http:')) throw new FeedFetchError(`Feed must use https (${describeHost(url)}).`)
    if (url.username || url.password) throw new FeedFetchError('Feed URLs with embedded credentials are not supported.')
    const res = await requestOnce(url, policy, deadline)
    if (res.status >= 300 && res.status < 400 && res.location) {
      res.body.destroy()
      url = new URL(res.location, url)
      continue
    }
    if (res.status !== 200) { res.body.destroy(); throw new FeedFetchError(`Calendar server ${describeHost(url)} answered HTTP ${res.status}.`) }
    return readCapped(res.body, policy.maxBytes, deadline)
  }
  throw new FeedFetchError('Too many redirects.')
}

function requestOnce(url: URL, policy: FetchPolicy, deadline: number): Promise<{ status: number, location?: string, body: IncomingMessage }> {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const lookupImpl = policy.lookup ?? ((h, cb) => dnsLookup(h, { all: true, verbatim: true }, cb as any))
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return reject(new FeedFetchError('Calendar fetch timed out.'))
    const lookup = (hostname: string, opts: any, cb: any) => {
      lookupImpl(hostname, (err, addrs) => {
        if (err) return cb(new FeedFetchError(`Could not resolve ${hostname}.`))
        if (!addrs.length) return cb(new FeedFetchError(`Could not resolve ${hostname}.`))
        // Every resolved address must pass, so the socket can only reach a checked address.
        const bad = addrs.find(a => !addressAllowed(a.address, host, policy.allowedPrivateHosts))
        if (bad) return cb(new FeedFetchError(`${hostname} resolves to a private or reserved address; ask your admin to allow it with SEMAJE_ICS_ALLOWED_PRIVATE_HOSTS.`))
        if (opts?.all) return cb(null, addrs)
        cb(null, addrs[0].address, addrs[0].family)
      })
    }
    if (isIP(host)) {
      if (!addressAllowed(host, host, policy.allowedPrivateHosts)) {
        return reject(new FeedFetchError('Feed address is private or reserved.'))
      }
    }
    // agent:false -> a fresh socket per request, so every hop goes through `lookup` (no pooled socket reuse).
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'GET', lookup, agent: false, headers: { 'user-agent': 'semaje-calendar/1.0', accept: 'text/calendar, */*;q=0.5' },
    }, res => { clearTimeout(timer); resolve({ status: res.statusCode || 0, location: res.headers.location, body: res }) })
    // Wall-clock deadline: covers DNS, connect, TLS and slow headers (socket `timeout` only measures idleness).
    const timer = setTimeout(() => req.destroy(new FeedFetchError('Calendar fetch timed out.')), remaining)
    req.on('error', e => { clearTimeout(timer); reject(e instanceof FeedFetchError ? e : new FeedFetchError(`Could not fetch the calendar from ${describeHost(url)} (${(e as any).code || e.message}).`)) })
    req.end()
  })
}

function readCapped(body: IncomingMessage, maxBytes: number, deadline: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => body.destroy(new FeedFetchError('Calendar fetch timed out.')), Math.max(1, deadline - Date.now()))
    body.on('data', (c: Buffer) => {
      size += c.length
      if (size > maxBytes) body.destroy(new FeedFetchError(`Calendar is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`))
      else chunks.push(c)
    })
    body.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')) })
    body.on('error', e => { clearTimeout(timer); reject(e instanceof FeedFetchError ? e : new FeedFetchError('Calendar download failed.')) })
  })
}

// ── Parsing + expansion ───────────────────────────────────────

export interface Expansion {
  occurrences: Occurrence[]
  /** UIDs whose expansion hit the iteration cap: never cancel their runs from this snapshot. */
  incompleteUids: string[]
}

export interface Occurrence {
  externalUid: string
  title: string
  startsAt: Date
  joinUrl: string | null
  provider: BotProvider | null
  cancelled: boolean
}

const URL_RE = /https:\/\/[^\s<>"'()\[\]{}\\]+/g

export function findJoinUrl(item: { getFirstPropertyValue(name: string): unknown }): { url: string, provider: BotProvider } | null {
  for (const prop of ['x-google-conference', 'x-microsoft-skypeteamsmeetingurl', 'url', 'location', 'description']) {
    const v = item.getFirstPropertyValue(prop)
    if (v == null) continue
    for (const candidate of String(v).match(URL_RE) || []) {
      const hit = parseMeetingUrl(candidate.replace(/[.,;:!?>]+$/, ''))
      if (hit) return hit
    }
  }
  return null
}

function isIana(tz: string) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
}

/** Wall-clock components in `tz` -> UTC instant. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date {
  let guess = Date.UTC(y, mo - 1, d, h, mi, s)
  for (let i = 0; i < 3; i += 1) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(guess)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]))
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
    const diff = asUtc - Date.UTC(y, mo - 1, d, h, mi, s)
    if (diff === 0) break
    guess -= diff
  }
  return new Date(guess)
}

/** ICAL.Time -> Date. Registered zones and UTC via ical.js; IANA TZIDs via Intl; floating/unknown via the feed zone. */
export function toInstant(t: any, feedTz: string): Date {
  const tzid: string | undefined = t.zone?.tzid
  if (tzid === 'UTC' || tzid === 'Z') return t.toJSDate()
  if (tzid && tzid !== 'floating' && ICAL.TimezoneService.has(tzid)) return new Date(t.toUnixTime() * 1000)
  const zone = (t.timezone && isIana(t.timezone) ? t.timezone : null) ?? (tzid && tzid !== 'floating' && isIana(tzid) ? tzid : feedTz)
  return zonedToUtc(t.year, t.month, t.day, t.hour, t.minute, t.second, zone)
}

export const MAX_ITERATIONS = 100_000

export interface ExpandOptions { now: Date, horizonHours?: number, lookbackMinutes?: number, timezone: string, maxIterations?: number }

export function expandOccurrences(ics: string, opts: ExpandOptions): Expansion {
  const maxIterations = opts.maxIterations ?? MAX_ITERATIONS
  const incomplete = new Set<string>()
  const from = new Date(opts.now.getTime() - (opts.lookbackMinutes ?? 10) * 60_000)
  const to = new Date(opts.now.getTime() + (opts.horizonHours ?? 24) * 3_600_000)
  ICAL.TimezoneService.reset()
  const root = new ICAL.Component(ICAL.parse(ics))
  for (const vtz of root.getAllSubcomponents('vtimezone')) ICAL.TimezoneService.register(vtz)

  const byUid = new Map<string, { master?: any, exceptions: any[] }>()
  for (const comp of root.getAllSubcomponents('vevent')) {
    const uid = String(comp.getFirstPropertyValue('uid') || '')
    if (!uid) continue
    const slot = byUid.get(uid) ?? { exceptions: [] }
    if (comp.hasProperty('recurrence-id')) slot.exceptions.push(comp)
    else slot.master = comp
    byUid.set(uid, slot)
  }

  const out: Occurrence[] = []
  const make = (uid: string, keyStart: Date | null, item: any, start: any): Occurrence | null => {
    if (start.isDate) return null // all-day entries are not meetings
    const startsAt = toInstant(start, opts.timezone)
    if (startsAt < from || startsAt > to) return null
    const join = findJoinUrl(item.component ?? item)
    const status = String((item.component ?? item).getFirstPropertyValue('status') || '').toUpperCase()
    return {
      externalUid: keyStart ? `${uid}|${keyStart.toISOString()}` : uid,
      title: String(item.summary ?? (item.component ?? item).getFirstPropertyValue('summary') ?? '').slice(0, 300),
      startsAt, joinUrl: join?.url ?? null, provider: join?.provider ?? null, cancelled: status === 'CANCELLED',
    }
  }

  for (const [uid, slot] of byUid) {
    if (!slot.master) {
      // Orphan overrides (Google sometimes exports these): each is its own instance.
      for (const ex of slot.exceptions) {
        const ev = new ICAL.Event(ex)
        const occ = make(uid, toInstant(ev.recurrenceId, opts.timezone), ev, ev.startDate)
        if (occ) out.push(occ)
      }
      continue
    }
    // Pass this UID's overrides explicitly: the bare constructor relates every override in the
    // calendar, including other series' (Codex review 2026-12-04).
    const event = new ICAL.Event(slot.master, { exceptions: slot.exceptions, strictExceptions: true })
    if (!event.isRecurring()) {
      const occ = make(uid, null, event, event.startDate)
      if (occ) out.push(occ)
      continue
    }
    const it = event.iterator()
    const seen = new Set<string>()
    let n = 0
    let finished = false
    for (let next = it.next(); ; next = it.next(), n += 1) {
      if (!next) { finished = true; break }
      if (n >= maxIterations) break
      const original = toInstant(next, opts.timezone)
      const details = event.getOccurrenceDetails(next)
      const occ = make(uid, original, details.item, details.startDate)
      if (occ) { out.push(occ); seen.add(occ.externalUid) }
      // Overrides can move an instance far from its original slot, so only stop once both are past.
      if (original > to && toInstant(details.startDate, opts.timezone) > to) { finished = true; break }
    }
    if (!finished) incomplete.add(uid)
    // Overrides whose RECURRENCE-ID is outside the generated range but whose new start falls in the window.
    for (const ex of slot.exceptions) {
      const exEv = new ICAL.Event(ex)
      const original = toInstant(exEv.recurrenceId, opts.timezone)
      const occ = make(uid, original, exEv, exEv.startDate)
      if (occ && !seen.has(occ.externalUid)) out.push(occ)
    }
  }
  return { occurrences: out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()), incompleteUids: [...incomplete] }
}

/**
 * Runs expandOccurrences in a worker thread with a hard time limit: a pathological RRULE can spin
 * inside a single ical.js next() call, which no iteration cap can interrupt.
 */
export async function expandOccurrencesBounded(ics: string, opts: ExpandOptions, timeoutMs = 5000): Promise<Expansion> {
  const { Worker } = await import('node:worker_threads')
  const worker = new Worker(new URL('./expand-worker.ts', import.meta.url), {
    workerData: { ics, opts: { ...opts, now: opts.now.toISOString() } },
    execArgv: ['--import', 'tsx'],
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  })
  try {
    return await new Promise<Expansion>((resolve, reject) => {
      const timer = setTimeout(() => reject(new FeedFetchError('The calendar took too long to read (a recurring event rule may be too complex).')), timeoutMs)
      worker.once('message', (m: any) => {
        clearTimeout(timer)
        if (m.error) return reject(new Error(m.error))
        resolve({ incompleteUids: m.incompleteUids, occurrences: m.occurrences.map((o: any) => ({ ...o, startsAt: new Date(o.startsAt) })) })
      })
      worker.once('error', e => { clearTimeout(timer); reject(e) })
    })
  } finally {
    await worker.terminate()
  }
}

// ── Sync ──────────────────────────────────────────────────────

export const MAX_RUNS_PER_POLL = 50
const MOVE_TOLERANCE_MS = 30_000

export interface FeedRow {
  id: string, org_id: string, created_by: string | null, label: string, url_secret: string, url_host: string,
  timezone: string, bot_name: string | null, enabled: boolean,
}

export interface SyncResult { created: number, rescheduled: number, cancelled: number, updated: number, skippedNoLink: number }

/** Applies one feed's occurrences to runs. Window = what expandOccurrences returned plus its bounds. */
export async function syncFeedOccurrences(
  deps: RunDeps, bot: BotClient, feed: FeedRow, expansion: Expansion | Occurrence[], now: Date,
  generation: number,
): Promise<SyncResult & { stale?: boolean }> {
  const { occurrences, incompleteUids } = Array.isArray(expansion) ? { occurrences: expansion, incompleteUids: [] } : expansion
  const incomplete = new Set(incompleteUids)
  const result: SyncResult & { stale?: boolean } = { created: 0, rescheduled: 0, cancelled: 0, updated: 0, skippedNoLink: 0 }
  const live = new Map<string, Occurrence>()
  for (const o of occurrences) {
    if (o.cancelled) continue
    if (!o.joinUrl) { result.skippedNoLink += 1; continue }
    live.set(o.externalUid, o)
  }
  const toStop: string[] = []
  await deps.tx(async q => {
    // One sync per feed at a time, and never let an older snapshot overwrite a newer one.
    // Generations come from Postgres (beginPoll), so ordering does not depend on any host clock.
    const lockedFeed = (await q.query(`SELECT synced_generation FROM calendar_feeds WHERE id = $1 FOR UPDATE`, [feed.id])).rows[0]
    if (!lockedFeed || lockedFeed.synced_generation >= generation) { result.stale = true; return }
    await q.query(`UPDATE calendar_feeds SET synced_generation = $2 WHERE id = $1`, [feed.id, generation])
    const existing = (await q.query<RunRow>(
      `SELECT * FROM meeting_bot_runs WHERE feed_id = $1 AND (starts_at >= $2 OR state NOT IN ('complete','failed','cancelled')) FOR UPDATE`,
      [feed.id, new Date(now.getTime() - 10 * 60_000)])).rows
    const byUid = new Map(existing.map(r => [r.external_uid as string, r]))

    for (const [uid, occ] of live) {
      const run = byUid.get(uid)
      if (!run) {
        if (result.created >= MAX_RUNS_PER_POLL) continue
        await createRun(deps, {
          orgId: feed.org_id, createdBy: feed.created_by, feedId: feed.id, externalUid: uid,
          req: { joinUrl: occ.joinUrl!, startsAt: occ.startsAt.toISOString(), title: occ.title || feed.label, botName: feed.bot_name || DEFAULT_BOT_NAME },
        }, q)
        result.created += 1
        continue
      }
      if (run.state !== 'invited') continue
      if (run.join_url !== occ.joinUrl || run.title !== (occ.title || feed.label)) {
        const parsed = parseMeetingUrl(occ.joinUrl!)!
        await q.query(`UPDATE meeting_bot_runs SET join_url = $2, provider = $3, title = $4, updated_at = now() WHERE id = $1`,
          [run.id, parsed.url, parsed.provider, occ.title || feed.label])
        result.updated += 1
      }
      if (!run.starts_at || Math.abs(new Date(run.starts_at).getTime() - occ.startsAt.getTime()) > MOVE_TOLERANCE_MS) {
        if (run.dispatch_id) toStop.push(run.id)
        await rescheduleLocked(q, deps.send, run, occ.startsAt)
        result.rescheduled += 1
      }
    }

    // Invited runs from this feed that vanished (deleted or cancelled upstream) within the window we can see.
    const windowStart = new Date(now.getTime() - 10 * 60_000)
    const windowEnd = new Date(now.getTime() + 24 * 3_600_000)
    for (const run of existing) {
      if (run.state !== 'invited' || live.has(run.external_uid)) continue
      const ext = String(run.external_uid)
      if ([...incomplete].some(uid => ext === uid || ext.startsWith(uid + '|'))) continue
      if (!run.starts_at || new Date(run.starts_at) > windowEnd || new Date(run.starts_at) < windowStart) continue
      await q.query(`UPDATE meeting_bot_runs SET state = 'cancelled', terminal_at = now(), finished_at = now(), updated_at = now() WHERE id = $1`, [run.id])
      await q.query(`INSERT INTO meeting_bot_run_events (run_id, org_id, state, step, detail, source) VALUES ($1,$2,'cancelled','calendar.removed',$3,'platform')`,
        [run.id, run.org_id, 'The meeting was removed or cancelled in the calendar.'])
      if (run.dispatch_id) toStop.push(run.id)
      result.cancelled += 1
    }
  })
  for (const id of toStop) await bot.stop(id).catch(() => null)
  return result
}

/** Allocates the next poll generation for a feed (before fetching). */
export async function beginPoll(q: Queryable, feedId: string): Promise<number> {
  return (await q.query<{ g: number }>(`UPDATE calendar_feeds SET poll_generation = poll_generation + 1 WHERE id = $1 RETURNING poll_generation AS g`, [feedId])).rows[0].g
}

export async function pollFeed(deps: RunDeps, bot: BotClient, feed: FeedRow, policy: FetchPolicy, now = new Date()): Promise<SyncResult | null> {
  try {
    const generation = await beginPoll(deps.q, feed.id)
    const ics = await fetchIcs(openSecret(feed.url_secret), policy)
    const expansion = await expandOccurrencesBounded(ics, { now, timezone: feed.timezone })
    const result = await syncFeedOccurrences(deps, bot, feed, expansion, now, generation)
    const warning = expansion.incompleteUids.length
      ? `${expansion.incompleteUids.length} recurring event(s) are too long to expand; their next meetings may be missed. Recreate the series with a recent start date.`
      : null
    await deps.q.query(`UPDATE calendar_feeds SET last_polled_at = now(), last_error = $2, updated_at = now() WHERE id = $1`, [feed.id, warning])
    return result
  } catch (e: any) {
    const msg = e instanceof FeedFetchError ? e.message : `Could not read the calendar: ${String(e?.message || e).slice(0, 200)}`
    await deps.q.query(`UPDATE calendar_feeds SET last_polled_at = now(), last_error = $2, updated_at = now() WHERE id = $1`, [feed.id, msg])
    return null
  }
}

export async function pollAllFeeds(deps: RunDeps, bot: BotClient, policy: FetchPolicy) {
  const feeds = (await deps.q.query<FeedRow>(`SELECT * FROM calendar_feeds WHERE enabled = true ORDER BY last_polled_at NULLS FIRST LIMIT 500`)).rows
  let ok = 0, failed = 0
  for (const f of feeds) (await pollFeed(deps, bot, f, policy)) ? ok += 1 : failed += 1
  return { feeds: feeds.length, ok, failed }
}

export function feedPublic(row: FeedRow & Record<string, any>, upcoming = 0) {
  return {
    id: row.id, label: row.label, host: row.url_host, enabled: row.enabled, bot_name: row.bot_name, timezone: row.timezone,
    last_polled_at: row.last_polled_at ?? null, last_error: row.last_error ?? null, upcoming_count: upcoming, created_at: row.created_at,
  }
}

export { TERMINAL }
