// VOICES2-1204 (step B): the install's short-lived token issuer for the app's live voice mode.
//
// The owner's paired device asks through marveen-mxd; this module turns that request into a short-lived provider
// token made from the provider key in the vault. The provider is SELECTABLE: every provider is one adapter behind
// one interface, and the install's settings say which ones are live and which is the default.
//
// THE KEY AND THE TOKEN. In this module:
//   - the vault key is read only at the moment of a mint, handed to the adapter, and never returned, logged, put in
//     an error or stored; an adapter result that contains the key is refused (it is never what a client may get);
//   - the token is never logged and never put in an error or in the action log;
//   - every failure is a fixed code, never provider bytes.

/** What the app needs to open one live session. */
export interface VoiceTokenGrant {
  provider: string
  token: string
  /** Seconds the token may still be used to START a session, when the provider says so. */
  expiresInS?: number
  /** Non-secret connection facts the client needs (a session id, a region host). Strings only. */
  connect: Record<string, string>
}

export type VoiceTokenFailure =
  | 'voice_off' // no provider is live on this install
  | 'provider_not_enabled' // the named provider is not live here
  | 'no_key' // the provider has no key in the vault
  | 'provider_refused' // the provider answered with an error
  | 'provider_unreachable'
  | 'provider_bad_reply' // not the documented shape, or it carried the key

export class VoiceTokenError extends Error {
  readonly code: VoiceTokenFailure
  constructor(code: VoiceTokenFailure) {
    super(`voice token: ${code}`)
    this.name = 'VoiceTokenError'
    this.code = code
  }
}

/** One HTTP call as an adapter sees it: tests pass a fake, nothing here reaches the network on its own. */
export type VoiceFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  Promise<{ status: number; json: () => Promise<unknown> }>

/** One provider. `mint` throws a VoiceTokenError, never anything that carries provider bytes. */
export interface VoiceProviderAdapter {
  /** The name in settings, in the app's selector and in a request: [a-z0-9-]. */
  readonly id: string
  /** Whether the install has what this provider needs besides the key (an agent id, a model). */
  configured(setting: (key: string) => string): boolean
  /** The vault id of this provider's key, from the install's settings; '' when none is named. */
  secretId(setting: (key: string) => string): string
  /** `main`: the request is for the install's main agent's voice mode (the caller decides it from the agent's slug,
   *  never from anything the client sent besides that slug). */
  mint(args: { key: string; agent: string; main: boolean; setting: (key: string) => string; fetch: VoiceFetch; call: VoiceCallContext }): Promise<VoiceTokenGrant>
}

/** What the install knows about the call when it mints: for a provider whose session config the install builds
 *  (OpenAI), never anything the client sent besides the agent's slug. */
export interface VoiceCallContext {
  /** The called agent's display name. */
  agentName: string
  /** The display names of the install's agents, the main agent first. */
  team: string[]
  /** The moment of the mint, which is the start of the call. */
  nowMs: number
  /** The install's zone (APP_TZ): the start time in the instructions is told in it. */
  timeZone: string
}

export const VOICE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

export interface VoiceTokenDeps {
  adapters: readonly VoiceProviderAdapter[]
  /** The effective value of a setting ('' when unset). */
  setting: (key: string) => string
  /** The vault: the secret under an id, or null. */
  secret: (id: string) => string | null
  fetch: VoiceFetch
  /** The call's context for the agent (its slug): absent, the slug is the name and the team is empty. */
  call?: (agent: string) => VoiceCallContext
}

/** The providers that are live on this install: configured AND with a key in the vault. In adapter order. */
export function liveVoiceProviders(deps: Pick<VoiceTokenDeps, 'adapters' | 'setting' | 'secret'>): string[] {
  return deps.adapters.filter((a) => {
    if (!a.configured(deps.setting)) return false
    const id = a.secretId(deps.setting)
    return id !== '' && (deps.secret(id) ?? '').trim() !== ''
  }).map((a) => a.id)
}

/** The provider a request gets: the one it names when that one is live, else the install's default
 *  (VOICE_LIVE_PROVIDER) when live, else the first live one. A named provider that is not live is refused: the
 *  request never falls over to another provider's account without the owner having chosen it. */
