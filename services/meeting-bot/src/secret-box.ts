// AES-256-GCM for secrets at rest (calendar feed URLs). Key: DATA_ENCRYPTION_KEY
// (any string; SHA-256 derived to 32 bytes). Without a key, values are stored as-is
// and admin health already reports encryptionKeyConfigured=false.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const PREFIX = 'enc:v1:'

function key(env: NodeJS.ProcessEnv): Buffer | null {
  const raw = env.DATA_ENCRYPTION_KEY
  return raw ? createHash('sha256').update(raw).digest() : null
}

export function sealSecret(plain: string, env: NodeJS.ProcessEnv = process.env): string {
  const k = key(env)
  if (!k) return plain
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', k, iv)
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')
}

export function openSecret(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!stored.startsWith(PREFIX)) return stored
  const k = key(env)
  if (!k) throw new Error('DATA_ENCRYPTION_KEY is required to read an encrypted secret')
  const raw = Buffer.from(stored.slice(PREFIX.length), 'base64url')
  const d = createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12))
  d.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
}
