// ═══════════════════════════════════════════════════════════════
// services/auth — pluggable identity. Adapters:
//   single-user (default self-host): no login, one seeded principal
//   local-db: email+password against Postgres (small team)
//   oidc: Phase 3 (cloud SSO) — seam reserved
// ═══════════════════════════════════════════════════════════════
import bcrypt from 'bcryptjs'
import type pg from 'pg'
import { getPool } from '@semaje/db'
import type { Principal } from '@semaje/schemas'
import { verifyToken, signAccessToken, signRefreshToken } from './tokens.ts'
import { parseApiKey, verifyApiKeySecret } from './apikeys.ts'

export { signAccessToken, signRefreshToken, verifyToken } from './tokens.ts'
export { generateApiKey, parseApiKey, verifyApiKeySecret } from './apikeys.ts'
export { assertSameOrg, assertRoleAtLeast, ForbiddenError } from './tenancy.ts'
export { assertAuthSecrets, signingSecret, inviteSecret, AuthConfigError } from './secrets.ts'

export class AuthError extends Error {
  status = 401
  constructor(msg = 'Unauthorized') { super(msg) }
}

const ADAPTER = () => process.env.AUTH_ADAPTER || 'single-user'

// ── Seeding (idempotent) ─────────────────────────────────────
// Single-user mode needs exactly one org + user to exist.
let seeded: { userId: string; orgId: string } | null = null

export async function ensureSeed(pool: pg.Pool = getPool()): Promise<{ userId: string; orgId: string }> {
  if (seeded) return seeded
  const email = process.env.SINGLE_USER_EMAIL || 'owner@semaje.local'
  const org = await pool.query(
    `INSERT INTO orgs (name) SELECT 'Default'
     WHERE NOT EXISTS (SELECT 1 FROM orgs) RETURNING id`,
  )
  const orgId: string = org.rows[0]?.id
    ?? (await pool.query(`SELECT id FROM orgs ORDER BY created_at LIMIT 1`)).rows[0].id
  const user = await pool.query(
    `INSERT INTO users (email, display_name) VALUES ($1, 'Owner')
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
    [email],
  )
  const userId: string = user.rows[0].id
  await pool.query(
    `INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')
     ON CONFLICT (user_id, org_id) DO NOTHING`,
    [userId, orgId],
  )
  seeded = { userId, orgId }
  return seeded
}

/** Test seam. */
export function _resetSeed(): void { seeded = null }

// ── Register / login (local-db adapter) ──────────────────────
export async function registerUser(
  email: string, password: string, displayName?: string, pool: pg.Pool = getPool(),
): Promise<Principal> {
  if (ADAPTER() === 'single-user') throw new AuthError('Registration disabled in single-user mode')
  const hash = bcrypt.hashSync(password, 10)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Self-service sign-up is off unless the operator enables it; the first account on an empty install
    // is always allowed (it becomes the first owner). The lock makes "first" exact under concurrency.
    await client.query(`SELECT pg_advisory_xact_lock(7312, 1)`)
    if (process.env.ALLOW_PUBLIC_REGISTRATION !== 'true') {
      // Anyone who can sign in counts: password accounts and single-sign-on identities.
      const anyone = (await client.query(
        `SELECT 1 FROM users u WHERE u.password_hash IS NOT NULL OR EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id) LIMIT 1`,
      )).rowCount
      if (anyone) {
        const error = new Error('Registration is closed on this server. Ask a workspace admin for an invite.') as Error & { status?: number }
        error.status = 403
        throw error
      }
    }
    const user = await client.query(
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING id`,
      [email.toLowerCase(), hash, displayName || email.split('@')[0]],
    )
    const userId = user.rows[0].id
    // Each new registration gets its own org (owner); others join through invites.
    const org = await client.query(`INSERT INTO orgs (name) VALUES ($1) RETURNING id`,
      [`${displayName || email.split('@')[0]}'s workspace`])
    const orgId = org.rows[0].id
    await client.query(`INSERT INTO memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`,
      [userId, orgId])
    await client.query('COMMIT')
    return { userId, orgId, role: 'owner', scopes: [], via: 'jwt' }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