export function pickVoiceProvider(requested: string | undefined, deps: Pick<VoiceTokenDeps, 'adapters' | 'setting' | 'secret'>): string {
  const live = liveVoiceProviders(deps)
  if (live.length === 0) throw new VoiceTokenError('voice_off')
  if (requested !== undefined && requested !== '') {
    if (!live.includes(requested)) throw new VoiceTokenError('provider_not_enabled')
    return requested
  }
  const def = deps.setting('VOICE_LIVE_PROVIDER').trim()
  return live.includes(def) ? def : live[0]
}

/** Mint one grant for one agent. The grant never contains the vault key. */
export async function issueVoiceToken(req: { agent: string; main?: boolean; provider?: string }, deps: VoiceTokenDeps): Promise<VoiceTokenGrant> {
  const id = pickVoiceProvider(req.provider, deps)
  const adapter = deps.adapters.find((a) => a.id === id)
  if (!adapter) throw new VoiceTokenError('provider_not_enabled')
  const key = (deps.secret(adapter.secretId(deps.setting)) ?? '').trim()
  if (key === '') throw new VoiceTokenError('no_key')
  let grant: VoiceTokenGrant
  try {
    // Without a context (no caller passes none today but a test), the host zone: the live wiring passes APP_TZ.
    const call: VoiceCallContext = deps.call
      ? deps.call(req.agent)
      : { agentName: req.agent, team: [], nowMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    grant = await adapter.mint({ key, agent: req.agent, main: req.main === true, setting: deps.setting, fetch: deps.fetch, call })
  } catch (err) {
    // Only this module's own codes leave; anything else (a network error with a URL in it) becomes one fixed code.
    throw err instanceof VoiceTokenError ? err : new VoiceTokenError('provider_unreachable')
  }
  if (!grantOk(grant, id, key)) throw new VoiceTokenError('provider_bad_reply')
  return grant
}

/** A grant a client may get: this provider's, a non-empty token, string-only connect facts, and the vault key
 *  nowhere in it (an adapter that hands the key back, whole or inside another value, is refused). */
function grantOk(g: VoiceTokenGrant, provider: string, key: string): boolean {
  if (!g || g.provider !== provider || typeof g.token !== 'string' || g.token === '') return false
  if (g.expiresInS !== undefined && !(Number.isInteger(g.expiresInS) && g.expiresInS > 0)) return false
  if (!g.connect || typeof g.connect !== 'object' || Array.isArray(g.connect)) return false
  const values = [g.token, ...Object.keys(g.connect), ...Object.values(g.connect)]
  return values.every((v) => typeof v === 'string' && !v.includes(key))
}

// ---------------------------------------------------------------------------------------------------------------
// ElevenLabs (the first adapter). From the public API reference as read on 2026-12-05, and measured the same day
// on the owner's own account (VOICES2-1204, card comment 38044; the main agent ran the calls):
//   GET /v1/convai/conversation/token?agent_id=...  with the key in `xi-api-key`  ->  200 { token, conversation_id }
// The token is a JWT; its `exp` was 900 s ahead and it has no `iat`. The grant's expiry is read from the token's
// own `exp` and left out when the token is not such a JWT: the client then learns it from the provider's refusal.
// Measured too: a client override of a field the agent does not allow closes the session (code 1008), so what
// the session may do is fixed by the agent on the provider's side, not by the client.
//
// TWO provider agents (Geri's proposal, VOICES2-1204 card): VOICE_LIVE_ELEVENLABS_AGENT_ID has the team-task tool
// only and serves every agent; VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID also has the propose-decision tool and is used
// ONLY for the main agent's voice mode. So a voice session of any other agent cannot propose a decision whatever
// the app does: the tool is not on the provider agent its token is for. Without the main one set, the main agent
// gets the team-task-only agent too (the safe direction).
// ---------------------------------------------------------------------------------------------------------------

/** Whole seconds until a JWT's own `exp`, or undefined when the text is not a JWT with a numeric `exp` still ahead.
 *  The token is NOT verified here (the provider signs it for itself): this only tells the client how long it has. */
export function jwtSecondsLeft(token: string, nowMs: number): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown } | null
    const exp = claims && typeof claims.exp === 'number' && Number.isFinite(claims.exp) ? claims.exp : undefined
    if (exp === undefined) return undefined
    const left = Math.floor(exp - nowMs / 1000)
    return left > 0 ? left : undefined
  } catch {
    return undefined
  }
}

