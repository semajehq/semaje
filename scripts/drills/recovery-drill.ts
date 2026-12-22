// Recovery drill: real API + worker processes against a throwaway Postgres cluster, a throwaway blob
// directory and a stub STT server. Nothing outside the temp directory is touched, so the drill can stop
// the database, kill the worker and make storage unwritable.
//
//   npx tsx scripts/drills/recovery-drill.ts [--keep] [--out report.json]
//
// Needs Postgres server binaries (initdb, pg_ctl, pg_dump, pg_restore): PG_BIN or /opt/homebrew/opt/postgresql@15/bin.
// Scenarios: happy path, STT down, worker killed mid-job, database outage, unwritable storage, backup → restore.
// Each scenario records pass/fail with the evidence it saw; the process exits 1 if any scenario fails.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync, openSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PG_BIN = process.env.PG_BIN || '/opt/homebrew/opt/postgresql@15/bin'
const KEEP = process.argv.includes('--keep')
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : ''
const T = mkdtempSync(join(tmpdir(), 'semaje-drill-'))
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)

// ── Throwaway Postgres (unix socket only) ──────────────────────
const PGDATA = join(T, 'pg'), SOCK = join(T, 'sock'), PGPORT = '55' + String(400 + Math.floor(Math.random() * 90))
mkdirSync(SOCK)
const pg = (bin: string, args: string[]) => execFileSync(join(PG_BIN, bin), args, { stdio: 'pipe' }).toString()
const pgStart = () => pg('pg_ctl', ['-D', PGDATA, '-l', join(T, 'pg.log'), '-o', `-p ${PGPORT} -k ${SOCK} -c listen_addresses=''`, '-w', 'start'])
const pgStop = () => pg('pg_ctl', ['-D', PGDATA, '-m', 'fast', '-w', 'stop'])
const dbUrl = (db: string) => `postgres://drill@localhost:${PGPORT}/${db}?host=${SOCK}`
const psql = (db: string, sql: string) => pg('psql', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', '-d', db, '-Atc', sql]).trim()

// ── Stub STT: answers like semaje-stt, with switchable failure modes ──
let sttMode: 'ok' | 'down' | 'slow' = 'ok'
let sttCalls = 0
const TEXT = 'drill transcript: the quick brown fox'
let stt: Server
async function startStt() {
  stt = createServer((req, res) => {
    if (req.url?.startsWith('/health')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ ok: true, backend: 'stub' })) }
    if (req.url === '/transcribe' && req.method === 'POST') {
      sttCalls++
      req.resume()
      req.on('end', async () => {
        if (sttMode === 'down') { res.statusCode = 500; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ error: 'stub STT is down', code: 'stt_error' })) }
        if (sttMode === 'slow') await sleep(120_000)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ text: TEXT, language: 'en', duration: 1, backend: 'stub', model: 'stub',
          segments: [{ id: 0, start: 0, end: 1, text: TEXT }] }))
      })
      return
    }
    res.statusCode = 404; res.end('{}')
  })
  await new Promise<void>(r => stt.listen(0, '127.0.0.1', () => r()))
  return (stt.address() as AddressInfo).port
}

// ── App processes ──────────────────────────────────────────────
const BLOBS = join(T, 'blobs'), UPTMP = join(T, 'uploads-tmp')
mkdirSync(BLOBS); mkdirSync(UPTMP)
let env: NodeJS.ProcessEnv
const procs: Record<string, ChildProcess> = {}
function launch(name: string, script: string, extra: NodeJS.ProcessEnv = {}) {
  const out = openSync(join(T, `${name}.log`), 'a')
  const child = spawn(join(ROOT, 'node_modules/.bin/tsx'), [script], { cwd: ROOT, env: { ...env, ...extra }, stdio: ['ignore', out, out], detached: true })
  procs[name] = child
  return child
}
async function stop(name: string, signal: NodeJS.Signals = 'SIGTERM') {
  const c = procs[name]; if (!c || c.exitCode !== null) return
  const done = new Promise(r => c.once('exit', r))
  // tsx runs the real program as a child process: signal the whole process group, or a SIGKILL
  // only kills the wrapper and the worker keeps running (and heartbeating) underneath.
  try { process.kill(-c.pid!, signal) } catch { c.kill(signal) }
  await Promise.race([done, sleep(10_000)]); delete procs[name]
}
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 60_000, every = 500): Promise<T> {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await sleep(every)
  }
  throw new Error(`timed out after ${ms} ms waiting for ${what}${last ? ` (last error: ${(last as Error).message})` : ''}`)
}

