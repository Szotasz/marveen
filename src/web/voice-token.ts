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

import { callLanguage, callLocale, VOICE_MAX_CALL_S, voiceCallInstructions, voiceCallTools, type VoiceCallContext } from './voice-call-script.js'

// The call script moved to voice-call-script.ts (shared with the Gemini adapter); these stay importable from here.
export { TEAM_ANSWER_PREFIX, VOICE_MAX_CALL_S, buildCallContext, type VoiceCallContext } from './voice-call-script.js'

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
  | 'voice_not_allowed' // the request named a voice that is not on its provider's list (or the provider has no choice)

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
  /** The voices the owner may choose from the app for this provider, the configured one first; null when the voice
   *  is not the app's to choose (GROMZOVOICEPROVIDER1207 5a, D2: ElevenLabs fixes it on the provider's agent). */
  voices?(setting: (key: string) => string): string[] | null
  /** `main`: the request is for the install's main agent's voice mode (the caller decides it from the agent's slug,
   *  never from anything the client sent besides that slug). `voice`: a voice already checked against `voices`.
   *  `savedVoice`: GVOICEELCHOICE1211, ElevenLabs only (see ElevenLabsSavedVoice). */
  mint(args: { key: string; agent: string; main: boolean; voice?: string; setting: (key: string) => string; fetch: VoiceFetch; call: VoiceCallContext; savedVoice?: ElevenLabsSavedVoice }): Promise<VoiceTokenGrant>
}

/** GVOICEELCHOICE1211: the owner's saved ElevenLabs voice for one call, checked against the provider's live list and
 *  the provider agent's override permission (voice-options-v2.ts elevenLabsSavedVoice). The voice when it may go into
 *  the grant, else undefined: the call then has the provider agent's own voice. Never throws. */
export type ElevenLabsSavedVoice = (args: { key: string; agentId: string; voice: string }) => Promise<string | undefined>

export const VOICE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
/** A voice as a request may name it (GROMZOVOICEPROVIDER1207 5a, card 38885): the union of the providers' voice name
 *  shapes. mxd and the app check the same rule; whether the voice is allowed is the provider's list's to say. */
export const VOICE_FIELD_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
/** The most voices one provider offers the app (Samu 38880, 2.; Dani 38891, 3.). */
export const VOICE_LIST_MAX = 50

/** A comma-separated voice list setting: every item trimmed and of the provider's voice shape, at most VOICE_LIST_MAX,
 *  no duplicates. null when any item is malformed or there are too many (the registry refuses such a value). */
export function parseVoiceList(raw: string, shape: RegExp): string[] | null {
  const text = raw.trim()
  if (text === '') return []
  const items = text.split(',').map((v) => v.trim())
  if (items.length > VOICE_LIST_MAX || items.some((v) => !shape.test(v))) return null
  if (new Set(items).size !== items.length) return null
  return items
}

/** The choosable voices of a provider whose voice is a setting: the configured voice first, then the list setting's
 *  other voices, at most VOICE_LIST_MAX in all; the configured voice is always on it (Samu 38880, 2.). An EMPTY list
 *  setting offers `defaults` (OPENAIVOICEDEFAULT1210); a list setting that does not parse offers the configured voice
 *  only. [] while no voice is configured. */
export function settingVoices(setting: (key: string) => string, voiceKey: string, listKey: string, shape: RegExp, defaults: readonly string[] = []): string[] {
  const configured = setting(voiceKey).trim()
  if (!shape.test(configured)) return []
  const raw = setting(listKey).trim()
  const listed = raw === '' ? defaults.filter((v) => shape.test(v)) : parseVoiceList(raw, shape) ?? []
  return [configured, ...listed.filter((v) => v !== configured)].slice(0, VOICE_LIST_MAX)
}

