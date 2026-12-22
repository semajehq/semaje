// Bounded load test of the platform path (API → Postgres/pg-boss → worker → STT → storage) on a throwaway
// Postgres cluster and blob directory. Speech is either a stub that answers serially with a fixed service
// time (default; measures platform overhead and queueing) or a real STT server via --stt-url (measures
// speech throughput; send only synthetic or licensed audio).
//
//   npx tsx scripts/drills/load-test.ts [--out report.json] [--stt-url http://127.0.0.1:PORT --stt-token-file F]
//     [--stt-ms 300] [--levels 1,5,10,25,50] [--requests 200] [--jobs 40] [--workers 1,2] [--wav FILE]
//     [--language sw] [--expect-text FILE]
// With --expect-text, every succeeded job's transcript is read back through the API (GET /api/jobs/:id, then
// GET /api/transcripts/:id) and scored against the reference (CER after lowercasing and stripping punctuation).
//
// Bounds: every phase has a fixed request count and a deadline; the run stops at the first phase over budget.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, openSync } from 'node:fs'
import { tmpdir, cpus, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { cer } from './cer.ts'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PG_BIN = process.env.PG_BIN || '/opt/homebrew/opt/postgresql@15/bin'
const arg = (name: string, d = '') => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d }
const OUT = arg('out'), STT_URL = arg('stt-url'), STT_MS = Number(arg('stt-ms', '300'))
const LEVELS = arg('levels', '1,5,10,25,50').split(',').map(Number)
const REQUESTS = Number(arg('requests', '200')), JOBS = Number(arg('jobs', '40'))
const WORKERS = arg('workers', '1,2').split(',').map(Number)
const WAV = arg('wav')
const LANGUAGE = arg('language', 'en')
const EXPECT = arg('expect-text') ? readFileSync(arg('expect-text'), 'utf8').trim() : ''
const T = mkdtempSync(join(tmpdir(), 'semaje-load-'))
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)

const PGDATA = join(T, 'pg'), SOCK = join(T, 'sock'), PGPORT = '55' + String(400 + Math.floor(Math.random() * 90))
mkdirSync(SOCK)
const pg = (bin: string, args: string[]) => execFileSync(join(PG_BIN, bin), args, { stdio: 'pipe' }).toString()
const psql = (sql: string) => pg('psql', ['-h', SOCK, '-p', PGPORT, '-U', 'load', '-d', 'semaje', '-Atc', sql]).trim()

