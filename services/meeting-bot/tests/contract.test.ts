// Golden-fixture contract test. The bot repo runs the same fixtures against its vendored copy.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BOT_RUN_TRANSITIONS, BotDispatchRequest, BotRunEvent, BotRunState, BotStatus, MEETING_BOT_CONTRACT_VERSION,
} from '../../../packages/schemas/src/meeting-bot.ts'

const dir = join(import.meta.dirname, '..', 'contract-fixtures')
const schemaFor = (name: string) =>
  name.startsWith('dispatch.') ? BotDispatchRequest : name.startsWith('event.') ? BotRunEvent : BotStatus

for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
  test(`fixture ${file} ${file.includes('.invalid') ? 'is rejected' : 'parses'}`, () => {
    const parsed = schemaFor(file).safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')))
    assert.equal(parsed.success, !file.includes('.invalid'), parsed.success ? '' : JSON.stringify(parsed.error.issues))
  })
}

test('dispatch defaults fill lifecycle timers', () => {
  const d = BotDispatchRequest.parse(JSON.parse(readFileSync(join(dir, 'dispatch.defaults.json'), 'utf8')))
  assert.deepEqual([d.lobbyTimeoutSec, d.maxDurationSec, d.aloneTimeoutSec], [600, 14400, 120])
})

test('transition table covers every state and terminal states are final', () => {
  assert.deepEqual(Object.keys(BOT_RUN_TRANSITIONS).sort(), [...BotRunState.options].sort())
  for (const s of ['complete', 'failed', 'cancelled'] as const) assert.deepEqual(BOT_RUN_TRANSITIONS[s], [])
  for (const [from, tos] of Object.entries(BOT_RUN_TRANSITIONS)) {
    for (const to of tos) assert.ok(BotRunState.options.includes(to), `${from} -> ${to}`)
  }
})

test('contract version is 1', () => assert.equal(MEETING_BOT_CONTRACT_VERSION, 1))

import { canTransition, CreateCalendarFeedRequest, isAllowedNavigation, parseMeetingUrl } from '../../../packages/schemas/src/meeting-bot.ts'

test('parseMeetingUrl accepts real provider links', () => {
  const cases: [string, string][] = [
    ['https://meet.google.com/abc-defg-hij', 'meet'],
    ['https://meet.google.com/abc-defg-hij?authuser=1', 'meet'],
    ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_YmFk%40thread.v2/0?context=%7b%7d', 'teams'],
    ['https://teams.microsoft.com/meet/2345678901?p=abcDEF', 'teams'],
    ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0', 'teams'],
    ['https://teams.live.com/meet/9876543210?p=xyz', 'teams'],
    ['https://us02web.zoom.us/j/81234567890?pwd=abc', 'zoom'],
    ['https://acme.zoom.us/my/standup', 'zoom'],
    ['https://zoom.us/j/123456789', 'zoom'],
    ['https://agency.zoomgov.com/j/1601234567', 'zoom'],
  ]
  for (const [url, provider] of cases) assert.equal(parseMeetingUrl(url)?.provider, provider, url)
})

test('parseMeetingUrl rejects lookalikes, http, credentials, odd ports, and non-meeting paths', () => {
  for (const url of [
    'http://meet.google.com/abc-defg-hij',
    'https://meet.google.com.evil.com/abc-defg-hij',
    'https://evilzoom.us/j/123',
    'https://zoom.us.evil.com/j/123',
    'https://user:pw@meet.google.com/abc-defg-hij',
    'https://meet.google.com:8443/abc-defg-hij',
    'https://meet.google.com/',
    'https://teams.microsoft.com/_#/calendarv2',
    'https://zoom.us/pricing',
    'https://zoom.us/j/123456789/../../signin',
    'https://zoom.us/j/123456789extra',
    'https://a.b.zoom.us/j/123456789',
    'https://teams.microsoft.com/v2/',
    'https://teams.microsoft.com/l/meetup-join/',
    'https://meet.google.com/ABC-DEFG-HIJ',
    'javascript:alert(1)',
    'not a url',
  ]) assert.equal(parseMeetingUrl(url), null, url)
})

test('bot navigation is confined to the provider hosts', () => {
  assert.equal(isAllowedNavigation('meet', 'https://accounts.google.com/signin'), true)
  assert.equal(isAllowedNavigation('meet', 'https://teams.microsoft.com/'), false)
  assert.equal(isAllowedNavigation('zoom', 'https://app.zoom.us/wc/join/123'), true)
  assert.equal(isAllowedNavigation('zoom', 'https://zoom.us.attacker.net/'), false)
  assert.equal(isAllowedNavigation('teams', 'https://login.microsoftonline.com/common/oauth2'), true)
  assert.equal(isAllowedNavigation('teams', 'http://teams.microsoft.com/'), false)
  assert.equal(isAllowedNavigation('meet', 'about:blank'), true)
  for (const bad of ['data:text/html,<script>1</script>', 'blob:https://meet.google.com/x', 'about:srcdoc',
    'https://u:p@meet.google.com/', 'https://meet.google.com:8443/', 'https://evil.microsoft.com/', 'https://www.google.com/']) {
    assert.equal(isAllowedNavigation(bad.includes('microsoft') ? 'teams' : 'meet', bad), false, bad)
  }
})

test('recovery is the only exit from a terminal state and needs transcription_failed', () => {
  assert.equal(canTransition('failed', 'processing', 'transcription_failed'), true)
  assert.equal(canTransition('failed', 'processing', 'bot_crashed'), false)
  assert.equal(canTransition('failed', 'complete', 'transcription_failed'), false)
  assert.equal(canTransition('cancelled', 'processing', 'transcription_failed'), false)
  assert.equal(canTransition('joined', 'processing'), true)
})

test('calendar feeds validate IANA time zones', () => {
  const base = { label: 'Work', url: 'https://calendar.google.com/calendar/ical/x/private-y/basic.ics' }
  assert.equal(CreateCalendarFeedRequest.safeParse({ ...base, timezone: 'Africa/Nairobi' }).success, true)
  assert.equal(CreateCalendarFeedRequest.safeParse({ ...base, timezone: 'Mars/Olympus' }).success, false)
  assert.equal(CreateCalendarFeedRequest.parse(base).timezone, 'UTC')
})

test('callbackBaseUrl must be http(s) without credentials; default port is normalized away', async () => {
  const { BotDispatchRequest: D } = await import('../../../packages/schemas/src/meeting-bot.ts')
  const base = JSON.parse(readFileSync(join(dir, 'dispatch.valid.json'), 'utf8'))
  for (const bad of ['ftp://api:3001', 'http://u:p@api:3001', 'file:///etc/passwd', 'javascript:alert(1)']) {
    assert.equal(D.safeParse({ ...base, callbackBaseUrl: bad }).success, false, bad)
  }
  assert.equal(parseMeetingUrl('https://meet.google.com:443/abc-defg-hij')?.url, 'https://meet.google.com/abc-defg-hij')
})
