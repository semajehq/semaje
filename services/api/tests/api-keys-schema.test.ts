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
