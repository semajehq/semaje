// Single sign-on interop drill: the real API in AUTH_ADAPTER=oidc mode against a real OpenID Connect
// provider (Dex), driven through Dex's own login page in a real browser. Everything runs on 127.0.0.1
// in a temp directory: a throwaway Postgres cluster, Dex with in-memory storage and two test users, and
// a stub page standing in for the web app's /login/callback.
//
//   DEX_BIN=/path/to/dex PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs \
//     npx tsx scripts/drills/sso-interop.ts [--out report.json] [--keep]
//
// Build Dex (it publishes no macOS binary; `go install` does not work for its v2 tags):
//   git clone --depth 1 --branch v2.46.1 https://github.com/dexidp/dex && cd dex && go build -o dex ./cmd/dex
// Needs Postgres server binaries (PG_BIN, default /opt/homebrew/opt/postgresql@15/bin).
// Exits 1 if any scenario fails. See docs/sso.md.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import bcrypt from 'bcryptjs'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PG_BIN = process.env.PG_BIN || '/opt/homebrew/opt/postgresql@15/bin'
const DEX_BIN = process.env.DEX_BIN || ''
const PW = process.env.PLAYWRIGHT_MODULE || resolve(ROOT, '../semaje-meeting-bot/node_modules/playwright/index.mjs')
const KEEP = process.argv.includes('--keep')
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : ''
const T = mkdtempSync(join(tmpdir(), 'semaje-sso-'))
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
const port = (base: number) => base + Math.floor(Math.random() * 400)

