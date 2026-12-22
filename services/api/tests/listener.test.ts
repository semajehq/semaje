import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import assert from 'node:assert/strict'

test('native API defaults to a loopback listener', { timeout: 15000 }, async t => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/api/src/main.ts'], {
    env: { ...process.env, PORT: '0', API_LISTEN_HOST: '', AUTH_ADAPTER: 'local-db',
      JWT_SECRET: 'listener-test-signing-secret-0123456789abcdef',
      STT_URL: 'http://127.0.0.1:1', DOTENV_CONFIG_PATH: '/dev/null' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => { child.kill() })
  for await (const line of createInterface({ input: child.stdout })) {
    if (!line.includes('"api.ready"')) continue
    const ready = JSON.parse(line)
    assert.equal(ready.host, '127.0.0.1')
    assert.ok(ready.port > 0)
    return
  }
  assert.fail('API exited before listening')
})

import { assertSafeListener, isLoopback } from '../src/listen.ts'

test('loopback detection', () => {
  for (const h of ['127.0.0.1', '127.1.2.3', '::1', '[::1]', 'localhost']) assert.equal(isLoopback(h), true, h)
  for (const h of ['0.0.0.0', '::', '192.168.1.5', '10.0.0.1', 'example.com']) assert.equal(isLoopback(h), false, h)
})

test('single-user (no login) never listens where the network can reach it without an explicit opt-in', () => {
  assert.doesNotThrow(() => assertSafeListener('127.0.0.1', {}))
  assert.throws(() => assertSafeListener('0.0.0.0', {}), /Refusing to start/)
  assert.throws(() => assertSafeListener('0.0.0.0', { AUTH_ADAPTER: 'single-user' }), /Refusing to start/)
  // Container: binds 0.0.0.0 for the web proxy; safe only if every host-published bind is loopback.
  assert.doesNotThrow(() => assertSafeListener('0.0.0.0', { SEMAJE_PUBLISHED_BINDS: '127.0.0.1,127.0.0.1' }))
  assert.throws(() => assertSafeListener('0.0.0.0', { SEMAJE_PUBLISHED_BINDS: '127.0.0.1,0.0.0.0' }), /published address 0\.0\.0\.0/)
  assert.ok(assertSafeListener('0.0.0.0', { SEMAJE_ALLOW_UNAUTHENTICATED_NETWORK: 'true' }).warning)
  // Credentialed modes may listen anywhere.
  assert.doesNotThrow(() => assertSafeListener('0.0.0.0', { AUTH_ADAPTER: 'local-db' }))
})

test('the real entrypoint refuses single-user on 0.0.0.0 before listening', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/api/src/main.ts'], {
    env: { ...process.env, PORT: '0', API_LISTEN_HOST: '0.0.0.0', AUTH_ADAPTER: 'single-user',
      SEMAJE_PUBLISHED_BINDS: '', SEMAJE_ALLOW_UNAUTHENTICATED_NETWORK: '', STT_URL: 'http://127.0.0.1:1', DOTENV_CONFIG_PATH: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
  const code = await new Promise<number | null>(r => child.on('exit', r))
  assert.notEqual(code, 0)
  assert.match(out, /Refusing to start/)
  assert.doesNotMatch(out, /"api\.ready"/)
})

test('the real entrypoint refuses local-db without a real signing secret', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/api/src/main.ts'], {
    env: { ...process.env, PORT: '0', API_LISTEN_HOST: '127.0.0.1', AUTH_ADAPTER: 'local-db', JWT_SECRET: 'change-me-in-production',
      STT_URL: 'http://127.0.0.1:1', DOTENV_CONFIG_PATH: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
  const code = await new Promise<number | null>(r => child.on('exit', r))
  assert.notEqual(code, 0)
  assert.match(out, /JWT_SECRET is missing, a placeholder/)
})
