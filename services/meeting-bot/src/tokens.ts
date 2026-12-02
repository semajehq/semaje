// Run tokens: derived, never stored. contract.md "Tokens".
import { createHmac, timingSafeEqual } from 'node:crypto'

export function botSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const s = env.SEMAJE_MEETING_BOT_SECRET || ''
  return s.length >= 32 ? s : null
}

export function deriveRunToken(secret: string, runId: string, dispatchId: string): string {
  return 'mbt_' + createHmac('sha256', secret).update(`${runId}|${dispatchId}`).digest('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function bearer(header: string | undefined): string {
  const m = /^Bearer\s+(\S+)$/i.exec(header || '')
  return m ? m[1] : ''
}
