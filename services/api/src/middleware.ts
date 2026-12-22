// Gateway middleware: auth, rate limiting, zod validation, error mapping.
import type { Request, Response, NextFunction } from 'express'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import type { ZodSchema } from 'zod'
import { authenticate, AuthError, ForbiddenError } from '../../auth/src/index.ts'
import type { Principal } from '@semaje/schemas'
import { logError } from '../../observability/src/logger.ts'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express { interface Request { principal?: Principal; requestId?: string } }
}

export function requireAuth() {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      req.principal = await authenticate(req.headers)
      next()
    } catch (e) { next(e) }
  }
}

// Least role that may use each scope. Scopes alone only limit API keys; this applies the same
// boundary to signed-in users (a viewer can read and export, not upload, edit, share or delete).
// An API key acts with its owner's current role, so it is checked too.
export const SCOPE_MIN_ROLE: Record<string, string> = {
  read: 'viewer', export: 'viewer', write: 'member', transcribe: 'member', share: 'member', admin: 'admin',
}
const RANK: Record<string, number> = { viewer: 0, member: 1, admin: 2, owner: 3 }

export function requireScope(scope: string) {
  const minRole = SCOPE_MIN_ROLE[scope]
  if (!minRole) throw new Error(`requireScope: unknown scope ${scope}`)
  return (req: Request, res: Response, next: NextFunction) => {
    const principal = req.principal
    if (!principal) return res.status(401).json({ error: 'Authentication required' })
    if (principal.via === 'api-key' && !principal.scopes.includes(scope)) {
      return res.status(403).json({ error: `API key requires the ${scope} scope` })
    }
    if ((RANK[principal.role] ?? -1) < RANK[minRole]) {
      return res.status(403).json({ error: `Your role (${principal.role}) cannot do this; it needs ${minRole} or higher.` })
    }
    return next()
  }
}

const limiter = new RateLimiterMemory({
  points: Number(process.env.RATE_LIMIT_POINTS || 120),
  duration: Number(process.env.RATE_LIMIT_WINDOW_S || 60),
})

export function rateLimit() {
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.principal?.orgId || req.ip || 'anon'
    try {
      await limiter.consume(key)
      next()
    } catch {
      res.status(429).json({ error: 'Rate limit exceeded — slow down.' })
    }
  }
}

// Sign-in, sign-up, refresh and invite acceptance: unauthenticated and password-guessing targets, so a
// much tighter budget per client address (and per email when one is given) than the general limiter.
const authByIp = new RateLimiterMemory({
  points: Number(process.env.AUTH_RATE_LIMIT_POINTS || 20), duration: Number(process.env.AUTH_RATE_LIMIT_WINDOW_S || 300),
})
const authByEmail = new RateLimiterMemory({
  points: Number(process.env.AUTH_EMAIL_RATE_LIMIT_POINTS || 10), duration: Number(process.env.AUTH_RATE_LIMIT_WINDOW_S || 300),
})

export function authRateLimit() {
  return async (req: Request, res: Response, next: NextFunction) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    try {
      await authByIp.consume(req.ip || 'anon')
      if (email) await authByEmail.consume(email)
      next()
    } catch (rejection: any) {
      const retry = Math.max(1, Math.ceil((rejection?.msBeforeNext ?? 60_000) / 1000))
      res.setHeader('Retry-After', String(retry))
      res.status(429).json({ error: `Too many attempts. Try again in ${retry} seconds.` })
    }
  }
}

/** Parses req.body with a zod schema; 400 with details on failure. */
export function validate<T>(schema: ZodSchema<T>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid request',
        details: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`),
      })
    }
    req.body = parsed.data
    next()
  }
}

export function errorHandler() {
  return (err: Error & { status?: number }, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AuthError) return res.status(401).json({ error: err.message })
    if (err instanceof ForbiddenError) return res.status(403).json({ error: err.message })
    const status = err.status || 500
    logError('request.failed', { error: err.message, status, requestId: req.requestId, path: req.path })
    // Errors that code raised with a status carry a message written for users. Anything else is
    // unexpected (database, filesystem, library): its text can name server paths, hosts or SQL, so
    // the client gets a generic message plus the reference that finds the full error in the log.
    if (err.status) return res.status(status).json({ error: err.message || 'Request failed' })
    res.status(500).json({
      error: `Something went wrong on the server. Try again; if it keeps happening, give your administrator reference ${req.requestId ?? 'unknown'}.`,
      requestId: req.requestId,
    })
  }
}
