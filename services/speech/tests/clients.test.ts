// The STT and TTS clients against an in-process fake service: auth header, request shape, busy retries,
// error mapping, and unreachable handling. No real speech service is needed.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { sttHealth, sttTranscribe, sttLanguages, sttDeleteModel, sttDownloadModel, sttActivateModel, SttError } from '../stt-client.ts'
import { ttsHealth, ttsSynthesize, ttsVoices, TtsError } from '../tts-client.ts'

type Seen = { method: string; url: string; auth?: string; requestId?: string; body: Buffer; contentType?: string }
let server: Server, base: string
const seen: Seen[] = []
let script: Array<(req: IncomingMessage, res: any) => void> = []

const body = (req: IncomingMessage) => new Promise<Buffer>(r => { const c: Buffer[] = []; req.on('data', d => c.push(d)); req.on('end', () => r(Buffer.concat(c))) })
const send = (res: any, status: number, data: unknown, h: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(data)) }

before(async () => {
  server = createServer(async (req, res) => {
    seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, requestId: req.headers['x-request-id'] as string,
      body: await body(req), contentType: req.headers['content-type'] })
    const next = script.shift()
    if (next) return next(req, res)
    send(res, 200, { ok: true })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.STT_URL = base; process.env.TTS_URL = base
  process.env.STT_API_TOKEN = 'stt-secret'; process.env.TTS_API_TOKEN = 'tts-secret'
})
after(() => { server.close(); for (const k of ['STT_URL', 'TTS_URL', 'STT_API_TOKEN', 'TTS_API_TOKEN']) delete process.env[k] })
const reset = () => { seen.length = 0; script = [] }

test('transcribe sends the bearer token, request id and form fields; auto engine is left to the service', async () => {
  reset()
  script.push((_q, res) => send(res, 200, { text: 'habari', language: 'sw', duration: 1, segments: [] }))
  const r = await sttTranscribe(Buffer.from('RIFF'), 'a.wav', 'audio/wav', { language: 'sw', engine: 'auto', diarize: true, requestId: 'req-1' })
  assert.equal(r.text, 'habari')
  const s = seen[0]
  assert.equal(s.method, 'POST'); assert.equal(s.url, '/transcribe')
  assert.equal(s.auth, 'Bearer stt-secret'); assert.equal(s.requestId, 'req-1')
  const form = s.body.toString('latin1')
  assert.match(form, /name="language"\r\n\r\nsw/); assert.match(form, /name="task"\r\n\r\ntranscribe/); assert.match(form, /name="diarize"\r\n\r\ntrue/)
  assert.doesNotMatch(form, /name="engine"/)
  assert.match(form, /filename="a.wav"/)
})

test('transcribe sends the number of speakers only when labels are wanted', async () => {
  reset()
  for (let i = 0; i < 2; i++) script.push((_q, res) => send(res, 200, { text: '', segments: [] }))
  await sttTranscribe(Buffer.from('x'), 'a.wav', 'audio/wav', { diarize: true, speakers: 3 })
  await sttTranscribe(Buffer.from('x'), 'a.wav', 'audio/wav', { speakers: 3 })
  assert.match(seen[0].body.toString('latin1'), /name="speakers"\r\n\r\n3/)
  assert.doesNotMatch(seen[1].body.toString('latin1'), /name="speakers"/)
})

test('transcribe retries a busy service after Retry-After, then succeeds', async () => {
  reset()
  script.push((_q, res) => send(res, 503, { code: 'busy', error: 'busy' }, { 'retry-after': '0' }))
  script.push((_q, res) => send(res, 200, { text: 'ok', segments: [] }))
  assert.equal((await sttTranscribe(Buffer.from('x'), 'a.wav', 'audio/wav')).text, 'ok')
  assert.equal(seen.length, 2)
})

