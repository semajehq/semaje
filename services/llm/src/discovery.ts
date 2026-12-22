// Model discovery and the provider catalog for Settings → Local AI.
// Discovery only talks to endpoints the API already accepts (isLocalEndpoint), and only lists what is
// installed there; it never downloads or pulls a model.
export type DiscoveryStatus = 'ok' | 'empty' | 'unreachable' | 'error' | 'unsupported'
export interface DiscoveredModel { name: string; sizeBytes?: number; modifiedAt?: string; family?: string; parameterSize?: string }
export interface DiscoveryResult { status: DiscoveryStatus; models: DiscoveredModel[]; message: string; endpoint?: string }

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export async function discoverModels(
  adapter: string, endpoint: string | undefined, fetchImpl: FetchLike = fetch, timeoutMs = 4000,
): Promise<DiscoveryResult> {
  if (adapter === 'claude-local') {
    return { status: 'unsupported', models: [], message: 'Claude Code picks its own model. Nothing to choose here.' }
  }
  if (adapter !== 'ollama' && adapter !== 'llama-cpp') {
    return { status: 'unsupported', models: [], message: `Model lists are not available for ${adapter}.` }
  }
  const base = (endpoint || '').replace(/\/$/, '')
  if (!base) return { status: 'error', models: [], message: 'Enter the server address first.' }
  const url = adapter === 'ollama' ? `${base}/api/tags` : `${base}/v1/models`
  let response: Response
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    return {
      status: 'unreachable', models: [], endpoint: base,
      message: `Nothing answered at ${base} (${(error as Error).name === 'TimeoutError' ? 'timed out' : (error as Error).message}). Is ${adapter === 'ollama' ? 'Ollama' : 'the server'} running there?`,
    }
  }
  const data: any = await response.json().catch(() => null)
  if (!response.ok || !data) {
    return { status: 'error', models: [], endpoint: base, message: `${base} answered HTTP ${response.status}, not a model list. Is this the right address?` }
  }
  const models: DiscoveredModel[] = adapter === 'ollama'
    ? (Array.isArray(data.models) ? data.models : []).map((m: any) => ({
      name: String(m.name || m.model || ''), sizeBytes: Number(m.size) || undefined, modifiedAt: m.modified_at,
      family: m.details?.family, parameterSize: m.details?.parameter_size,
    }))
    : (Array.isArray(data.data) ? data.data : []).map((m: any) => ({ name: String(m.id || '') }))
  const named = models.filter(m => m.name).sort((a, b) => a.name.localeCompare(b.name))
  if (!named.length) {
    return {
      status: 'empty', models: [], endpoint: base,
      message: adapter === 'ollama'
        ? 'Ollama is running but has no models installed. An operator can install one (for example `ollama pull qwen2.5:3b`), or type a model name below.'
        : 'The server is running but reports no models. Type the model name below.',
    }
  }
  return { status: 'ok', models: named, endpoint: base, message: `${named.length} model${named.length === 1 ? '' : 's'} installed.` }
}

export interface LlmProvider {
  id: string
  name: string
  kind: 'local' | 'hosted'
  /** How Semaje would connect: a server address, the local Claude Code CLI, or an API key. */
  connection: 'endpoint' | 'cli' | 'api-key'
  /** The adapter that serves it on this server, or null when this server cannot use it. */
  adapter: 'ollama' | 'llama-cpp' | 'claude-local' | null
  discovery: boolean
  privacy: string
  cost: string
  note?: string
}

const HOSTED_NOTE = 'Not available on this server. Semaje sends transcripts only to models you run yourself; a hosted connection needs an approved design (see docs/llm-providers.md).'

export const LLM_PROVIDERS: LlmProvider[] = [
  { id: 'ollama', name: 'Ollama', kind: 'local', connection: 'endpoint', adapter: 'ollama', discovery: true,
    privacy: 'Transcripts stay on the machine or network running Ollama.', cost: 'Free software; runs on your hardware.' },
  { id: 'openai-compatible-local', name: 'llama.cpp, LM Studio, vLLM or LocalAI', kind: 'local', connection: 'endpoint', adapter: 'llama-cpp', discovery: true,
    privacy: 'Transcripts stay on the machine or network running the server.', cost: 'Free software; runs on your hardware.',
    note: 'Any local server with an OpenAI-compatible /v1 API.' },
  { id: 'claude-local', name: 'Claude Code (local CLI)', kind: 'local', connection: 'cli', adapter: 'claude-local', discovery: false,
    privacy: 'Runs the claude command on the Semaje server. Claude Code itself sends the prompt to Anthropic under that install\'s account.',
    cost: 'Billed to the Claude account signed in on the server.', note: 'Only if an operator installed and signed in to Claude Code on the server.' },
  { id: 'openai', name: 'OpenAI', kind: 'hosted', connection: 'api-key', adapter: null, discovery: false,
    privacy: 'Transcripts would be sent to OpenAI.', cost: 'Paid per token.', note: HOSTED_NOTE },
  { id: 'anthropic', name: 'Anthropic API', kind: 'hosted', connection: 'api-key', adapter: null, discovery: false,
    privacy: 'Transcripts would be sent to Anthropic.', cost: 'Paid per token.', note: HOSTED_NOTE },
  { id: 'google', name: 'Google Gemini', kind: 'hosted', connection: 'api-key', adapter: null, discovery: false,
    privacy: 'Transcripts would be sent to Google.', cost: 'Paid per token (free tier with limits).', note: HOSTED_NOTE },
  { id: 'mistral', name: 'Mistral', kind: 'hosted', connection: 'api-key', adapter: null, discovery: false,
    privacy: 'Transcripts would be sent to Mistral.', cost: 'Paid per token.', note: HOSTED_NOTE },
  { id: 'azure-openai', name: 'Azure OpenAI', kind: 'hosted', connection: 'api-key', adapter: null, discovery: false,
    privacy: 'Transcripts would be sent to your Azure tenant.', cost: 'Paid per token through Azure.', note: HOSTED_NOTE },
  { id: 'openrouter', name: 'OpenRouter', kind: 'hosted', connection: 'api-key', adapter: null, discovery: false,
    privacy: 'Transcripts would be sent to OpenRouter and the model provider it routes to.', cost: 'Paid per token.', note: HOSTED_NOTE },
]
