// Is the listen address safe for the auth mode?
// single-user mode has no login: whoever reaches the API is the workspace owner. Native runs bind
// loopback by default (main.ts). In a container the API must bind 0.0.0.0 for the web proxy, so
// what decides exposure is how the host publishes the ports: compose passes those bind addresses in
// SEMAJE_PUBLISHED_BINDS. single-user is allowed on a non-loopback address only when every
// published bind is loopback, or when the operator opts in explicitly.

export function isLoopback(host: string): boolean {
  const h = host.trim().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

export function assertSafeListener(host: string, env: NodeJS.ProcessEnv = process.env): { warning?: string } {
  if ((env.AUTH_ADAPTER || 'single-user') !== 'single-user' || isLoopback(host)) return {}
  if (env.SEMAJE_ALLOW_UNAUTHENTICATED_NETWORK === 'true') {
    return { warning: `single-user mode (no login) is listening on ${host} by explicit opt-in` }
  }
  const binds = (env.SEMAJE_PUBLISHED_BINDS || '').split(',').map(b => b.trim()).filter(Boolean)
  if (binds.length && binds.every(isLoopback)) return {}
  const exposed = binds.filter(b => !isLoopback(b))
  throw new Error(
    `Refusing to start: AUTH_ADAPTER=single-user has no login, so anyone who can reach ` +
    `${exposed.length ? `the published address ${exposed.join(', ')}` : host} would be the workspace owner. ` +
    `Switch to AUTH_ADAPTER=local-db or oidc, keep the API on loopback, or set ` +
    `SEMAJE_ALLOW_UNAUTHENTICATED_NETWORK=true if a network boundary you control protects it.`,
  )
}
