// Worker-thread entry for expandOccurrencesBounded (calendar.ts). Terminated on timeout.
import { parentPort, workerData } from 'node:worker_threads'
import { expandOccurrences } from './calendar.ts'

try {
  const { ics, opts } = workerData as { ics: string, opts: any }
  const out = expandOccurrences(ics, { ...opts, now: new Date(opts.now) })
  parentPort!.postMessage({ incompleteUids: out.incompleteUids, occurrences: out.occurrences.map(o => ({ ...o, startsAt: o.startsAt.toISOString() })) })
} catch (e: any) {
  parentPort!.postMessage({ error: String(e?.message || e).slice(0, 300) })
}