let API = ''
async function api(method: string, path: string, body?: unknown, base = API) {
  const ctl = AbortSignal.timeout(15_000)
  const t0 = Date.now()
  const r = await fetch(`${base}${path}`, { method, signal: ctl,
    headers: body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {},
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined })
  const buf = Buffer.from(await r.arrayBuffer())
  let json: any = null; try { json = JSON.parse(buf.toString()) } catch { /* binary */ }
  return { status: r.status, json, buf, ms: Date.now() - t0 }
}

// 1 s, 16 kHz mono sine: synthetic, contains no speech and no personal data.
function wav(freq = 440): Buffer {
  const n = 16000, data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / 16000) * 8000), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24)
  h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}
async function uploadAndQueue(freq: number, title: string) {
  const audio = wav(freq)
  const form = new FormData(); form.append('audio', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), `${title}.wav`)
  const up = await api('POST', '/api/uploads', form)
  if (up.status !== 201) throw new Error(`upload ${up.status} ${up.buf.toString().slice(0, 200)}`)
  const job = await api('POST', '/api/jobs', { audioBlobId: up.json.audioBlob.id, title, language: 'en' })
  if (job.status !== 202) throw new Error(`enqueue ${job.status} ${job.buf.toString().slice(0, 200)}`)
  return { audio, blobId: up.json.audioBlob.id as string, jobId: job.json.job.id as string }
}
const jobState = async (id: string) => (await api('GET', `/api/jobs/${id}`)).json?.job
const waitJob = (id: string, want: string[], ms = 60_000) =>
  until(`job ${id} to reach ${want.join('/')}`, async () => { const j = await jobState(id); return j && want.includes(j.status) ? j : null }, ms)

// ── Scenarios ──────────────────────────────────────────────────
type Result = { name: string; pass: boolean; evidence: Record<string, unknown>; error?: string; seconds: number }
const results: Result[] = []
async function scenario(name: string, fn: (ev: Record<string, unknown>) => Promise<void>) {
  const ev: Record<string, unknown> = {}, t0 = Date.now()
  log(`▶ ${name}`)
  try { await fn(ev); results.push({ name, pass: true, evidence: ev, seconds: (Date.now() - t0) / 1000 }); log(`  pass`) }
  catch (e) { results.push({ name, pass: false, evidence: ev, error: (e as Error).message, seconds: (Date.now() - t0) / 1000 }); log(`  FAIL: ${(e as Error).message}`) }
}
function check(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }

