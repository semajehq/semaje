// ═══════════════════════════════════════════════════════════════
// services/pipeline — pure, deterministic routing between the two
// engines. Whisper does STT; the LLM does language tasks over the
// Whisper transcript. No I/O here so it's unit-testable for free.
// (Lifted from server/pipeline.js — same logic, now typed.)
// ═══════════════════════════════════════════════════════════════
import type { SttResult } from '@semaje/schemas'

// Tasks where the LLM needs accurate timing → feed it the Whisper
// segment timestamps. Everything else gets plain text.
export const TIMING_TASKS = new Set([
  'subtitles', 'captions', 'chapters', 'diarization',
  'interview', 'legal', 'lyrics',
])

export interface TaskOptions {
  speakerLabels?: boolean
  polish?: boolean
  timestamps?: boolean
  [key: string]: unknown
}

// The base "transcription" task never needs the LLM unless the user asked to polish it.
// Speaker labels come from the speech service, which hears the voices; an LLM reading the
// text could only guess who spoke. Every other task is language work → LLM.
export function needsLlm(task: string, options: TaskOptions = {}): boolean {
  if (task === 'transcription') {
    return !!options.polish
  }
  return true
}

// HH:MM:SS.mmm — precise enough for the LLM to build SRT/VTT.
export function formatTimestamp(seconds: number): string {
  const s = Math.max(0, Number(seconds) || 0)
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = Math.floor(s % 60)
  const ms = Math.round((s - Math.floor(s)) * 1000)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${p(hh)}:${p(mm)}:${p(ss)}.${p(ms, 3)}`
}

// [mm:ss] for human-readable inline timestamps in the plain transcript.
function shortTs(seconds: number): string {
  const s = Math.max(0, Number(seconds) || 0)
  const mm = Math.floor(s / 60)
  const ss = Math.floor(s % 60)
  return `[${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}]`
}

const hasSpeakers = (segs: SttResult['segments']) => segs.some(s => s.speaker)

/** How many people speak, when the user said so (1-20); undefined lets the speech service work it out. */
export function speakerCount(options: TaskOptions = {}): number | undefined {
  const n = Number(options.speakerCount)
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : undefined
}

/** Whether to ask the speech service who speaks. */
export const wantsSpeakers = (task: string, options: TaskOptions = {}): boolean =>
  task === 'diarization' || options.speakerLabels === true

// Transcription output without the LLM. Honors the timestamps and speakerLabels options.
export function renderPlainTranscript(
  stt: Pick<SttResult, 'text' | 'segments'>,
  options: TaskOptions = {},
): string {
  const segs = stt?.segments || []
  if (!stt?.text) return '[No speech detected]'
  if (options.speakerLabels && hasSpeakers(segs)) {
    // One paragraph per turn: consecutive segments of the same person belong together.
    const turns: { speaker?: string | null; start: number; text: string[] }[] = []
    for (const s of segs) {
      const last = turns[turns.length - 1]
      if (last && last.speaker === s.speaker) last.text.push(s.text)
      else turns.push({ speaker: s.speaker, start: s.start, text: [s.text] })
    }
    return turns.map(t =>
      `${options.timestamps ? `${shortTs(t.start)} ` : ''}${t.speaker ? `${t.speaker}: ` : ''}${t.text.join(' ')}`).join('\n')
  }
  if (!options.timestamps || segs.length === 0) return stt.text
  return segs.map(s => `${shortTs(s.start)} ${s.text}`).join('\n')
}

// Build the transcript block appended to the LLM task prompt.
export function buildTranscriptContext(
  task: string,
  stt: Pick<SttResult, 'text' | 'segments' | 'language'>,
): string {
  const lang = stt?.language || 'unknown'
  const segs = stt?.segments || []
  const speakers = hasSpeakers(segs)
  const header =
    `SOURCE: The text below is a verbatim speech-to-text transcript produced ` +
    `by Whisper (detected language: ${lang}). Perform the requested TASK on ` +
    `THIS transcript only. Do not invent content that is not present. ` +
    (TIMING_TASKS.has(task)
      ? `Segment timestamps are provided as [start --> end]; use them for any timing. `
      : ``) +
    (speakers
      ? `Speaker labels were detected from the voices; keep them as they are unless the text names the person.`
      : ``)

  let body: string
  if (TIMING_TASKS.has(task) && segs.length > 0) {
    body = segs
      .map(s => `[${formatTimestamp(s.start)} --> ${formatTimestamp(s.end)}] ${s.speaker ? `${s.speaker}: ` : ''}${s.text}`)
      .join('\n')
  } else if (speakers) {
    body = renderPlainTranscript(stt, { speakerLabels: true })
  } else {
    body = stt?.text || '[No speech detected]'
  }

  return `${header}\n\nTRANSCRIPT:\n${body}`
}
