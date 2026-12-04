// HTTP client for the meeting bot container (contract.md "Calls").
import type { BotDispatchRequest } from '@semaje/schemas'
import type { BotClient } from './runs.ts'
import { botSecret } from './tokens.ts'

export function botClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): BotClient {
  const base = (env.SEMAJE_MEETING_BOT_URL || '').replace(/\/+$/, '')
  const secret = botSecret(env)
  const configured = Boolean(base && secret)
  const call = async (method: string, path: string, body?: unknown, timeoutMs = 15_000) => {
    if (!configured) return { status: 503 }
    const res = await fetchImpl(base + path, {
      method,
      headers: { authorization: `Bearer ${secret}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let parsed: unknown
    try { parsed = text ? JSON.parse(text) : undefined } catch { parsed = undefined }
    return { status: res.status, body: parsed }
  }
  return {
    configured,
    dispatch: (body: BotDispatchRequest) => call('POST', '/v1/runs', body),
    stop: (runId: string) => call('POST', `/v1/runs/${encodeURIComponent(runId)}/stop`),
    status: () => call('GET', '/v1/status', undefined, 5_000),
  }
}

/** Where the bot calls back. Inside compose the API is reachable as http://api:3001. */
export function callbackBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SEMAJE_INTERNAL_API_URL || `http://api:${env.PORT || 3001}`).replace(/\/+$/, '')
}
