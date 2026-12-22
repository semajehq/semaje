// Gate tests: model discovery reports real installed models and is truthful about empty, wrong-address,
// unreachable and unsupported routes. Stub HTTP servers stand in for Ollama and an OpenAI-compatible server.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { discoverModels, LLM_PROVIDERS } from '../src/discovery.ts'
import { LlmUnavailableError, runWithFallback } from '../src/index.ts'

const servers: Server[] = []
async function stub(handler: (path: string) => [number, unknown] | 'hang'): Promise<string> {
  const server = createServer((req, res) => {
    const out = handler(req.url || '')
    if (out === 'hang') return
    res.writeHead(out[0], { 'content-type': 'application/json' }); res.end(JSON.stringify(out[1]))
  })
  servers.push(server)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
after(() => { for (const s of servers) { s.closeAllConnections(); s.close() } })

test('Ollama: lists installed models (sorted, with size and family)', async () => {
  const url = await stub(p => p === '/api/tags'
    ? [200, { models: [{ name: 'qwen2.5:3b', size: 1_900_000_000, details: { family: 'qwen2', parameter_size: '3.1B' } }, { name: 'llama3.2:1b', size: 1_300_000_000 }] }]
    : [404, {}])
  const r = await discoverModels('ollama', `${url}/`)
  assert.equal(r.status, 'ok')
  assert.deepEqual(r.models.map(m => m.name), ['llama3.2:1b', 'qwen2.5:3b'])
  assert.equal(r.models[1].parameterSize, '3.1B')
})

test('Ollama running with no models: empty, with the manual fallback explained', async () => {
  const url = await stub(() => [200, { models: [] }])
  const r = await discoverModels('ollama', url)
  assert.equal(r.status, 'empty')
  assert.match(r.message, /no models installed.*type a model name/s)
})

test('OpenAI-compatible local server: reads /v1/models', async () => {
  const url = await stub(p => p === '/v1/models' ? [200, { data: [{ id: 'gemma-3-4b' }] }] : [404, {}])
  const r = await discoverModels('llama-cpp', url)
  assert.deepEqual([r.status, r.models.map(m => m.name)], ['ok', ['gemma-3-4b']])
})

test('wrong address, closed port, hang and unsupported routes are each named, never "ok"', async () => {
  const wrong = await stub(() => [404, { error: 'not found' }])
  assert.equal((await discoverModels('ollama', wrong)).status, 'error')
  const closed = await discoverModels('ollama', 'http://127.0.0.1:9')
  assert.equal(closed.status, 'unreachable')
  assert.match(closed.message, /Nothing answered at http:\/\/127\.0\.0\.1:9/)
  const hang = await stub(() => 'hang')
  const slow = await discoverModels('ollama', hang, fetch, 300)
  assert.equal(slow.status, 'unreachable')
  assert.match(slow.message, /timed out/)
  assert.equal((await discoverModels('claude-local', undefined)).status, 'unsupported')
  assert.equal((await discoverModels('ollama', '')).status, 'error')
})

test('provider catalog: hosted providers are listed but never claim an adapter on this server', () => {
  const hosted = LLM_PROVIDERS.filter(p => p.kind === 'hosted')
  assert.ok(hosted.length >= 5)
  for (const p of hosted) {
    assert.equal(p.adapter, null, p.id)
    assert.equal(p.connection, 'api-key', p.id)
    assert.match(p.note || '', /Not available on this server/, p.id)
    assert.match(p.privacy, /would be sent/, p.id)
  }
  for (const p of LLM_PROVIDERS.filter(p => p.kind === 'local')) assert.ok(p.adapter, p.id)
})

test('when every route fails the error is a 503 with each attempt, not a generic 500', async () => {
  await assert.rejects(
    () => runWithFallback({ adapter: 'ollama', endpoint: 'http://127.0.0.1:9', model: 'none' }, 'x', 'y', []),
    (e: unknown) => e instanceof LlmUnavailableError && e.status === 503 && /ollama: /.test(e.message) && /Settings → Local AI/.test(e.message),
  )
})
