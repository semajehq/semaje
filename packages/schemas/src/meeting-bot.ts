// Meeting bot contract v1 (services/meeting-bot/contract.md).
// The bot repo (semajehq/semaje-meeting-bot) vendors a copy of this file as
// src/contract.ts; both sides test against services/meeting-bot/contract-fixtures.
// Any change here bumps MEETING_BOT_CONTRACT_VERSION and updates both repos together.
import { z } from 'zod'

export const MEETING_BOT_CONTRACT_VERSION = 1 as const

export const BotProvider = z.enum(['zoom', 'meet', 'teams'])
export type BotProvider = z.infer<typeof BotProvider>

/**
 * The only meeting URLs semaje will send a bot to. Both repos use this function:
 * the platform to validate input, the bot to refuse anything else. Pure, no I/O.
 */
export function parseMeetingUrl(raw: string): { provider: BotProvider, url: string } | null {
  let u: URL
  try { u = new URL(raw.trim()) } catch { return null }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null
  const host = u.hostname.toLowerCase()
  const path = u.pathname
  if (host === 'meet.google.com' && /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(path)) return { provider: 'meet', url: u.toString() }
  if (TEAMS_HOSTS.includes(host) && (/^\/l\/meetup-join\/[^/]+\/[^/]+\/?$/.test(path) || /^\/meet\/\d{6,20}\/?$/.test(path))) {
    return { provider: 'teams', url: u.toString() }
  }
  const zoomHost = host === 'zoom.us' || /^[a-z0-9-]+\.zoom\.us$/.test(host) || host === 'zoomgov.com' || /^[a-z0-9-]+\.zoomgov\.com$/.test(host)
  if (zoomHost && (/^\/(j|w|s|wc\/join)\/\d{9,12}\/?$/.test(path) || /^\/my\/[A-Za-z0-9._-]{1,64}\/?$/.test(path))) {
    return { provider: 'zoom', url: u.toString() }
  }
  return null
}

const TEAMS_HOSTS = ['teams.microsoft.com', 'teams.live.com', 'teams.microsoft.us', 'gov.teams.microsoft.us', 'dod.teams.microsoft.us']

/**
 * Top-level documents the bot may load per provider: exact hosts, or "*.domain" for one-or-more
 * subdomain labels. Every other main-frame navigation is aborted (step "nav.blocked").
 * The only non-https document allowed is about:blank.
 */
export const PROVIDER_NAVIGATION_HOSTS: Record<BotProvider, readonly string[]> = {
  meet: ['meet.google.com', 'accounts.google.com'],
  teams: [...TEAMS_HOSTS, 'teams.cloud.microsoft', 'login.microsoftonline.com', 'login.live.com', 'login.microsoftonline.us'],
  zoom: ['zoom.us', '*.zoom.us', 'zoomgov.com', '*.zoomgov.com'],
}

export function isAllowedNavigation(provider: BotProvider, rawUrl: string): boolean {
  if (rawUrl === 'about:blank') return true
  let u: URL
  try { u = new URL(rawUrl) } catch { return false }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  const host = u.hostname.toLowerCase()
  return PROVIDER_NAVIGATION_HOSTS[provider].some(h =>
    h.startsWith('*.') ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h)
}

/** Every state a run can be in. Terminal: complete, failed, cancelled. */
export const BotRunState = z.enum([
  'invited', 'joining', 'lobby', 'joined', 'recording', 'processing', 'complete', 'failed', 'cancelled',
])
export type BotRunState = z.infer<typeof BotRunState>

/** States the bot itself may report. The platform owns invited/processing/complete/cancelled. */
export const BotReportedState = z.enum(['joining', 'lobby', 'joined', 'recording', 'failed'])
export type BotReportedState = z.infer<typeof BotReportedState>

/** Fixed failure codes. UI copy and docs key off these; never invent free-form codes. */
export const BotFailureReason = z.enum([
  'invalid_url',           // URL did not resolve to a joinable meeting page
  'requires_sign_in',      // provider demands a signed-in account the bot does not have
  'denied_entry',          // host or provider explicitly refused admission
  'lobby_timeout',         // nobody admitted the bot within lobbyTimeoutSec
  'meeting_ended',         // meeting was over (or ended before the bot got in)
  'provider_blocked',      // bot detection, CAPTCHA, or policy block; never circumvented
  'no_audio',              // recording finished but contained only silence
  'bot_unavailable',       // no bot container accepted the dispatch in time
  'bot_crashed',           // bot process failed unexpectedly
  'upload_failed',         // audio could not be delivered to the API
  'transcription_failed',  // local transcription job failed
  'owner_unavailable',     // the run's creator is gone and the org has no active admin to run the job as
])
export type BotFailureReason = z.infer<typeof BotFailureReason>

