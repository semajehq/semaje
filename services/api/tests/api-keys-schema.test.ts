// Gate test: API key names are required after trimming; a whitespace-only name is refused server-side
// (the web form also blocks it, but scripts call the API directly).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CreateApiKeyRequest } from '@semaje/schemas'

test('API key name: blank and whitespace-only are rejected, surrounding space is trimmed', () => {
  assert.equal(CreateApiKeyRequest.safeParse({ name: '' }).success, false)
  const ws = CreateApiKeyRequest.safeParse({ name: '   ' })
  assert.equal(ws.success, false)
  assert.match(JSON.stringify(ws.error!.issues), /Give the key a name/)
  const ok = CreateApiKeyRequest.parse({ name: '  Nightly export  ' })
  assert.equal(ok.name, 'Nightly export')
  assert.deepEqual(ok.scopes, ['transcribe', 'read'])
  assert.equal(CreateApiKeyRequest.safeParse({ name: 'x', scopes: [] }).success, false, 'at least one scope')
  assert.equal(CreateApiKeyRequest.safeParse({ name: 'x'.repeat(121) }).success, false)
})

test('every named resource refuses a blank name with its own message', async () => {
  const s = await import('@semaje/schemas')
  const cases: Array<[string, unknown, RegExp]> = [
    ['RenameSpeakerRequest', { name: ' ' }, /speaker/],
    ['CollectionRequest', { name: ' ' }, /collection/],
    ['SavedSearchRequest', { name: ' ', query: {} }, /saved search/],
    ['WebhookRequest', { name: ' ', url: 'https://example.com/h', events: ['job.succeeded'] }, /webhook/],
  ]
  for (const [schema, body, msg] of cases) {
    const r = (s as unknown as Record<string, { safeParse(b: unknown): { success: boolean; error?: { issues: unknown[] } } }>)[schema].safeParse(body)
    assert.equal(r.success, false, schema)
    assert.match(JSON.stringify(r.error!.issues), msg, schema)
  }
})