export const ELEVENLABS_API = 'https://api.elevenlabs.io'
export const ELEVENLABS_KEY_HEADER = 'xi-api-key'
/** An ElevenLabs agent id as the reference shows it (agent_...). */
const ELEVENLABS_AGENT_ID_RE = /^agent_[A-Za-z0-9]{8,64}$/

export const elevenLabsVoice: VoiceProviderAdapter = {
  id: 'elevenlabs',
  configured: (setting) => ELEVENLABS_AGENT_ID_RE.test(setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()),
  secretId: (setting) => setting('VOICE_LIVE_ELEVENLABS_VAULT_ID').trim(),
  async mint({ key, main, setting, fetch }) {
    const mainId = setting('VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID').trim()
    const agentId = main && mainId !== '' ? mainId : setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()
    if (!ELEVENLABS_AGENT_ID_RE.test(agentId)) throw new VoiceTokenError('provider_not_enabled')
    let res: { status: number; json: () => Promise<unknown> }
    try {
      res = await fetch(`${ELEVENLABS_API}/v1/convai/conversation/token?agent_id=${encodeURIComponent(agentId)}`,
        { method: 'GET', headers: { [ELEVENLABS_KEY_HEADER]: key } })
    } catch {
      throw new VoiceTokenError('provider_unreachable')
    }
    if (res.status !== 200) throw new VoiceTokenError('provider_refused')
    let body: unknown
    try { body = await res.json() } catch { throw new VoiceTokenError('provider_bad_reply') }
    const b = body as { token?: unknown; conversation_id?: unknown } | null
    if (!b || typeof b.token !== 'string' || b.token === '' || typeof b.conversation_id !== 'string' || b.conversation_id === '') {
      throw new VoiceTokenError('provider_bad_reply')
    }
    const expiresInS = jwtSecondsLeft(b.token, Date.now())
    return { provider: 'elevenlabs', token: b.token, ...(expiresInS === undefined ? {} : { expiresInS }), connect: { conversation_id: b.conversation_id } }
  },
}

// ---------------------------------------------------------------------------------------------------------------
// OpenAI Realtime (GROMZOVOICEPROVIDER1207, step 1). From the public API reference as read on 2026-12-07
// (developers.openai.com: reference/resources/realtime/subresources/client_secrets, guides/realtime-webrtc,
// guides/realtime-conversations, guides/realtime-vad); no call to the provider was made for this code:
//   POST /v1/realtime/client_secrets  with the key as a Bearer  ->  200 { value, expires_at, session }
// The client connects with `value` (WebRTC, POST /v1/realtime/calls). The secret only gates the START of a session.
//
// THE SESSION CONFIG IS BUILT HERE, never by the app (Dani 38703, 2b): model, instructions, tools, voice, the
// transcription and the turn detection go into the secret's session. The provider lets a client change most of it
// with session.update; the app never sends one (a later app PR pins the client events), and the tools the app runs
// are its own closed list whatever the session says.
//
// THE CALL CEILING (Dani 38703, 2c): the provider does not limit a call's length, so the grant carries
// `max_call_s` and the app hangs up there. One value today, the owner's (VOICEIDLECLOSE1207, 38680: 7200 s).
//
// THE TOOLS: team_task for every agent, propose_decision only for the main agent's voice mode (as on the
// ElevenLabs side, where the tool is on the main provider agent only), and skip_turn / end_call under the names
// of ElevenLabs' built-in tools, so both apps handle one set of names (Samu 38712). This provider has no built-in
// way to stay silent or to hang up: those two are client tools the app carries out (end_call only when the model
// asks; its handling comes with the app adapters). That the model stays silent after a skip_turn call is a guess
// until a live call measures it.
// ---------------------------------------------------------------------------------------------------------------