/** API/worker -> bot: POST {SEMAJE_MEETING_BOT_URL}/v1/runs, Authorization: Bearer <SEMAJE_MEETING_BOT_SECRET> */
export const BotDispatchRequest = z.object({
  contractVersion: z.literal(MEETING_BOT_CONTRACT_VERSION),
  runId: z.string().uuid(),
  /** Unique per claimed dispatch. Retries of the same dispatch reuse it; POST /v1/runs is idempotent on it. */
  dispatchId: z.string().uuid(),
  provider: BotProvider,
  joinUrl: z.string().max(4096),
  botName: z.string().min(1).max(64),
  /** Base URL the bot calls back on, e.g. http://api:3001. http(s) only, no credentials. */
  callbackBaseUrl: z.string().url().refine(v => {
    let u: URL
    try { u = new URL(v) } catch { return false } // zod runs refinements even after .url() fails
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password
  }, 'callbackBaseUrl must be http(s) without credentials'),
  /** Bearer token for the callbacks: HMAC(secret, runId|dispatchId). Same value on every retry. */
  runToken: z.string().min(32).max(256),
  lobbyTimeoutSec: z.number().int().min(30).max(3600).default(600),
  maxDurationSec: z.number().int().min(60).max(6 * 3600).default(4 * 3600),
  aloneTimeoutSec: z.number().int().min(10).max(3600).default(120),
}).superRefine((d, ctx) => {
  const parsed = parseMeetingUrl(d.joinUrl)
  if (!parsed) ctx.addIssue({ code: 'custom', path: ['joinUrl'], message: 'not a supported meeting URL' })
  else if (parsed.provider !== d.provider) ctx.addIssue({ code: 'custom', path: ['provider'], message: `URL is ${parsed.provider}, not ${d.provider}` })
})
export type BotDispatchRequest = z.infer<typeof BotDispatchRequest>

/**
 * Bot -> API: POST /api/meeting-bot/runs/:id/events, Authorization: Bearer <runToken>
 * - seq: strictly increasing per dispatch, starting at 1. seq <= last accepted seq -> 204 no-op (replay).
 * - Same state as the current one = heartbeat (no transition). The bot sends one at least every 60 s
 *   while joining/lobby/joined/recording; the platform watchdog fails runs silent for 180 s (bot_crashed).
 * - Ownership is checked first: the first botInstanceId to report owns the run; any other instance
 *   gets 409 {error:'superseded'} (even for a low seq).
 * - The bot must get 204 for its first `joining` event before it opens the meeting page.
 * - 409 {error:'run_terminal'} or 'superseded' means: stop, leave the meeting, upload nothing.
 */
export const BotRunEvent = z.object({
  contractVersion: z.literal(MEETING_BOT_CONTRACT_VERSION),
  dispatchId: z.string().uuid(),
  botInstanceId: z.string().min(1).max(100),
  seq: z.number().int().min(1),
  state: BotReportedState,
  reason: BotFailureReason.optional(),
  /** Short human-readable diagnostic. No secrets, no full URLs with query strings. */
  detail: z.string().max(2000).optional(),
  /** Bot-side step name for diagnosis, e.g. "meet.prejoin.ask_to_join". */
  step: z.string().max(120).optional(),
  at: z.string().datetime(),
}).superRefine((e, ctx) => {
  if (e.state === 'failed' && !e.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'failed events need a reason' })
  if (e.state !== 'failed' && e.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'reason is only allowed on failed events' })
})
export type BotRunEvent = z.infer<typeof BotRunEvent>

/**
 * Bot -> API: PUT /api/meeting-bot/runs/:id/audio, Authorization: Bearer <runToken>,
 * Content-Type: audio/ogg (Opus, mono, 16 kHz). Body is the raw file.
 * Headers: X-Semaje-Bot-Instance (must be the run's owner), X-Semaje-Audio-Duration-Sec (number).
 * Response 202 BotAudioAccepted.
 */
/** Idempotent: a repeat PUT for a run already in processing/complete returns the original jobId. */
export const BotAudioAccepted = z.object({
  runId: z.string().uuid(),
  state: z.enum(['processing', 'complete']),
  jobId: z.string().uuid(),
})
export type BotAudioAccepted = z.infer<typeof BotAudioAccepted>