export interface VoiceTokenDeps {
  adapters: readonly VoiceProviderAdapter[]
  /** The effective value of a setting ('' when unset). */
  setting: (key: string) => string
  /** The vault: the secret under an id, or null. */
  secret: (id: string) => string | null
  fetch: VoiceFetch
  /** The call's context for the agent (its slug): absent, the slug is the name and the team is empty. */
  call?: (agent: string) => VoiceCallContext
  /** GVOICEELCHOICE1211: the saved ElevenLabs voice's check; absent, no saved voice goes into a grant. */
  savedVoice?: ElevenLabsSavedVoice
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
export async function issueVoiceToken(req: { agent: string; main?: boolean; provider?: string; voice?: string; language?: string }, deps: VoiceTokenDeps): Promise<VoiceTokenGrant> {
  const id = pickVoiceProvider(req.provider, deps)
  const adapter = deps.adapters.find((a) => a.id === id)
  if (!adapter) throw new VoiceTokenError('provider_not_enabled')
  // A named voice is checked against THIS provider's list (Dani 38891): another provider's voice, a provider without
  // a choice and a voice off the list are all refused; it never falls back to the configured voice silently.
  if (req.voice !== undefined) {
    const allowed = adapter.voices?.(deps.setting) ?? null
    if (allowed === null || !VOICE_FIELD_RE.test(req.voice) || !allowed.includes(req.voice)) throw new VoiceTokenError('voice_not_allowed')
  }
  const key = (deps.secret(adapter.secretId(deps.setting)) ?? '').trim()
  if (key === '') throw new VoiceTokenError('no_key')
  let grant: VoiceTokenGrant
  try {
    // Without a context (no caller passes none today but a test), the host zone: the live wiring passes APP_TZ.
    const base: VoiceCallContext = deps.call
      ? deps.call(req.agent)
      : { agentName: req.agent, team: [], nowMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    // GROMZOVOICELANG1208: the language the owner picked in the app, else the install's.
    const call: VoiceCallContext = {
      ...base,
      language: callLanguage(req.language, deps.setting('DASHBOARD_LANG')),
      ...(req.language === undefined ? {} : { appLanguage: req.language }),
    }
    grant = await adapter.mint({ key, agent: req.agent, main: req.main === true, ...(req.voice === undefined ? {} : { voice: req.voice }), setting: deps.setting, fetch: deps.fetch, call, ...(deps.savedVoice === undefined ? {} : { savedVoice: deps.savedVoice }) })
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
//
// THE VOICE (GVOICEELCHOICE1211, owner decision 2026-12-11, contract on the card, 42471, 42477, 42479): the owner may
// save one voice for both provider agents (VOICE_LIVE_ELEVENLABS_VOICE, written only by the settings save). A request
// still cannot name one (voices() stays null: voice_not_allowed). The saved voice goes into connect.voice_id only when
// it is on the live list AND the provider agent this token is for allows the tts.voice_id override; the check runs
// alongside the token request, and anything else gives the agent's own voice, never a failed call.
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
export const ELEVENLABS_AGENT_ID_RE = /^agent_[A-Za-z0-9]{8,64}$/
/** GVOICEELCHOICE1211: the saved voice's setting. */
export const ELEVENLABS_VOICE_SETTING = 'VOICE_LIVE_ELEVENLABS_VOICE'

/** The provider agent a token is for: the main one only for the main agent's voice mode, when it is set. */
export function elevenLabsAgentId(setting: (key: string) => string, main: boolean): string {
  const mainId = setting('VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID').trim()
  return main && mainId !== '' ? mainId : setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()
}

export const elevenLabsVoice: VoiceProviderAdapter = {
  id: 'elevenlabs',
  configured: (setting) => ELEVENLABS_AGENT_ID_RE.test(setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()),
  secretId: (setting) => setting('VOICE_LIVE_ELEVENLABS_VAULT_ID').trim(),
  // A token request never names an ElevenLabs voice: the voice is the saved setting's (see above).
  voices: () => null,
  async mint({ key, main, setting, fetch, savedVoice }) {
    const agentId = elevenLabsAgentId(setting, main)
    if (!ELEVENLABS_AGENT_ID_RE.test(agentId)) throw new VoiceTokenError('provider_not_enabled')
    // Started before the token request, so it does not eat the token's lifetime (Dani 42470), and only with a saved voice.
    const saved = setting(ELEVENLABS_VOICE_SETTING).trim()
    const voiceCheck = savedVoice !== undefined && saved !== '' ? savedVoice({ key, agentId, voice: saved }) : undefined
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
    const voiceId = voiceCheck === undefined ? undefined : await voiceCheck
    return {
      provider: 'elevenlabs', token: b.token, ...(expiresInS === undefined ? {} : { expiresInS }),
      connect: { conversation_id: b.conversation_id, ...(voiceId === undefined ? {} : { voice_id: voiceId }) },
    }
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
// NO model name is written here (Samu 38721): the models come from the owner's key, live. The model, the voice and
// the transcription model come from the owner-gated settings below, and the adapter is not configured until all of
// them are set. The one exception is the default voice list below (owner request, 2026-12-10).
/** A model name as the settings take it. */
export const OPENAI_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** A built-in voice name as the settings take it. */
export const OPENAI_VOICE_RE = /^[a-z][a-z0-9_-]{0,31}$/
/** OpenAI's built-in Realtime voices, the choosable list while VOICE_LIVE_OPENAI_VOICES is empty (OPENAIVOICEDEFAULT1210:
 *  owner request on 2026-12-10, Marveen 93999; it replaces the "no voice name in the code" rule of
 *  GROMZOVOICEPROVIDER1207 5a for this list only). OpenAI has NO voice list call, so this is the provider's
 *  documentation, not a measurement: https://developers.openai.com/api/docs/guides/realtime-conversations, read on
 *  2026-12-10. Whether the chosen model takes every one of them shows only when a call starts. A non-empty setting
 *  replaces this list. */
export const OPENAI_DEFAULT_VOICES: readonly string[] = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']

/** The OpenAI voices the app may choose: the configured voice first, then the list setting, or the documented list
 *  while that setting is empty. The ONE source for the app's list, the save and the token issuer, so the picker never
 *  offers a voice that the save or the issuer refuses. [] while no voice is configured. */
export function openAiVoices(setting: (key: string) => string): string[] {
  return settingVoices(setting, 'VOICE_LIVE_OPENAI_VOICE', 'VOICE_LIVE_OPENAI_VOICES', OPENAI_VOICE_RE, OPENAI_DEFAULT_VOICES)
}
/** How long the client secret may START a session (Dani 38703, 2b). */
export const OPENAI_SECRET_TTL_S = 60

/** The shared tools in this provider's shape. */
export function openAiTools(main: boolean): Array<Record<string, unknown>> {
  return voiceCallTools(main).map((t) => ({ type: 'function', ...t }))
}

/** The owner's choices for the session, from the owner-gated settings. */
export interface OpenAiSessionSettings { model: string; voice: string; transcribeModel: string }

/** The session settings, or null while the model, the voice or the transcription model is missing or malformed.
 *  The transcription is required (Samu 38745): the app lets a new task out after a team answer only on the owner's
 *  transcribed words, so without it the call could pass one task and no more. */
export function openAiSessionSettings(setting: (key: string) => string): OpenAiSessionSettings | null {
  const model = setting('VOICE_LIVE_OPENAI_MODEL').trim()
  const voice = setting('VOICE_LIVE_OPENAI_VOICE').trim()
  const transcribeModel = setting('VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL').trim()
  if (!OPENAI_MODEL_RE.test(model) || !OPENAI_VOICE_RE.test(voice) || !OPENAI_MODEL_RE.test(transcribeModel)) return null
  return { model, voice, transcribeModel }
}

/** The languages this module names to OpenAI's transcription (ISO-639-1). Measured on the provider on 2026-12-09
 *  (GROMZOVOICEIOSADAPT1208): "hu" came back in the session, and an unknown code made the whole request a 400. */
export const OPENAI_TRANSCRIPTION_LANGUAGES: readonly string[] = ['hu', 'en']

/** The app's language for the transcription, or undefined when the app sent none or it is not on the list: then the
 *  field is left out and the call still starts, with the language detected by the provider. */
export function openAiTranscriptionLanguage(language: string | undefined): string | undefined {
  return language !== undefined && OPENAI_TRANSCRIPTION_LANGUAGES.includes(language) ? language : undefined
}

/** The secret's request body: everything the session may do is fixed here. */
export function openAiSecretRequest(main: boolean, call: VoiceCallContext, chosen: OpenAiSessionSettings): Record<string, unknown> {
  // The app's language (the instructions speak it too): without it the owner's first words came back in other scripts.
  // An app that sends none gets the session as before, with no transcription language.
  const language = openAiTranscriptionLanguage(call.appLanguage)
  return {
    expires_after: { anchor: 'created_at', seconds: OPENAI_SECRET_TTL_S },
    session: {
      type: 'realtime',
      model: chosen.model,
      instructions: voiceCallInstructions(call),
      output_modalities: ['audio'],
      tools: openAiTools(main),
      tool_choice: 'auto',
      audio: {
        input: {
          transcription: { model: chosen.transcribeModel, ...(language === undefined ? {} : { language }) },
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
  // The vault id, the model, the voice and the transcription model (Samu 38721, 38745); the rest is this module's.
  configured: (setting) => VAULT_ID_RE.test(setting('VOICE_LIVE_OPENAI_VAULT_ID').trim()) && openAiSessionSettings(setting) !== null,
  secretId: (setting) => setting('VOICE_LIVE_OPENAI_VAULT_ID').trim(),
  voices: (setting) => openAiVoices(setting),
  async mint({ key, main, voice, setting, fetch, call }) {
    const configured = openAiSessionSettings(setting)
    if (configured === null) throw new VoiceTokenError('provider_not_enabled')
    // The owner's choice from the app (checked by the issuer against the list) goes into the secret's session.
    const chosen = voice === undefined ? configured : { ...configured, voice }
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

// ---------------------------------------------------------------------------------------------------------------
// Gemini Live (GROMZOVOICEGEMINI1207). A READING of the public documentation on 2026-12-07 (aistudio.google.com:
// api-reference/generate-content/create-token, docs/live-api/ephemeral-tokens, api-reference/live,
// docs/live-api/session-management, docs/live-api/capabilities; read through the fleet's quarantine reader, which
// returns a summary, not the page bytes). NO call to the provider was made for this code, and no key was used:
//   POST /v1beta/auth_tokens  with the key in `x-goog-api-key`  ->  200 { name, ... }   (`name` is the token)
// The client opens the constrained Live method with the token (`access_token`, or `Authorization: Token ...`).
//
// THE SESSION CONFIG IS FIXED IN THE TOKEN, never by the app: the request carries the whole
// `bidiGenerateContentSetup` and no `fieldMask`. Read: with an empty field mask and a setup in the token, "the setup
// comes entirely from the token request, and the connection's setup is ignored". The page does not say what an
// omitted mask means; in proto3 JSON an omitted FieldMask is the empty one (an inference, marked as such).
//
// THE SAME CALL as the OpenAI adapter: the same instructions, tools and call ceiling, from voice-call-script.ts
// (voiceCallInstructions / voiceCallTools / VOICE_MAX_CALL_S); this adapter only puts them into its own shape.
//
// WHAT THIS PROVIDER NEEDS BESIDES: the documented limits are 15 minutes for an audio-only session without context
// compression and about 10 minutes per connection. So the setup asks for context window compression (a session
// then has no length limit) and session resumption (the app reconnects with the handle); the token stays usable for
// resuming until the call ceiling (`expireTime`), while a NEW session may start with it only in the first
// GEMINI_NEW_SESSION_S seconds (`newSessionExpireTime`), and only once (`uses`; resuming is documented not to count).
// The owner's words are always transcribed (no model is named for it here: the setting is an empty object).
// ---------------------------------------------------------------------------------------------------------------

export const GEMINI_API = 'https://generativelanguage.googleapis.com'
export const GEMINI_KEY_HEADER = 'x-goog-api-key'
// NO model or voice name is written here: they come from the owner-gated settings, as for OpenAI.
/** A model name as the settings take it, without the `models/` prefix. */
export const GEMINI_MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/
/** A built-in voice name as the settings take it (the documentation spells them capitalised). */
export const GEMINI_VOICE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
/** How long the token may START a session, as the OpenAI secret. */
export const GEMINI_NEW_SESSION_S = 60

/** The owner's choices for the session, from the owner-gated settings. */
export interface GeminiSessionSettings { model: string; voice: string }

/** The session settings, or null while the model or the voice is missing or malformed. */
export function geminiSessionSettings(setting: (key: string) => string): GeminiSessionSettings | null {
  const model = setting('VOICE_LIVE_GEMINI_MODEL').trim()
  const voice = setting('VOICE_LIVE_GEMINI_VOICE').trim()
  return GEMINI_MODEL_RE.test(model) && GEMINI_VOICE_RE.test(voice) ? { model, voice } : null
}

/** The shared tools in this provider's shape: one function declaration each, its parameters as JSON Schema. */
export function geminiFunctionDeclarations(main: boolean): Array<Record<string, unknown>> {
  return voiceCallTools(main).map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters }))
}

/** The model as the setup names it. ONE source for the setup locked in the token and for the grant's `connect.model`:
 *  the app sends it in its first message (Samu 38829, decision B), so the app holds no model name of its own. */
export function geminiSetupModel(chosen: GeminiSessionSettings): string {
  return `models/${chosen.model}`
}

/** The token's request body: everything the session may do is fixed here. */
export function geminiTokenRequest(main: boolean, call: VoiceCallContext, chosen: GeminiSessionSettings): Record<string, unknown> {
  const at = (s: number) => new Date(call.nowMs + s * 1000).toISOString()
  return {
    uses: 1,
    expireTime: at(VOICE_MAX_CALL_S),
    newSessionExpireTime: at(GEMINI_NEW_SESSION_S),
    bidiGenerateContentSetup: {
      model: geminiSetupModel(chosen),
      generationConfig: {
        responseModalities: ['AUDIO'],
        // GROMZOVOICELANG1208: without languageCode a prebuilt voice is conditioned to en-US (the Live API's
        // capabilities page, read through the quarantine reader on the card).
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: chosen.voice } }, ...(call.language === undefined ? {} : { languageCode: callLocale(call.language) }) },
      },
      systemInstruction: { parts: [{ text: voiceCallInstructions(call) }] },
      tools: [{ functionDeclarations: geminiFunctionDeclarations(main) }],
      // The provider's own activity detection, the end of speech at low sensitivity: as OpenAI's low eagerness, it
      // waits longer for the owner to finish. No proactive audio is set: the field errors on some models.
      realtimeInputConfig: { automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_LOW' } },
      // The owner's speech is recognised in the call's language (a hint; without it detection is automatic, and
      // Hungarian speech came back transcribed as English).
      inputAudioTranscription: call.language === undefined ? {} : { languageCodes: [callLocale(call.language)] },
      outputAudioTranscription: {},
      sessionResumption: {},
      contextWindowCompression: { slidingWindow: {} },
    },
  }
}

/** Whole seconds until an RFC 3339 time, or undefined when it is not one or not ahead. */
function secondsUntil(t: unknown, nowMs: number): number | undefined {
  if (typeof t !== 'string') return undefined
  const ms = Date.parse(t)
  if (!Number.isFinite(ms)) return undefined
  const left = Math.floor((ms - nowMs) / 1000)
  return left > 0 ? left : undefined
}

export const geminiLiveVoice: VoiceProviderAdapter = {
  id: 'gemini',
  // The vault id, the model and the voice; the rest of the session config is this module's.
  configured: (setting) => VAULT_ID_RE.test(setting('VOICE_LIVE_GEMINI_VAULT_ID').trim()) && geminiSessionSettings(setting) !== null,
  secretId: (setting) => setting('VOICE_LIVE_GEMINI_VAULT_ID').trim(),
  voices: (setting) => settingVoices(setting, 'VOICE_LIVE_GEMINI_VOICE', 'VOICE_LIVE_GEMINI_VOICES', GEMINI_VOICE_RE),
  async mint({ key, main, voice, setting, fetch, call }) {
    const configured = geminiSessionSettings(setting)
    if (configured === null) throw new VoiceTokenError('provider_not_enabled')
    // The owner's choice from the app (checked by the issuer against the list) goes into the token's setup.
    const chosen = voice === undefined ? configured : { ...configured, voice }
    let res: { status: number; json: () => Promise<unknown> }
    try {
      res = await fetch(`${GEMINI_API}/v1beta/auth_tokens`, {
        method: 'POST',
        headers: { [GEMINI_KEY_HEADER]: key, 'Content-Type': 'application/json' },
        body: JSON.stringify(geminiTokenRequest(main, call, chosen)),
      })
    } catch {
      throw new VoiceTokenError('provider_unreachable')
    }
    if (res.status !== 200) throw new VoiceTokenError('provider_refused')
    let body: unknown
    try { body = await res.json() } catch { throw new VoiceTokenError('provider_bad_reply') }
    const b = body as { name?: unknown; newSessionExpireTime?: unknown } | null
    if (!b || typeof b.name !== 'string' || b.name === '') throw new VoiceTokenError('provider_bad_reply')
    // The start window as the reply states it; the reference documents only `name`, so without it the grant has none.
    const left = secondsUntil(b.newSessionExpireTime, call.nowMs)
    // connect.model: not a secret, the same value the token's setup locks (the app's first message names it).
    return { provider: 'gemini', token: b.name, ...(left !== undefined ? { expiresInS: left } : {}), connect: { max_call_s: String(VOICE_MAX_CALL_S), model: geminiSetupModel(chosen) } }
  },
}

/** Every provider this build knows, in the order the app's selector shows them. */
export const VOICE_PROVIDER_ADAPTERS: readonly VoiceProviderAdapter[] = [elevenLabsVoice, openAiVoice, geminiLiveVoice]