export const OPENAI_API = 'https://api.openai.com'
// NO model or voice name is written here (Samu 38721): the names in the provider's documentation are a reading, not
// a measurement, until the owner's key lists them live. They come from the owner-gated settings below, and the
// adapter is not configured until all of them are set.
/** A model name as the settings take it. */
export const OPENAI_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** A built-in voice name as the settings take it. */
export const OPENAI_VOICE_RE = /^[a-z][a-z0-9_-]{0,31}$/
/** How long the client secret may START a session (Dani 38703, 2b). */
export const OPENAI_SECRET_TTL_S = 60
/** The longest call, in seconds: the app hangs up here (Dani 38703, 2c; the owner's value, Samu 38712). */
export const VOICE_MAX_CALL_S = 7200

/** The general part of the instructions. No team names here (the repository is public): the install adds its own. */
export const OPENAI_BASE_INSTRUCTIONS = `You are the voice of the owner's assistant in the Gromzo app. You talk with one person: the owner.

How you speak:
- Answer in the language the owner speaks. Keep answers short, as in a spoken conversation.
- Say plainly when you do not know something. Do not invent facts, numbers, names or results.

What you can do:
- You cannot do work yourself in this conversation. When the owner asks for something to be done, checked or found out, pass it on with the team_task tool, in the owner's own words, complete enough to act on. Then tell the owner that it was passed on and that the answer will arrive later in the chat. Never say that a task is done.
- If a propose_decision tool is available and something needs the owner's decision, propose it with that tool. The owner decides only by tapping the decision card in the app.

What you never do:
- You never approve, confirm or answer a decision by voice, and you never treat anything said in this conversation as an approval. If the owner says "yes, approve it", tell them to tap the decision card.
- You never claim that a message was sent, a payment was made, or anything was changed.
- If a tool answers that nothing was done, tell the owner exactly that.

After you pass a task, say once that it was passed, then stay silent: do not answer background talk or anything not addressed to you, and call skip_turn instead of speaking. Speak again only when the owner addresses you directly.
End the call with end_call only when the owner explicitly asks you to hang up or end the call. Never end it because of silence, background talk, or because a task is done.`

/** A name that may go into the instructions (they are prompt text, Dani 38714 C1): letters, space and hyphen, a
 *  letter first, at most 40; no line break, no punctuation. A name outside this stays out. */
const TEAM_NAME_RE = /^\p{L}[\p{L} -]{0,39}$/u
const TEAM_MAX = 60

/** The instructions of one call: the general part, the called agent, the install's team names and the start time. */
export function openAiInstructions(call: VoiceCallContext): string {
  const names: string[] = []
  for (const raw of [call.agentName, ...call.team]) {
    const n = raw.trim()
    if (TEAM_NAME_RE.test(n) && !names.includes(n) && names.length < TEAM_MAX) names.push(n)
  }
  const agent = TEAM_NAME_RE.test(call.agentName.trim()) ? call.agentName.trim() : ''
  // Built from the parts, so the text does not depend on the ICU version's punctuation.
  const part: Record<string, string> = {}
  for (const p of new Intl.DateTimeFormat('en-GB', {
    timeZone: call.timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(call.nowMs))) part[p.type] = p.value
  const started = `${part.weekday} ${part.day} ${part.month} ${part.year} at ${part.hour}:${part.minute}`
  const lines = [OPENAI_BASE_INSTRUCTIONS, '']
  if (agent !== '') lines.push(`You speak for the agent ${agent}; the owner's tasks go to ${agent}.`)
  if (names.length > 0) lines.push(`Team names, spelled exactly: ${names.join(', ')}. Use these spellings in every team_task.`)
  lines.push(`This call started on ${started} (${call.timeZone} time). This is the start of the call, not the current time: it does not advance during the call.`)
  return lines.join('\n')
}

const noArgs = { type: 'object', properties: {}, additionalProperties: false }

/** The session's tools: the two the app knows today, the main agent's decision tool, and the two call-control tools. */
export function openAiTools(main: boolean): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = [
    {
      type: 'function',
      name: 'team_task',
      description: 'Pass a task to the team, in the owner\'s own words, complete enough to act on.',
      parameters: { type: 'object', properties: { task: { type: 'string', description: 'The task, in the owner\'s own words.' } }, required: ['task'], additionalProperties: false },
    },
  ]
  if (main) {
    tools.push({
      type: 'function',
      name: 'propose_decision',
      description: 'Propose a decision to the owner. The owner decides only by tapping the decision card in the app.',
      parameters: { type: 'object', properties: { title: { type: 'string' }, details: { type: 'string' } }, required: ['title'], additionalProperties: false },
    })
  }
  tools.push(
    { type: 'function', name: 'skip_turn', description: 'Stay silent this turn: call this instead of speaking when the speech was not addressed to you.', parameters: noArgs },
    { type: 'function', name: 'end_call', description: 'End the call. Only when the owner explicitly asks you to hang up or end the call.', parameters: noArgs },
  )
  return tools
}