export const BotDispatchAccepted = z.object({ runId: z.string().uuid(), accepted: z.literal(true) })
export const BotBusy = z.object({ error: z.literal('busy'), activeRunId: z.string().uuid().optional() })
/** 409 bodies the API returns to the bot. Both mean: leave now, upload nothing. */
export const BotRejected = z.object({ error: z.enum(['run_terminal', 'superseded']) })
/** API/worker -> bot: POST /v1/runs/:runId/stop (Bearer SEMAJE_MEETING_BOT_SECRET). Bot leaves, uploads what it recorded. 204 / 404. */

export const BotStatus = z.object({
  contractVersion: z.literal(MEETING_BOT_CONTRACT_VERSION),
  busy: z.boolean(),
  activeRunId: z.string().uuid().nullable(),
  googleSignedIn: z.boolean(),
  version: z.string(),
})
export type BotStatus = z.infer<typeof BotStatus>

/**
 * Allowed transitions. Bot events may only move a run between joining/lobby/joined/recording
 * or to failed from those; processing/complete are platform-only. A run in processing can only
 * be failed by the platform (transcription_failed).
 */
export const BOT_RUN_TRANSITIONS: Record<BotRunState, readonly BotRunState[]> = {
  invited: ['joining', 'failed', 'cancelled'],
  // cancelled from joining/lobby is platform-only: the user stopped the bot before it got in.
  joining: ['lobby', 'joined', 'failed', 'cancelled'],
  lobby: ['joined', 'failed', 'cancelled'],
  joined: ['recording', 'processing', 'failed'],
  recording: ['processing', 'failed'],
  processing: ['complete', 'failed'],
  complete: [],
  failed: [],
  cancelled: [],
}

/** States a bot event may move a run out of. Bots never report `cancelled` (not in BotReportedState). */
export const BOT_OWNED_STATES: readonly BotRunState[] = ['invited', 'joining', 'lobby', 'joined', 'recording']

/**
 * Platform-only exits from a terminal state, with their precondition. The only one: a failed
 * transcription whose retried job starts again goes failed -> processing (then -> complete).
 */
export const RECOVERY_TRANSITIONS: readonly { from: BotRunState, to: BotRunState, reason: BotFailureReason }[] = [
  { from: 'failed', to: 'processing', reason: 'transcription_failed' },
]

export function canTransition(from: BotRunState, to: BotRunState, failureReason?: BotFailureReason | null): boolean {
  if (BOT_RUN_TRANSITIONS[from].includes(to)) return true
  return RECOVERY_TRANSITIONS.some(r => r.from === from && r.to === to && r.reason === failureReason)
}

export function isValidTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
}

// ── Public API request shapes ───────────────────────────────
export const CreateBotRunRequest = z.object({
  joinUrl: z.string().max(4096),
  title: z.string().min(1).max(300).optional(),
  startsAt: z.string().datetime().optional(),
  provider: BotProvider.optional(),
  botName: z.string().min(1).max(64).optional(),
}).superRefine((r, ctx) => {
  const parsed = parseMeetingUrl(r.joinUrl)
  if (!parsed) ctx.addIssue({ code: 'custom', path: ['joinUrl'], message: 'Use a Google Meet, Microsoft Teams, or Zoom meeting link (https).' })
  else if (r.provider && r.provider !== parsed.provider) ctx.addIssue({ code: 'custom', path: ['provider'], message: `This link is ${parsed.provider}, not ${r.provider}.` })
})
export type CreateBotRunRequest = z.infer<typeof CreateBotRunRequest>

export const CreateCalendarFeedRequest = z.object({
  label: z.string().min(1).max(120),
  url: z.string().url().max(4096),
  botName: z.string().min(1).max(64).optional(),
  enabled: z.boolean().default(true),
  /** IANA zone for floating (zone-less) event times. */
  timezone: z.string().min(1).max(64).default('UTC').refine(isValidTimeZone, 'Unknown IANA time zone'),
})
export type CreateCalendarFeedRequest = z.infer<typeof CreateCalendarFeedRequest>

export const UpdateCalendarFeedRequest = z.object({
  label: z.string().min(1).max(120).optional(),
  botName: z.string().min(1).max(64).optional(),
  enabled: z.boolean().optional(),
  timezone: z.string().min(1).max(64).refine(isValidTimeZone, 'Unknown IANA time zone').optional(),
})
export type UpdateCalendarFeedRequest = z.infer<typeof UpdateCalendarFeedRequest>
