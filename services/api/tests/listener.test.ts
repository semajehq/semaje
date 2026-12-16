import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import assert from 'node:assert/strict'

test('native API defaults to a loopback listener', { timeout: 15000 }, async t => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'services/api/src/main.ts'], {
    env: { ...process.env, PORT: '0', API_LISTEN_HOST: '', AUTH_ADAPTER: 'local-db',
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