/** The owner's choices for the session, from the owner-gated settings. */
export interface OpenAiSessionSettings { model: string; voice: string; transcribeModel: string }

/** The session settings, or null while the model or the voice is missing or malformed. The transcription model is
 *  optional: without it the session runs, only the owner's words are not transcribed. */
export function openAiSessionSettings(setting: (key: string) => string): OpenAiSessionSettings | null {
  const model = setting('VOICE_LIVE_OPENAI_MODEL').trim()
  const voice = setting('VOICE_LIVE_OPENAI_VOICE').trim()
  const transcribeModel = setting('VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL').trim()
  if (!OPENAI_MODEL_RE.test(model) || !OPENAI_VOICE_RE.test(voice)) return null
  if (transcribeModel !== '' && !OPENAI_MODEL_RE.test(transcribeModel)) return null
  return { model, voice, transcribeModel }
}

/** The secret's request body: everything the session may do is fixed here. */
export function openAiSecretRequest(main: boolean, call: VoiceCallContext, chosen: OpenAiSessionSettings): Record<string, unknown> {
  return {
    expires_after: { anchor: 'created_at', seconds: OPENAI_SECRET_TTL_S },
    session: {
      type: 'realtime',
      model: chosen.model,
      instructions: openAiInstructions(call),
      output_modalities: ['audio'],
      tools: openAiTools(main),
      tool_choice: 'auto',
      audio: {
        input: {
          ...(chosen.transcribeModel !== '' ? { transcription: { model: chosen.transcribeModel } } : {}),
          // Semantic turn detection, eager low: it waits longer for the owner to finish. No idle timeout: that one
          // would make the model speak on its own after a silence.
          turn_detection: { type: 'semantic_vad', eagerness: 'low', create_response: true, interrupt_response: true },
        },
        output: { voice: chosen.voice },
      },
    },
  }
}

/** A vault entry id as the settings take it. */
const VAULT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/

export const openAiVoice: VoiceProviderAdapter = {
  id: 'openai',
  // The vault id, the model and the voice (Samu 38721); the rest of the session config is this module's.
  configured: (setting) => VAULT_ID_RE.test(setting('VOICE_LIVE_OPENAI_VAULT_ID').trim()) && openAiSessionSettings(setting) !== null,
  secretId: (setting) => setting('VOICE_LIVE_OPENAI_VAULT_ID').trim(),
  async mint({ key, main, setting, fetch, call }) {
    const chosen = openAiSessionSettings(setting)
    if (chosen === null) throw new VoiceTokenError('provider_not_enabled')
    let res: { status: number; json: () => Promise<unknown> }
    try {
      res = await fetch(`${OPENAI_API}/v1/realtime/client_secrets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(openAiSecretRequest(main, call, chosen)),
      })
    } catch {
      throw new VoiceTokenError('provider_unreachable')
    }
    if (res.status !== 200) throw new VoiceTokenError('provider_refused')
    let body: unknown
    try { body = await res.json() } catch { throw new VoiceTokenError('provider_bad_reply') }
    const b = body as { value?: unknown; expires_at?: unknown } | null
    if (!b || typeof b.value !== 'string' || b.value === '') throw new VoiceTokenError('provider_bad_reply')
    const left = typeof b.expires_at === 'number' && Number.isFinite(b.expires_at) ? Math.floor(b.expires_at - call.nowMs / 1000) : 0
    return { provider: 'openai', token: b.value, ...(left > 0 ? { expiresInS: left } : {}), connect: { max_call_s: String(VOICE_MAX_CALL_S) } }
  },
}

/** Every provider this build knows, in the order the app's selector shows them. */
export const VOICE_PROVIDER_ADAPTERS: readonly VoiceProviderAdapter[] = [elevenLabsVoice, openAiVoice]
