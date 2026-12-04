// Periodic eval (paid/manual lane): a real meeting link -> transcript, through a running semaje stack
// with the meeting-bot profile. Measures the outcome #5 exists for.
//
//   SEMAJE_API_URL=http://localhost:3001 SEMAJE_TOKEN=<api key with transcribe+read> \
//   MEETING_URL=https://meet.google.com/abc-defg-hij REFERENCE_FILE=./reference.txt \
//   npm run eval:meeting-bot
//
// Operator: start the meeting, admit the bot when it knocks, read REFERENCE_FILE aloud (or play a
// recording of it), then leave so the bot is alone and exits. Pass thresholds below.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { wordErrorRate } from '../../evals/src/scoring.ts'

const THRESHOLDS = { maxWer: Number(process.env.MAX_WER || 0.35), maxJoinSec: Number(process.env.MAX_JOIN_SEC || 180) }
const TERMINAL = new Set(['complete', 'failed', 'cancelled'])

async function main() {
  const base = (process.env.SEMAJE_API_URL || 'http://localhost:3001').replace(/\/+$/, '')
  const token = process.env.SEMAJE_TOKEN || ''
  const meetingUrl = process.env.MEETING_URL
  if (!meetingUrl) throw new Error('Set MEETING_URL (and REFERENCE_FILE for WER).')
  const reference = process.env.REFERENCE_FILE ? readFileSync(process.env.REFERENCE_FILE, 'utf8') : null
  const timeoutMin = Number(process.env.EVAL_TIMEOUT_MIN || 45)
  const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`)
    return json as any
  }

  const status = await api('GET', '/api/meeting-bot/status')
  if (!status.configured || !status.reachable) throw new Error(`Meeting bot not ready: ${JSON.stringify(status)}`)
  const t0 = Date.now()
  const { run } = await api('POST', '/api/meeting-bot/runs', { joinUrl: meetingUrl, title: `eval ${new Date().toISOString()}` })
  console.log(`run ${run.id} (${run.provider}) created; admit "${run.bot_name}" in the meeting`)
  const firstSeen: Record<string, number> = {}
  let detail: any
  for (;;) {
    detail = await api('GET', `/api/meeting-bot/runs/${run.id}`)
    for (const e of detail.events) firstSeen[e.state] ??= new Date(e.at).getTime()
    process.stdout.write(`\r${detail.run.state.padEnd(12)} ${Math.round((Date.now() - t0) / 1000)}s `)
    if (TERMINAL.has(detail.run.state)) break
    if (Date.now() - t0 > timeoutMin * 60_000) throw new Error(`timed out in state ${detail.run.state}`)
    await new Promise(r => setTimeout(r, 3000))
  }
  console.log()
  const sec = (s: string) => firstSeen[s] ? Math.round((firstSeen[s] - t0) / 100) / 10 : null
  let wer: number | null = null
  let transcriptOk = false
  if (detail.run.state === 'complete' && detail.run.transcript_id) {
    const t = await api('GET', `/api/transcripts/${detail.run.transcript_id}`)
    const text = String(t.transcript?.text ?? '')
    transcriptOk = text.trim().length > 0
    if (reference) wer = wordErrorRate(reference, text)
  }
  const result = {
    at: new Date().toISOString(), provider: run.provider, runId: run.id, state: detail.run.state, failureReason: detail.run.failure_reason,
    secondsToJoined: sec('joined'), secondsToRecording: sec('recording'), secondsToComplete: sec('complete'), wer,
    thresholds: THRESHOLDS, events: detail.events,
  }
  const pass = result.state === 'complete' && transcriptOk
    && (result.secondsToJoined ?? Infinity) <= THRESHOLDS.maxJoinSec
    && (reference ? wer !== null && wer <= THRESHOLDS.maxWer : true)
  mkdirSync('.eval-results', { recursive: true })
  writeFileSync(`.eval-results/meeting-bot-${run.provider}.json`, JSON.stringify({ ...result, pass }, null, 2))
  console.log(JSON.stringify({ provider: result.provider, state: result.state, failureReason: result.failureReason, secondsToJoined: result.secondsToJoined, secondsToComplete: result.secondsToComplete, wer, pass }, null, 2))
  process.exit(pass ? 0 : 1)
}

main().catch(e => { console.error(e.message); process.exit(1) })