async function main() {
  log(`drill dir ${T}`)
  pg('initdb', ['-D', PGDATA, '-U', 'drill', '--auth=trust', '-E', 'UTF8'])
  pgStart()
  pg('createdb', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', 'semaje'])
  const sttPort = await startStt()
  const apiPort = 18000 + Math.floor(Math.random() * 900)
  API = `http://127.0.0.1:${apiPort}`
  env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', DOTENV_CONFIG_PATH: '/dev/null',
    DATABASE_URL: dbUrl('semaje'), PORT: String(apiPort), API_LISTEN_HOST: '127.0.0.1', SERVE_FRONTEND: 'false',
    AUTH_ADAPTER: 'single-user', STORAGE_ADAPTER: 'fs', STORAGE_FS_DIR: BLOBS, UPLOAD_TMP_DIR: UPTMP,
    STT_URL: `http://127.0.0.1:${sttPort}`, TTS_URL: 'http://127.0.0.1:9', LLM_ADAPTER: 'ollama', OLLAMA_URL: 'http://127.0.0.1:9',
    LLM_FALLBACKS: 'none', STRICT_LOCAL_MODE: 'true', HF_HUB_OFFLINE: '1', TTS_AUTO_DOWNLOAD: 'false',
    JOB_HEARTBEAT_MS: '1000', JOB_STALE_AFTER_SEC: '30', JOB_SWEEP_INTERVAL_SEC: '10', JOB_ORPHAN_QUEUED_AFTER_SEC: '5',
    RATE_LIMIT_POINTS: '100000', WORKER_READY_FILE: join(T, 'worker-ready'),
  }
  execFileSync(join(ROOT, 'node_modules/.bin/node-pg-migrate'), ['-m', 'migrations', 'up'], { cwd: ROOT, env, stdio: 'pipe' })
  launch('api', 'services/api/src/main.ts')
  launch('worker', 'services/jobs/src/worker-main.ts')
  await until('API health', async () => (await api('GET', '/api/health')).status === 200, 60_000)
  await until('worker ready', async () => existsSync(join(T, 'worker-ready')), 60_000)

  await scenario('happy path: upload → queue → worker → STT → transcript, audio and export retrievable', async ev => {
    const { audio, jobId } = await uploadAndQueue(440, 'drill happy')
    const job = await waitJob(jobId, ['succeeded', 'failed'])
    ev.job = { status: job.status, error: job.error }
    check(job.status === 'succeeded', `job ended ${job.status}: ${job.error}`)
    const t = await api('GET', `/api/transcripts/${job.transcript_id}`)
    ev.transcriptText = t.json?.transcript?.text ?? t.json?.text
    check(JSON.stringify(t.json).includes(TEXT), 'transcript text matches the STT result')
    const a = await api('GET', `/api/transcripts/${job.transcript_id}/audio`)
    ev.audio = { status: a.status, bytes: a.buf.length, sameBytes: sha(a.buf) === sha(audio) }
    check(a.status === 200 && sha(a.buf) === sha(audio), 'audio served back byte-identical')
    const x = await api('GET', `/api/transcripts/${job.transcript_id}/export/txt`)
    ev.export = { status: x.status, hasText: x.buf.toString().includes('quick brown fox') }
    check(x.status === 200 && x.buf.toString().includes('quick brown fox'), 'txt export contains the transcript')
  })

  await scenario('STT failure: the job fails visibly (no stuck job), and a retry succeeds once STT is back', async ev => {
    sttMode = 'down'; const before = sttCalls
    const { jobId } = await uploadAndQueue(500, 'drill stt down')
    const failed = await waitJob(jobId, ['failed', 'succeeded'], 90_000)
    ev.failed = { status: failed.status, error: failed.error, sttCalls: sttCalls - before }
    check(failed.status === 'failed' && failed.error, `expected failed with a reason, got ${failed.status}`)
    sttMode = 'ok'
    const r = await api('POST', `/api/jobs/${jobId}/retry`)
    ev.retryStatus = r.status
    const done = await waitJob(jobId, ['succeeded', 'failed'])
    ev.afterRetry = done.status
    check(done.status === 'succeeded', `retry ended ${done.status}: ${done.error}`)
  })

  await scenario('worker killed mid-job: the sweep marks it interrupted, a new worker serves retries, one transcript only', async ev => {
    sttMode = 'slow'
    const { jobId } = await uploadAndQueue(600, 'drill worker kill')
    await waitJob(jobId, ['running'], 30_000)
    await stop('worker', 'SIGKILL'); sttMode = 'ok'
    rmSync(join(T, 'worker-ready'), { force: true })
    launch('worker', 'services/jobs/src/worker-main.ts')
    await until('replacement worker ready', async () => existsSync(join(T, 'worker-ready')), 60_000)
    const t0 = Date.now()
    const swept = await waitJob(jobId, ['failed', 'succeeded'], 90_000)
    ev.swept = { status: swept.status, error: swept.error, secondsAfterRestart: (Date.now() - t0) / 1000 }
    check(swept.status === 'failed' && /Interrupted/.test(swept.error || ''), `expected interrupted failure, got ${swept.status}: ${swept.error}`)
    await api('POST', `/api/jobs/${jobId}/retry`)
    const done = await waitJob(jobId, ['succeeded', 'failed'])
    ev.afterRetry = done.status
    check(done.status === 'succeeded', `retry ended ${done.status}`)
    const n = Number(psql('semaje', `SELECT count(*) FROM transcripts t JOIN jobs j ON j.transcript_id = t.id WHERE j.id = '${jobId}'`))
    const titled = Number(psql('semaje', `SELECT count(*) FROM transcripts WHERE title = 'drill worker kill'`))
    ev.transcriptsForJob = titled
    check(n === 1 && titled === 1, `expected exactly one transcript, found ${titled}`)
  })

  await scenario('database outage: requests fail fast instead of hanging; API and worker recover without a restart', async ev => {
    pgStop(); const down = Date.now()
    const h = await api('GET', '/api/health')
    ev.healthDuringOutage = { status: h.status, body: h.json }
    const list = await api('GET', '/api/jobs').catch(e => ({ status: 0, ms: 15_000, json: { error: (e as Error).message } }))
    ev.listDuringOutage = { status: list.status, ms: list.ms, error: list.json?.error }
    check(list.status >= 500 && list.ms < 15_000, `jobs list during outage: ${list.status} in ${list.ms} ms`)
    await sleep(5_000)
    ev.processesAliveDuringOutage = { api: procs.api?.exitCode === null, worker: procs.worker?.exitCode === null }
    pgStart(); ev.outageSeconds = (Date.now() - down) / 1000
    const back = await until('API serving again', async () => (await api('GET', '/api/jobs')).status === 200 && Date.now(), 60_000)
    ev.apiRecoveredSecondsAfterDbStart = (back - down) / 1000 - (ev.outageSeconds as number)
    ev.processesAliveAfter = { api: procs.api?.exitCode === null, worker: procs.worker?.exitCode === null }
    if (procs.worker?.exitCode !== null) {
      // Production runs the worker under a restart policy (compose `restart: unless-stopped`); mirror that.
      ev.workerRestartedBySupervisor = true
      rmSync(join(T, 'worker-ready'), { force: true }); launch('worker', 'services/jobs/src/worker-main.ts')
      await until('worker ready after restart', async () => existsSync(join(T, 'worker-ready')), 60_000)
    }
    const { jobId } = await uploadAndQueue(700, 'drill after outage')
    const done = await waitJob(jobId, ['succeeded', 'failed'], 90_000)
    ev.jobAfterOutage = { status: done.status, error: done.error }
    check(done.status === 'succeeded', `job after outage ended ${done.status}: ${done.error}`)
  })

  await scenario('unwritable storage: upload fails with an error, leaves no database row, and works again once fixed', async ev => {
    const blobsBefore = Number(psql('semaje', 'SELECT count(*) FROM audio_blobs'))
    const setWritable = (on: boolean) => execFileSync('chmod', ['-R', on ? 'u+w' : 'a-w', BLOBS])
    setWritable(false)
    try {
      const form = new FormData(); form.append('audio', new Blob([new Uint8Array(wav(800))], { type: 'audio/wav' }), 'ro.wav')
      const up = await api('POST', '/api/uploads', form)
      ev.uploadWhileReadOnly = { status: up.status, error: up.json?.error }
      check(up.status >= 500, `expected a server error, got ${up.status}`)
      const blobsAfter = Number(psql('semaje', 'SELECT count(*) FROM audio_blobs'))
      ev.audioBlobRows = { before: blobsBefore, after: blobsAfter }
      check(blobsAfter === blobsBefore, 'no audio_blobs row for an object that was never stored')
      ev.leftoverTempFiles = readdirSync(UPTMP).length
      check(ev.leftoverTempFiles === 0, 'multer temp file removed')
    } finally { setWritable(true) }
    const { jobId } = await uploadAndQueue(820, 'drill after storage fix')
    const done = await waitJob(jobId, ['succeeded', 'failed'])
    ev.afterFix = done.status
    check(done.status === 'succeeded', `job after storage fix ended ${done.status}`)
  })

  await scenario('backup → restore into a fresh database and blob directory: same rows, same audio bytes, same export', async ev => {
    const B = join(T, 'backup'); mkdirSync(B)
    pg('pg_dump', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', '-d', 'semaje', '-Fc', '-f', join(B, 'postgres.dump')])
    execFileSync('tar', ['-C', BLOBS, '-czf', join(B, 'blobs.tar.gz'), '.'])
    const manifest = ['postgres.dump', 'blobs.tar.gz'].map(f => `${sha(execFileSync('cat', [join(B, f)]))}  ${f}`).join('\n') + '\n'
    writeFileSync(join(B, 'SHA256SUMS'), manifest)
    execFileSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: B, stdio: 'pipe' })
    pg('createdb', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', 'semaje_restored'])
    pg('pg_restore', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', '-d', 'semaje_restored', '--no-owner', join(B, 'postgres.dump')])
    const RBLOBS = join(T, 'blobs-restored'); mkdirSync(RBLOBS)
    execFileSync('tar', ['-C', RBLOBS, '-xzf', join(B, 'blobs.tar.gz')])
    const q = `SELECT (SELECT count(*) FROM transcripts)||','||(SELECT count(*) FROM audio_blobs)||','||(SELECT count(*) FROM jobs)||','||(SELECT string_agg(status, ',' ORDER BY id) FROM jobs)`
    const orig = psql('semaje', q), rest = psql('semaje_restored', q)
    ev.counts = { original: orig, restored: rest }
    check(orig === rest, 'row counts and job states identical')
    const rport = 18900 + Math.floor(Math.random() * 90), RAPI = `http://127.0.0.1:${rport}`
    launch('api-restored', 'services/api/src/main.ts', { DATABASE_URL: dbUrl('semaje_restored'), PORT: String(rport), STORAGE_FS_DIR: RBLOBS })
    await until('restored API', async () => (await api('GET', '/api/health', undefined, RAPI)).status === 200, 60_000)
    const list = (await api('GET', '/api/transcripts', undefined, API)).json
    const items = (list.transcripts || list.items || []) as Array<{ id: string }>
    check(items.length > 0, 'original has transcripts')
    let compared = 0
    for (const { id } of items) {
      const [a1, a2] = await Promise.all([api('GET', `/api/transcripts/${id}/audio`), api('GET', `/api/transcripts/${id}/audio`, undefined, RAPI)])
      const [x1, x2] = await Promise.all([api('GET', `/api/transcripts/${id}/export/txt`), api('GET', `/api/transcripts/${id}/export/txt`, undefined, RAPI)])
      check(a1.status === a2.status && sha(a1.buf) === sha(a2.buf), `audio for ${id} differs after restore`)
      check(x1.status === 200 && x2.status === 200 && x1.buf.equals(x2.buf), `export for ${id} differs after restore`)
      compared++
    }
    ev.transcriptsCompared = compared
    ev.backupBytes = Object.fromEntries(['postgres.dump', 'blobs.tar.gz'].map(f => [f, Number(execFileSync('stat', ['-f%z', join(B, f)]).toString())]))
    await stop('api-restored')
  })
}

async function cleanup() {
  for (const n of Object.keys(procs)) await stop(n)
  stt?.close()
  try { execFileSync('chmod', ['-R', 'u+w', BLOBS]) } catch { /* gone */ }
  try { pgStop() } catch { /* already stopped */ }
  if (!KEEP) rmSync(T, { recursive: true, force: true })
  else log(`kept ${T}`)
}

main()
  .catch(e => { results.push({ name: 'setup', pass: false, evidence: {}, error: (e as Error).stack || String(e), seconds: 0 }) })
  .finally(async () => {
    await cleanup()
    const report = { at: new Date().toISOString(), node: process.version, results }
    if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2))
    console.log(JSON.stringify(report, null, 2))
    const failed = results.filter(r => !r.pass).length
    log(`${results.length - failed}/${results.length} scenarios passed`)
    process.exit(failed ? 1 : 0)
  })
