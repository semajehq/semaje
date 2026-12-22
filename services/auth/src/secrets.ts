// Token signing secret policy (access, refresh and invite tokens).
// A known or short secret lets anyone mint an owner token for any workspace, so:
//   - placeholders from docs/compose and anything under 32 characters count as "not set";
//   - not set + single-user (no login anyway): a random per-process secret, so no known value ever
//     signs a token (issued tokens stop working on restart);
//   - not set + local-db / oidc: refuse to start (assertAuthSecrets in main.ts) and refuse to sign.
import { randomBytes } from 'node:crypto'

const PLACEHOLDERS = new Set([
  'change-me-in-production', 'dev-secret-change-me', 'change-me', 'changeme', 'secret', 'jwt-secret',
  'change-me-webhooks', 'webhook-secret',
])
export const MIN_SECRET_LENGTH = 32
let ephemeral: string | null = null

export class AuthConfigError extends Error {}

function usable(raw: string | undefined): string | null {
  const value = (raw || '').trim()
  if (value.length < MIN_SECRET_LENGTH || PLACEHOLDERS.has(value.toLowerCase())) return null
  return value
}

export function signingSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = usable(env.JWT_SECRET)
  if (secret) return secret
  if ((env.AUTH_ADAPTER || 'single-user') !== 'single-user') {
    throw new AuthConfigError(
      `JWT_SECRET is missing, a placeholder, or shorter than ${MIN_SECRET_LENGTH} characters. ` +
      `AUTH_ADAPTER=${env.AUTH_ADAPTER} needs a real secret: openssl rand -hex 32`,
    )
  }
  ephemeral ??= randomBytes(32).toString('hex')
  return ephemeral
}

/** Invite links may use their own secret; it follows the same rules. */
export function inviteSecret(env: NodeJS.ProcessEnv = process.env): string {
  return usable(env.INVITE_SECRET) || signingSecret(env)
}

/** Call at startup: throws for credentialed modes without a real secret; reports an ephemeral one. */
export function assertAuthSecrets(env: NodeJS.ProcessEnv = process.env): { ephemeral: boolean } {
  signingSecret(env)
  return { ephemeral: !usable(env.JWT_SECRET) }
}

export const WEBHOOK_SECRET_MISSING =
  `Set WEBHOOK_SECRET (${MIN_SECRET_LENGTH}+ random characters, e.g. openssl rand -hex 32) before adding webhooks: ` +
  'receivers check the X-Semaje-Signature header with it, and a default value would let anyone forge events.'

/** Webhook signing secret, or null when unset/placeholder/short: never sign with a value others know. */
export function webhookSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  return usable(env.WEBHOOK_SECRET)
}