// Stub STT: one request at a time (like a single real STT process), fixed service time.
let stt: Server | null = null, sttBusyUntil = 0, sttCalls = 0
async function startStub() {
  stt = createServer((req, res) => {
    if (req.url?.startsWith('/health')) { res.setHeader('content-type', 'application/json'); return res.end('{"ok":true,"backend":"stub"}') }
    if (req.url === '/transcribe') {
      req.resume(); req.on('end', async () => {
        sttCalls++
        const start = Math.max(Date.now(), sttBusyUntil); sttBusyUntil = start + STT_MS
        await sleep(sttBusyUntil - Date.now())
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ text: 'load test', language: 'en', duration: 1, backend: 'stub', model: 'stub', segments: [{ id: 0, start: 0, end: 1, text: 'load test' }] }))
      }); return
    }
    res.statusCode = 404; res.end('{}')
  })
  await new Promise<void>(r => stt!.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(stt!.address() as AddressInfo).port}`
}

const BLOBS = join(T, 'blobs'), UPTMP = join(T, 'uploads-tmp')
mkdirSync(BLOBS); mkdirSync(UPTMP)
let env: NodeJS.ProcessEnv
const procs: Record<string, ChildProcess> = {}
function launch(name: string, script: string, extra: NodeJS.ProcessEnv = {}) {
  const out = openSync(join(T, `${name}.log`), 'a')
  procs[name] = spawn(join(ROOT, 'node_modules/.bin/tsx'), [script], { cwd: ROOT, env: { ...env, ...extra }, stdio: ['ignore', out, out], detached: true })
}
async function stop(name: string) {
  const c = procs[name]; if (!c || c.exitCode !== null) { delete procs[name]; return }
  const done = new Promise(r => c.once('exit', r))
  try { process.kill(-c.pid!, 'SIGTERM') } catch { c.kill('SIGTERM') }
  await Promise.race([done, sleep(10_000)]); delete procs[name]
}
async function until(what: string, fn: () => Promise<unknown>, ms = 60_000) {
  const end = Date.now() + ms
  while (Date.now() < end) { try { if (await fn()) return } catch { /* not yet */ } await sleep(300) }
  throw new Error(`timed out waiting for ${what}`)
}

// Resource sampling: RSS and CPU of every process in each child's process group.
const samples: Record<string, { rssMb: number[]; cpu: number[] }> = {}
function sample() {
  for (const [name, c] of Object.entries(procs)) {
    if (!c.pid) continue
    let out = ''
    try { out = execFileSync('ps', ['-o', 'rss=,%cpu=', '-g', String(c.pid)]).toString() } catch { continue }
    let rss = 0, cpu = 0
    for (const line of out.trim().split('\n')) { const [r, p] = line.trim().split(/\s+/).map(Number); if (r) { rss += r; cpu += p } }
    const s = samples[name] ||= { rssMb: [], cpu: [] }
    s.rssMb.push(rss / 1024); s.cpu.push(cpu)
  }
  const pgRss = execFileSync('sh', ['-c', `ps -axo rss=,command= | grep "${PGDATA}\\|postgres: load" | grep -v grep | awk '{s+=$1} END {print s+0}'`]).toString()
  ;(samples.postgres ||= { rssMb: [], cpu: [] }).rssMb.push(Number(pgRss) / 1024)
}

const pct = (xs: number[], p: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]) }
const stats = (ms: number[]) => ({ n: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99), max: pct(ms, 100) })

let API = ''
const wavBytes = WAV ? readFileSync(WAV) : (() => {
  const n = 16000, d = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) d.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / 16000) * 8000), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + d.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(d.length, 40)
  return Buffer.concat([h, d])
})()
async function request(method: string, path: string, body?: unknown): Promise<{ status: number; ms: number; json: any }> {
  const t0 = performance.now()
  try {
    const isForm = body instanceof FormData
    const r = await fetch(`${API}${path}`, { method, signal: AbortSignal.timeout(30_000),
      headers: body && !isForm ? { 'content-type': 'application/json' } : {}, body: isForm ? body : body ? JSON.stringify(body) : undefined })
    const text = await r.text(); let json: any = null; try { json = JSON.parse(text) } catch { /* */ }
    return { status: r.status, ms: performance.now() - t0, json }
  } catch (e) { return { status: 0, ms: performance.now() - t0, json: { error: (e as Error).message } } }
}
const uploadForm = () => { const f = new FormData(); f.append('audio', new Blob([new Uint8Array(wavBytes)], { type: 'audio/wav' }), 'load.wav'); return f }

async function closedLoop(concurrency: number, total: number, make: () => Promise<{ status: number; ms: number }>) {
  const ms: number[] = [], codes: Record<string, number> = {}
  let next = 0; const t0 = performance.now()
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < total) { next++; const r = await make(); ms.push(r.ms); codes[r.status] = (codes[r.status] || 0) + 1 }
  }))
  const seconds = (performance.now() - t0) / 1000
  const errors = Object.entries(codes).filter(([c]) => !/^2/.test(c)).reduce((a, [, n]) => a + n, 0)
  return { concurrency, ...stats(ms), throughputRps: Math.round(total / seconds * 10) / 10, errors, codes }
}

const report: Record<string, unknown> = {
  at: new Date().toISOString(), host: { cpus: cpus().length, model: cpus()[0]?.model, memGb: Math.round(totalmem() / 2 ** 30) },
  node: process.version, stt: STT_URL ? { mode: 'real', url: STT_URL } : { mode: 'stub', serviceMs: STT_MS, serial: true },
  audio: { bytes: wavBytes.length, source: WAV ? 'file' : 'synthetic 1 s sine' }, phases: {} as Record<string, unknown>,
}
const phases = report.phases as Record<string, unknown>

async function main() {
  log(`load dir ${T}`)
  pg('initdb', ['-D', PGDATA, '-U', 'load', '--auth=trust', '-E', 'UTF8'])
  pg('pg_ctl', ['-D', PGDATA, '-l', join(T, 'pg.log'), '-o', `-p ${PGPORT} -k ${SOCK} -c listen_addresses=''`, '-w', 'start'])
  pg('createdb', ['-h', SOCK, '-p', PGPORT, '-U', 'load', 'semaje'])
  const sttUrl = STT_URL || await startStub()
  const port = 18000 + Math.floor(Math.random() * 900); API = `http://127.0.0.1:${port}`
  env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', DOTENV_CONFIG_PATH: '/dev/null',
    DATABASE_URL: `postgres://load@localhost:${PGPORT}/semaje?host=${SOCK}`, PORT: String(port), API_LISTEN_HOST: '127.0.0.1',
    SERVE_FRONTEND: 'false', AUTH_ADAPTER: 'single-user', STORAGE_ADAPTER: 'fs', STORAGE_FS_DIR: BLOBS, UPLOAD_TMP_DIR: UPTMP,
    STT_URL: sttUrl, STT_API_TOKEN: arg('stt-token-file') ? readFileSync(arg('stt-token-file')).toString().trim() : '',
    TTS_URL: 'http://127.0.0.1:9', LLM_ADAPTER: 'ollama', OLLAMA_URL: 'http://127.0.0.1:9', LLM_FALLBACKS: 'none',
    STRICT_LOCAL_MODE: 'true', HF_HUB_OFFLINE: '1', TTS_AUTO_DOWNLOAD: 'false', RATE_LIMIT_POINTS: '1000000',
    WORKER_READY_FILE: join(T, 'worker-ready'),
  }
  execFileSync(join(ROOT, 'node_modules/.bin/node-pg-migrate'), ['-m', 'migrations', 'up'], { cwd: ROOT, env, stdio: 'pipe' })
  launch('api', 'services/api/src/main.ts')
  await until('API', async () => (await request('GET', '/api/health')).status === 200)
  const sampler = setInterval(sample, 500)

  // Seed some transcripts so list/search are not trivially empty.
  for (let i = 0; i < 50; i++) await request('POST', '/api/transcripts', { title: `seed ${i}`, text: `seed transcript ${i} lorem ipsum`, source: 'upload' })

  for (const [name, make] of [
    ['health', () => request('GET', '/api/health')],
    ['list_transcripts', () => request('GET', '/api/transcripts')],
    ['upload_1s_wav', () => request('POST', '/api/uploads', uploadForm())],
  ] as const) {
    phases[name] = []
    for (const c of LEVELS) {
      const r = await closedLoop(c, REQUESTS, make as () => Promise<{ status: number; ms: number }>)
      ;(phases[name] as unknown[]).push(r)
      log(`${name} c=${c} p50=${r.p50} p95=${r.p95} p99=${r.p99} max=${r.max} ms  ${r.throughputRps} rps  errors=${r.errors}`)
      if (r.p95! > 10_000) { log(`${name}: p95 over 10 s, stopping this phase`); break }
    }
  }

  // Job burst: enqueue JOBS at once, measure queue wait and end-to-end completion per worker concurrency.
  phases.job_burst = []
  for (const w of WORKERS) {
    rmSync(join(T, 'worker-ready'), { force: true })
    launch('worker', 'services/jobs/src/worker-main.ts', { WORKER_CONCURRENCY: String(w) })
    await until('worker', async () => existsSync(join(T, 'worker-ready')))
    const before = sttCalls, t0 = Date.now()
    const ids: string[] = []
    const enqueueMs: number[] = []
    for (let i = 0; i < JOBS; i++) {
      const up = await request('POST', '/api/uploads', uploadForm())
      const j = await request('POST', '/api/jobs', { audioBlobId: up.json.audioBlob.id, title: `burst w${w} ${i}`, language: LANGUAGE })
      enqueueMs.push(j.ms); if (j.status === 202) ids.push(j.json.job.id)
    }
    const deadline = Date.now() + Math.max(120_000, JOBS * (STT_URL ? 30_000 : STT_MS * 3))
    let rows: string[] = []
    while (Date.now() < deadline) {
      rows = psql(`SELECT status FROM jobs WHERE id IN (${ids.map(i => `'${i}'`).join(',')})`).split('\n')
      if (rows.every(s => s === 'succeeded' || s === 'failed')) break
      await sleep(500)
    }
    const timing = psql(`SELECT round(extract(epoch FROM (started_at - created_at))*1000)||','||round(extract(epoch FROM (finished_at - created_at))*1000)
      FROM jobs WHERE id IN (${ids.map(i => `'${i}'`).join(',')}) AND finished_at IS NOT NULL`).split('\n').filter(Boolean).map(l => l.split(',').map(Number))
    const r = {
      workerConcurrency: w, jobs: JOBS, accepted: ids.length,
      succeeded: rows.filter(s => s === 'succeeded').length, failed: rows.filter(s => s === 'failed').length,
      unfinished: rows.filter(s => s !== 'succeeded' && s !== 'failed').length,
      enqueueMs: stats(enqueueMs), queueWaitMs: stats(timing.map(t => t[0])), endToEndMs: stats(timing.map(t => t[1])),
      wallSeconds: (Date.now() - t0) / 1000, sttCalls: sttCalls - before,
      jobsPerMinute: Math.round(timing.length / ((Date.now() - t0) / 60000) * 10) / 10,
    }
    if (EXPECT) {
      // Read every finished transcript back through the public API: persistence → retrieval, then score it.
      const texts: string[] = [], cers: number[] = []
      for (const id of ids) {
        const job = await request('GET', `/api/jobs/${id}`)
        const tid = job.json?.job?.transcript_id ?? job.json?.transcript_id
        if (!tid) continue
        const t = await request('GET', `/api/transcripts/${tid}`)
        const text = String(t.json?.transcript?.text ?? t.json?.text ?? '')
        texts.push(text); cers.push(cer(EXPECT, text))
      }
      Object.assign(r, { retrieved: texts.length, identicalTexts: new Set(texts).size === 1, cer: stats(cers.map(c => Math.round(c * 1000) / 10)), sampleText: texts[0]?.slice(0, 200) })
      log(`retrieved ${texts.length}/${ids.length} transcripts via API, CER % ${JSON.stringify(stats(cers.map(c => Math.round(c * 1000) / 10)))}`)
    }
    ;(phases.job_burst as unknown[]).push(r)
    log(`job burst w=${w}: ${r.succeeded}/${JOBS} ok, ${r.failed} failed, ${r.unfinished} unfinished, e2e p50=${r.endToEndMs.p50} p95=${r.endToEndMs.p95} ms, ${r.jobsPerMinute} jobs/min`)
    await stop('worker')
  }

  // Admission limit: MAX_QUEUED_JOBS with no worker running.
  await stop('api'); launch('api', 'services/api/src/main.ts', { MAX_QUEUED_JOBS: '10' })
  await until('API (limit)', async () => (await request('GET', '/api/health')).status === 200)
  const codes: Record<string, number> = {}; let firstRejection = ''
  for (let i = 0; i < 15; i++) {
    const up = await request('POST', '/api/uploads', uploadForm())
    const j = await request('POST', '/api/jobs', { audioBlobId: up.json.audioBlob.id, title: `limit ${i}` })
    codes[j.status] = (codes[j.status] || 0) + 1
    if (j.status !== 202 && !firstRejection) firstRejection = `${j.status} ${j.json?.error}`
  }
  phases.queue_limit = { maxQueuedJobs: 10, attempted: 15, codes, firstRejection }
  log(`queue limit: ${JSON.stringify(codes)} ${firstRejection}`)
  clearInterval(sampler)
  report.resources = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, {
    rssMbMax: Math.round(Math.max(...v.rssMb)), rssMbP50: pct(v.rssMb, 50), cpuPctMax: v.cpu.length ? Math.round(Math.max(...v.cpu)) : null,
  }]))
}

main()
  .catch(e => { report.error = (e as Error).stack })
  .finally(async () => {
    for (const n of Object.keys(procs)) await stop(n)
    stt?.close()
    try { pg('pg_ctl', ['-D', PGDATA, '-m', 'fast', '-w', 'stop']) } catch { /* */ }
    rmSync(T, { recursive: true, force: true })
    if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2))
    log(JSON.stringify(report.resources ?? {}), report.error ? `ERROR ${report.error}` : '')
    process.exit(report.error ? 1 : 0)
  })