// A valid bcrypt hash (cost 10) of a random value: comparing against it costs the same as a real
// check, so a login for an unknown email takes as long as one with a wrong password.
export const DUMMY_PASSWORD_HASH = bcrypt.hashSync(Math.random().toString(36), 10)

/**
 * The principal for a verified token, as the database says it is now: the membership must still
 * exist, and the role comes from it (not from the token), so removal or demotion applies at once.
 */
export async function principalFromToken(
  token: string, expected: 'access' | 'refresh', pool: pg.Pool = getPool(),
): Promise<Principal> {
  let claimed: Principal
  try { claimed = verifyToken(token, expected) }
  catch { throw new AuthError(expected === 'refresh' ? 'Please sign in again.' : 'Invalid or expired token') }
  const row = (await pool.query(
    `SELECT role FROM memberships WHERE user_id = $1 AND org_id = $2`, [claimed.userId, claimed.orgId],
  )).rows[0]
  if (!row) throw new AuthError(expected === 'refresh' ? 'Please sign in again.' : 'Your access to this workspace has ended.')
  return { ...claimed, role: row.role }
}

export async function loginUser(
  email: string, password: string, pool: pg.Pool = getPool(),
): Promise<Principal> {
  const res = await pool.query(
    `SELECT u.id, u.password_hash, m.org_id, m.role
     FROM users u JOIN memberships m ON m.user_id = u.id
     WHERE u.email = $1 ORDER BY m.created_at LIMIT 1`,
    [email.toLowerCase()],
  )
  const row = res.rows[0]
  // Always run one bcrypt comparison so response time does not reveal whether the email exists.
  const matches = bcrypt.compareSync(password, row?.password_hash || DUMMY_PASSWORD_HASH)
  if (!row?.password_hash || !matches) {
    throw new AuthError('Invalid email or password')
  }
  await pool.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [row.id])
  return { userId: row.id, orgId: row.org_id, role: row.role, scopes: [], via: 'jwt' }
}

// ── The one authenticate() every request goes through ────────
export async function authenticate(
  headers: Record<string, string | string[] | undefined>,
  pool: pg.Pool = getPool(),
): Promise<Principal> {
  const raw = headers['authorization']
  const header = Array.isArray(raw) ? raw[0] : raw

  // 1. API key (works in every adapter mode)
  if (header?.startsWith('Bearer smj_')) {
    const parsed = parseApiKey(header.slice(7))
    if (!parsed) throw new AuthError('Malformed API key')
    const res = await pool.query(
      `SELECT k.key_hash, k.org_id, k.owner_id, k.scopes, m.role
       FROM api_keys k JOIN memberships m ON m.user_id = k.owner_id AND m.org_id = k.org_id
       WHERE k.key_prefix = $1 AND k.revoked_at IS NULL`,
      [parsed.prefix],
    )
    const row = res.rows[0]
    if (!row || !verifyApiKeySecret(parsed.secret, row.key_hash)) throw new AuthError('Invalid API key')
    pool.query(`UPDATE api_keys SET last_used_at = now() WHERE key_prefix = $1`, [parsed.prefix])
      .catch(() => {})
    pool.query(
      `INSERT INTO audit_events (org_id, actor_id, action, target_type, target_id, metadata)
       VALUES ($1,$2,'api_key.used','api_key',$3,$4)`,
      [row.org_id, row.owner_id, parsed.prefix, JSON.stringify({ scopes: row.scopes })],
    ).catch(() => {})
    return { userId: row.owner_id, orgId: row.org_id, role: row.role, scopes: row.scopes, via: 'api-key' }
  }

  // 2. JWT
  if (header?.startsWith('Bearer ')) return principalFromToken(header.slice(7), 'access', pool)

  // 3. single-user mode: no credentials required
  if (ADAPTER() === 'single-user') {
    const seed = await ensureSeed(pool)
    return { userId: seed.userId, orgId: seed.orgId, role: 'owner', scopes: [], via: 'single-user' }
  }

  throw new AuthError('Authentication required')
}
