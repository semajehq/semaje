// semaje API entrypoint — HTTP + WS + (optionally) static frontend.
import 'dotenv/config'
import { createServer } from 'node:http'
import express from 'express'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.ts'
import { attachRealtime } from '../../realtime/src/ws-server.ts'
import { sttHealth } from '../../speech/stt-client.ts'
import { ensureSeed } from '../../auth/src/index.ts'
import { logInfo, logWarn } from '../../observability/src/logger.ts'
import { assertSafeListener } from './listen.ts'
import { assertAuthSecrets } from '../../auth/src/secrets.ts'
import { oidcSettings } from '../../auth/src/oidc.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 3001)

const app = createApp()

// Serve the built frontend when co-hosted (compose uses nginx instead).
if (process.env.SERVE_FRONTEND !== 'false') {
  const dist = join(__dirname, '../../../dist')
  app.use(express.static(dist))
  app.get('{*splat}', (_req, res) => { res.sendFile(join(dist, 'index.html')) })
}

const server = createServer(app)
attachRealtime(server)

// Fail fast: credentialed auth modes need a real signing secret (secrets.ts).
const { ephemeral: ephemeralSecret } = assertAuthSecrets()
{
  const sso = oidcSettings()
  if (process.env.AUTH_ADAPTER === 'oidc' && !sso.enabled) {
    throw new Error(`Refusing to start: AUTH_ADAPTER=oidc but single sign-on is not configured. ${sso.problems.join(' ') || 'Set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URI.'} See docs/sso.md.`)
  }
  if (sso.problems.length) logWarn('auth.sso_misconfigured', { problems: sso.problems.join(' ') })
}
if (ephemeralSecret) logWarn('auth.ephemeral_secret', { detail: 'JWT_SECRET not set: tokens are signed with a random per-start secret and stop working on restart.' })
const HOST = process.env.API_LISTEN_HOST || '127.0.0.1'
// Throws before anything listens if the address would expose a login-free API (listen.ts).
const { warning: listenWarning } = assertSafeListener(HOST)
if (listenWarning) logWarn('api.unauthenticated_network', { host: HOST, detail: listenWarning })

server.listen(PORT, HOST, async () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')
  logInfo('api.ready', { host: address.address, port: address.port, websocketPath: '/ws' })
  if ((process.env.AUTH_ADAPTER || 'single-user') === 'single-user') {
    try { await ensureSeed(); logInfo('auth.ready', { adapter: 'single-user', seeded: true }) }
    catch (e: any) { logWarn('auth.seed_pending', { adapter: 'single-user', error: e.message }) }
  } else {
    logInfo('auth.ready', { adapter: process.env.AUTH_ADAPTER })
  }
  const w = await sttHealth()
  logInfo('dependencies.ready', {
    stt: (w as { backend?: string }).backend || null,
    llm: process.env.LLM_ADAPTER || 'claude-local', storage: process.env.STORAGE_ADAPTER || 'fs',
  })
})
