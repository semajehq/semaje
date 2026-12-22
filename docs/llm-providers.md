# AI providers for enrichment

Enrichment covers summaries, decisions, action items and Ask. It sends **transcript text** to a
language model; audio never goes to it. **Settings → Local AI** lists every provider and says whether
this server can use it.

## What works today

| Provider | Connection | Model list | Where transcripts go | Cost |
|---|---|---|---|---|
| Ollama | Server address (`OLLAMA_URL` or the Settings page) | Yes, read from `/api/tags` | The machine running Ollama | Your hardware |
| llama.cpp, LM Studio, vLLM, LocalAI | Server address with an OpenAI-compatible `/v1` API | Yes, read from `/v1/models` | The machine running the server | Your hardware |
| Claude Code (local CLI) | The `claude` command on the Semaje server | No: Claude Code picks the model | Anthropic, under the account signed in to that install | That account's plan |

Addresses must be localhost, a private network or a compose service name. The API refuses anything
else (`isLocalEndpoint`). Discovery lists installed models and never pulls or downloads one. When
discovery finds nothing, or can't reach the address, the page says so, and you can still type a model
name by hand.

## Hosted providers (OpenAI, Anthropic API, Gemini, Mistral, Azure OpenAI, OpenRouter)

These appear in the list marked **Not available on this server**. Semaje is local-first by design:
`services/llm/contract.md` registers no hosted adapter, and a gate test enforces that. Adding one is a
product decision about where customer transcripts go, so it needs explicit approval first.

### Design for when hosted providers are approved

The design is written down so that approval leads straight to a reviewed implementation:

1. **Opt-in per workspace, off by default.** An owner enables a hosted provider in Settings. The page
   names the provider, says that transcript text will leave the server, and links to that provider's
   data-retention terms. `STRICT_LOCAL_MODE=true` keeps every hosted provider off and unchangeable.
2. **Keys stay on the server and are never sent back to the browser.**
   - The key is sent once over TLS, encrypted with AES-256-GCM under a server key (`LLM_KEY_ENCRYPTION_KEY`,
     held in the host secret store), and saved in `org_settings`.
   - The API returns only `last4` and `createdAt`. Replacing a key overwrites it, and deleting it removes the ciphertext.
   - Keys never appear in logs, audit metadata, exports, backups' plain-text config, or error messages.
3. **Least privilege.** Use project-scoped or restricted keys where the provider supports them. Audit
   events (`llm_key.set`, `llm_key.deleted`, `llm.hosted_call`) record who, when, which provider, and
   the characters sent. They never record the content.
4. **Cost controls.** A per-workspace monthly token or character cap, checked before each call. Usage is shown
   next to the provider, and the provider's price list is linked rather than copied, because prices change.
5. **Truthful states.** "Key saved, not tested", "Tested OK at …", "Rejected by provider (401)" and
   "Over this month's cap" are distinct, and each test result is tied to the route that was tested.

Until that approval, the API has no endpoint that accepts a hosted-provider key. The Settings page has
no key field, so a key can't be typed in and silently ignored.