test('transcribe gives up after 3 busy retries with the service error', async () => {
  reset()
  for (let i = 0; i < 4; i++) script.push((_q, res) => send(res, 503, { code: 'busy', error: 'Service busy', requestId: 'r9' }, { 'retry-after': '0' }))
  await assert.rejects(sttTranscribe(Buffer.from('x'), 'a.wav', 'audio/wav'), (e: SttError) =>
    e instanceof SttError && e.status === 503 && e.code === 'busy' && e.requestId === 'r9')
  assert.equal(seen.length, 4)
})

test('a refused language keeps the service code, status and message', async () => {
  reset()
  script.push((_q, res) => send(res, 422, { code: 'unsupported_language', error: 'No installed engine lists ara_Arab' }))
  await assert.rejects(sttTranscribe(Buffer.from('x'), 'a.wav', 'audio/wav', { language: 'ara_Arab' }),
    { name: 'SttError', status: 422, code: 'unsupported_language', message: 'No installed engine lists ara_Arab' })
})

test('unreachable STT becomes a 503 SttError; health reports ok:false instead of throwing', async () => {
  const saved = process.env.STT_URL
  process.env.STT_URL = 'http://127.0.0.1:9'
  try {
    await assert.rejects(sttLanguages(), { name: 'SttError', status: 503, code: 'unreachable' })
    assert.deepEqual(await sttHealth(), { ok: false })
  } finally { process.env.STT_URL = saved }
})

test('model paths are URL-encoded so names cannot change the route', async () => {
  reset()
  await sttDeleteModel('whisper', '../../models/activate')
  assert.equal(seen[0].method, 'DELETE')
  assert.equal(seen[0].url, '/models/whisper/..%2F..%2Fmodels%2Factivate')
})

test('model downloads can run in the background and a model can be switched off', async () => {
  reset()
  await sttDownloadModel('faster-whisper', 'base.en', false)
  await sttActivateModel('faster-whisper', 'base.en', false)
  await sttActivateModel('faster-whisper', 'base')
  assert.deepEqual(seen.map(s => JSON.parse(s.body.toString())), [
    { backend: 'faster-whisper', model: 'base.en', wait: false },
    { backend: 'faster-whisper', model: 'base.en', use: false },
    { backend: 'faster-whisper', model: 'base', use: true },
  ])
})

test('synthesize posts JSON with the token and passes back only x-semaje-* headers', async () => {
  reset()
  script.push((_q, res) => { res.writeHead(200, { 'content-type': 'audio/wav', 'x-semaje-voice': 'piper:en', 'x-other': 'no' }); res.end(Buffer.from('RIFFdata')) })
  const r = await ttsSynthesize({ text: 'hello', language: 'eng_Latn', requestId: 'req-2' })
  assert.equal(r.audio.toString(), 'RIFFdata'); assert.equal(r.contentType, 'audio/wav')
  assert.deepEqual(r.headers, { 'x-semaje-voice': 'piper:en' })
  assert.equal(seen[0].auth, 'Bearer tts-secret'); assert.equal(seen[0].requestId, 'req-2')
  assert.deepEqual(JSON.parse(seen[0].body.toString()), { text: 'hello', language: 'eng_Latn' })
})

test('TTS errors keep the service code; voices query is encoded; health is ok:false on failure', async () => {
  reset()
  script.push((_q, res) => send(res, 404, { code: 'no_voice', error: 'No voice for kik_Latn' }))
  await assert.rejects(ttsSynthesize({ text: 'x', language: 'kik_Latn' }), (e: TtsError) => e instanceof TtsError && e.status === 404 && e.code === 'no_voice')
  script.push((_q, res) => send(res, 200, { voices: [], allowNoncommercial: false }))
  await ttsVoices('sw&x=1')
  assert.equal(seen.at(-1)!.url, '/voices?language=sw%26x%3D1')
  script.push((_q, res) => send(res, 500, {}))
  assert.deepEqual(await ttsHealth(), { ok: false })
})