// ── Throwaway Postgres (unix socket only) ──────────────────────
const PGDATA = join(T, 'pg'), SOCK = join(T, 'sock'), PGPORT = String(port(55100))
mkdirSync(SOCK)
const pg = (bin: string, args: string[]) => execFileSync(join(PG_BIN, bin), args, { stdio: 'pipe' }).toString()
const psql = (sql: string) => pg('psql', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', '-d', 'semaje', '-Atc', sql]).trim()

// ── Processes ────────────────────────────────────────────────
const procs: Record<string, ChildProcess> = {}
function launch(name: string, cmd: string, args: string[], env: NodeJS.ProcessEnv) {
  const out = openSync(join(T, `${name}.log`), 'a')
  procs[name] = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', out, out], detached: true })
}
async function stop(name: string) {
  const c = procs[name]; if (!c || c.exitCode !== null) return
  const done = new Promise(r => c.once('exit', r))
  try { process.kill(-c.pid!, 'SIGTERM') } catch { c.kill('SIGTERM') }
  await Promise.race([done, sleep(10_000)]); delete procs[name]
}
async function until<V>(what: string, fn: () => Promise<V | undefined | null | false>, ms = 60_000): Promise<V> {
  const end = Date.now() + ms; let last: unknown
  while (Date.now() < end) { try { const v = await fn(); if (v) return v } catch (e) { last = e } await sleep(300) }
  throw new Error(`timed out waiting for ${what}${last ? ` (${(last as Error).message})` : ''}`)
}

// ── Report ───────────────────────────────────────────────────
type Scenario = { name: string; pass: boolean; evidence: Record<string, unknown>; error?: string }
const report: Record<string, unknown> & { scenarios: Scenario[] } = { startedAt: new Date().toISOString(), scenarios: [] }
async function scenario(name: string, fn: (ev: Record<string, unknown>) => Promise<void>) {
  const ev: Record<string, unknown> = {}
  try { await fn(ev); report.scenarios.push({ name, pass: true, evidence: ev }); log('PASS', name) }
  catch (e) { report.scenarios.push({ name, pass: false, evidence: ev, error: (e as Error).message }); log('FAIL', name, (e as Error).message) }
}
function check(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }

let API = ''
async function api(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(API + path, {
    method, signal: AbortSignal.timeout(15_000),
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

async function main() {
  check(DEX_BIN, 'Set DEX_BIN to a Dex binary (see the header of this file).')
  report.dex = execFileSync(DEX_BIN, ['version']).toString().split('\n').filter(Boolean)

  pg('initdb', ['-D', PGDATA, '-U', 'drill', '--auth=trust', '-E', 'UTF8'])
  pg('pg_ctl', ['-D', PGDATA, '-l', join(T, 'pg.log'), '-o', `-p ${PGPORT} -k ${SOCK} -c listen_addresses=''`, '-w', 'start'])
  pg('createdb', ['-h', SOCK, '-p', PGPORT, '-U', 'drill', 'semaje'])

  // Stand-in for the web app: records where the API sent the browser after sign-in.
  const web: Server = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>web</title><p>web app</p>') })
  await new Promise<void>(r => web.listen(0, '127.0.0.1', r))
  const WEB = `http://127.0.0.1:${(web.address() as AddressInfo).port}`

  const dexPort = port(15500), apiPort = port(18500)
  API = `http://127.0.0.1:${apiPort}`
  const ISSUER = `http://127.0.0.1:${dexPort}/dex`
  const clientSecret = randomBytes(24).toString('hex')
  const users = {
    owner: { email: 'owner@example.test', password: randomBytes(12).toString('hex'), id: randomUUID() },
    eve: { email: 'eve@example.test', password: randomBytes(12).toString('hex'), id: randomUUID() },
  }
  // Dex reads YAML; JSON is valid YAML.
  writeFileSync(join(T, 'dex.yaml'), JSON.stringify({
    issuer: ISSUER,
    storage: { type: 'memory' },
    web: { http: `127.0.0.1:${dexPort}` },
    oauth2: { skipApprovalScreen: true, responseTypes: ['code'] },
    enablePasswordDB: true,
    staticClients: [{ id: 'semaje', name: 'Semaje', secret: clientSecret, redirectURIs: [`${API}/api/auth/oidc/callback`] }],
    staticPasswords: Object.entries(users).map(([username, u]) => ({ email: u.email, hash: bcrypt.hashSync(u.password, 10), username, userID: u.id })),
  }))
  launch('dex', DEX_BIN, ['serve', join(T, 'dex.yaml')], { PATH: process.env.PATH, HOME: T })
  await until('Dex discovery', async () => (await fetch(`${ISSUER}/.well-known/openid-configuration`)).ok, 30_000)

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production', DOTENV_CONFIG_PATH: '/dev/null',
    DATABASE_URL: `postgres://drill@localhost:${PGPORT}/semaje?host=${SOCK}`, PORT: String(apiPort), API_LISTEN_HOST: '127.0.0.1',
    SERVE_FRONTEND: 'false', AUTH_ADAPTER: 'oidc', JWT_SECRET: randomBytes(32).toString('hex'), STORAGE_ADAPTER: 'memory',
    STT_URL: 'http://127.0.0.1:9', TTS_URL: 'http://127.0.0.1:9', LLM_ADAPTER: 'ollama', OLLAMA_URL: 'http://127.0.0.1:9', LLM_FALLBACKS: 'none',
    OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: 'semaje', OIDC_CLIENT_SECRET: clientSecret,
    OIDC_REDIRECT_URI: `${API}/api/auth/oidc/callback`, OIDC_WEB_APP_URL: WEB, OIDC_DISPLAY_NAME: 'Dex',
  }
  execFileSync(join(ROOT, 'node_modules/.bin/node-pg-migrate'), ['-m', 'migrations', 'up'], { cwd: ROOT, env, stdio: 'pipe' })
  launch('api', join(ROOT, 'node_modules/.bin/tsx'), ['services/api/src/main.ts'], env)
  await until('API health', async () => (await api('GET', '/api/health')).status === 200, 60_000)

  const { chromium } = await import(pathToFileURL(PW).href)
  const browser = await chromium.launch()
  report.browser = browser.version()

  /** One full browser sign-in. Returns where the API finally sent the browser, plus the callback URL it passed through. */
  async function signIn(user: { email: string; password: string }, start = '/api/auth/oidc/start?return=%2Flibrary') {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    let callbackUrl = ''
    page.on('request', (r: any) => { if (r.url().startsWith(`${API}/api/auth/oidc/callback`)) callbackUrl = r.url() })
    await page.goto(API + start)
    await page.waitForURL((u: URL) => u.href.startsWith(ISSUER), { timeout: 15_000 })
    const dexLoginPage = page.url()
    await page.locator('input[name="login"]').fill(user.email)
    await page.locator('input[name="password"]').fill(user.password)
    await Promise.all([page.waitForURL((u: URL) => u.href.startsWith(WEB), { timeout: 20_000 }), page.locator('button[type="submit"]').click()])
    const landed = new URL(page.url())
    return { ctx, page, landed, callbackUrl, dexLoginPage, fragment: new URLSearchParams(landed.hash.slice(1)) }
  }

  let ownerToken = ''
  await scenario('first person on an empty server signs in through Dex and becomes owner', async ev => {
    const cfg = await api('GET', '/api/auth/oidc/config')
    ev.config = cfg.json
    check(cfg.json?.enabled === true && cfg.json?.passwordLogin === false, 'SSO-only config not reported')
    const s = await signIn(users.owner)
    ev.dexLoginPage = s.dexLoginPage.replace(/state=[^&]+/, 'state=…')
    ev.landedPath = s.landed.pathname
    check(s.landed.pathname === '/login/callback', `landed on ${s.landed.pathname}`)
    check(!s.landed.search && !s.landed.hash.includes('Token'), 'tokens must never be in the URL')
    const handoff = s.fragment.get('handoff')
    check(handoff, `no hand-off code; fragment: ${s.landed.hash}`)
    ev.returnPath = s.fragment.get('return')
    check(s.fragment.get('return') === '/library', 'return path not carried through')
    const ex = await api('POST', '/api/auth/oidc/exchange', { handoff })
    ev.exchangeStatus = ex.status
    check(ex.status === 200 && ex.json?.accessToken, `exchange ${ex.status}`)
    ownerToken = ex.json.accessToken
    ev.user = ex.json.user
    const me = await api('GET', '/api/me', undefined, ownerToken)
    ev.role = me.json?.principal?.role
    check(me.json?.principal?.role === 'owner', `role ${me.json?.principal?.role}`)
    ev.identity = psql(`SELECT issuer || ' ' || (subject <> '') FROM user_identities`)
    check(ev.identity === `${ISSUER} true`, `identity row: ${ev.identity}`)
    const again = await api('POST', '/api/auth/oidc/exchange', { handoff })
    ev.handoffReuse = again.status
    check(again.status === 401, `hand-off reuse returned ${again.status}`)
    // Replaying the provider's callback (code + state) must fail: the state row is single-use.
    const replay = await s.page.goto(s.callbackUrl)
    const replayed = new URL(s.page.url())
    ev.callbackReplay = { status: replay?.status(), error: new URLSearchParams(replayed.hash.slice(1)).get('error') }
    check(!new URLSearchParams(replayed.hash.slice(1)).get('handoff'), 'callback replay produced a session')
    await s.ctx.close()
  })

  await scenario('a callback opened in a different browser is refused (browser binding)', async ev => {
    // Start in browser A and finish the provider step there, but stop the callback before it reaches the
    // API so its state stays unused. Then deliver that callback in browser B, which has no binding cookie.
    const a = await browser.newContext(), b = await browser.newContext()
    const pa = await a.newPage()
    let cb = ''
    // Playwright can't route redirected requests, and the callback is reached by Dex's redirects. So take
    // over the login form POST (an original request), follow Dex's own redirects by hand with browser A's
    // cookies, and stop at the first hop that points at our callback without ever requesting it.
    await pa.route(`${ISSUER}/**`, async (route: any) => {
      if (route.request().method() !== 'POST') return route.continue()
      let res = await route.fetch({ maxRedirects: 0 })
      for (let hop = 0; hop < 5 && !cb; hop++) {
        const loc = res.headers()['location']
        if (!loc) break
        const next = new URL(loc, res.url()).href
        if (next.startsWith(`${API}/api/auth/oidc/callback`)) { cb = next; break }
        res = await a.request.get(next, { maxRedirects: 0 })
      }
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>held</p>' })
    })
    await pa.goto(API + '/api/auth/oidc/start?return=%2F')
    await pa.waitForURL((u: URL) => u.href.startsWith(ISSUER))
    await pa.locator('input[name="login"]').fill(users.owner.email)
    await pa.locator('input[name="password"]').fill(users.owner.password)
    await pa.locator('button[type="submit"]').click()
    await until('callback captured', async () => cb, 15_000)
    ev.heldCallback = cb.replace(/(code|state)=[^&]+/g, '$1=…')
    const pb = await b.newPage()
    await pb.goto(cb)
    const frag = new URLSearchParams(new URL(pb.url()).hash.slice(1))
    ev.error = frag.get('error')
    check(!frag.get('handoff') && frag.get('error'), 'callback in another browser was accepted')
    await a.close(); await b.close()
  })

  await scenario('someone the provider knows but no workspace invited is refused', async ev => {
    const s = await signIn(users.eve)
    ev.error = s.fragment.get('error')
    check(!s.fragment.get('handoff'), 'uninvited user got a session')
    check(/invit/i.test(s.fragment.get('error') || ''), `unexpected error: ${s.fragment.get('error')}`)
    await s.ctx.close()
  })

  await scenario('after an invite, the same person signs in and gets the invited role', async ev => {
    const inv = await api('POST', '/api/admin/invites', { email: users.eve.email, role: 'viewer' }, ownerToken)
    ev.inviteStatus = inv.status
    check(inv.status === 201 || inv.status === 200, `invite ${inv.status} ${JSON.stringify(inv.json)}`)
    const s = await signIn(users.eve)
    const ex = await api('POST', '/api/auth/oidc/exchange', { handoff: s.fragment.get('handoff') })
    check(ex.status === 200, `exchange ${ex.status}; fragment ${s.landed.hash}`)
    const me = await api('GET', '/api/me', undefined, ex.json.accessToken)
    ev.role = me.json?.principal?.role
    check(ev.role === 'viewer', `role ${ev.role}`)
    await s.ctx.close()
  })

  await scenario('SSO-only server refuses password sign-in and registration', async ev => {
    const token = await api('POST', '/api/auth/token', { email: users.owner.email, password: 'whatever-123' })
    const reg = await api('POST', '/api/auth/register', { email: 'new@example.test', password: 'whatever-123' })
    ev.token = [token.status, token.json?.code]; ev.register = [reg.status, reg.json?.code]
    check(token.status === 403 && token.json?.code === 'sso_only', 'password sign-in not refused')
    check(reg.status === 403 && reg.json?.code === 'sso_only', 'registration not refused')
  })

  await scenario('an off-site return path is replaced with /', async ev => {
    const s = await signIn(users.owner, '/api/auth/oidc/start?return=' + encodeURIComponent('//evil.example/steal'))
    ev.return = s.fragment.get('return')
    check(s.fragment.get('return') === '/', `return was ${s.fragment.get('return')}`)
    await s.ctx.close()
  })

  await browser.close()
  web.close()
}

main()
  .catch(e => { report.error = (e as Error).stack })
  .finally(async () => {
    for (const n of Object.keys(procs)) await stop(n)
    try { pg('pg_ctl', ['-D', PGDATA, '-m', 'fast', '-w', 'stop']) } catch { /* not started */ }
    report.finishedAt = new Date().toISOString()
    const failed = report.scenarios.filter(s => !s.pass).length
    report.summary = `${report.scenarios.length - failed}/${report.scenarios.length} passed`
    if (report.error || failed) { try { report.apiLogTail = readFileSync(join(T, 'api.log'), 'utf8').slice(-3000) } catch { /* */ } }
    if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2))
    log(report.summary, report.error ? `ERROR ${report.error}` : '')
    if (!KEEP) rmSync(T, { recursive: true, force: true }); else log('kept', T)
    process.exit(report.error || failed ? 1 : 0)
  })
