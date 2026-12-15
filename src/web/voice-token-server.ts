// VOICES2-1204 (step B): the install's side of the live voice token path.
//
// marveen-mxd admits the owner device's token request and holds it; this loop takes it over dash.sock
// (`voice_request_wait`), mints the token (voice-token.ts) and hands it back (`voice_token_put`); mxd sends it to the
// device that asked. A request this side cannot serve is answered with a fixed refusal code, so the app is not left
// waiting.
//
// THE TOKEN: it goes from the provider's reply into the one `voice_token_put` call and nowhere else. It is not
// logged, not stored, not put in an error and not in the action log (the row names the agent and the provider only).

import { logger } from '../logger.js'
import { MxdDashError, type MxdDashCall, type MxdDashReply } from './mxd-dash.js'
import { VOICE_FIELD_RE, VoiceTokenError, type VoiceTokenGrant } from './voice-token.js'
import { VOICE_LANGUAGES } from './voice-call-script.js'
import type { VoiceOptions } from './voice-options.js'
import { VOICE_LISTEN_ID_RE, VOICE_MODEL_ID_RE, queryOk, type VoiceOptionsV2, type VoiceOptionsV2Request } from './voice-options-v2.js'
import type { SaveAnswer, SettingsAsk } from './voice-settings-save.js'

/** mxd holds a `voice_request_wait` for 20 s (marveen-mxd voice_token.rs WAIT_S): the call's own limit is above it. */
export const VOICE_WAIT_TIMEOUT_MS = 30_000
/** The pause after a round that found mxd missing, too old for the verb, or the voice mode off. */
export const VOICE_BACKOFF_MS = 60_000
/** The pause after another connection was already waiting (a second dashboard, or a call still open at mxd). */
export const VOICE_BUSY_MS = 5_000

export type VoiceRound =
  | 'off' // no provider is live on this install: mxd is not asked
  | 'idle' // nothing came within the wait
  | 'granted'
  | 'listed' // an options request was answered with the voice list
  | 'saved' // a settings request was answered with what was saved (or that nothing changed)
  | 'refused' // the request was answered with a refusal code
  | 'not_delivered' // answered, but mxd could not send it to the device (or the request ran out meanwhile)
  | 'busy' // another connection is waiting
  | 'unsupported' // this mxd does not know the verb
  | 'mxd_down'
  | 'bad_reply'

export interface VoiceServeDeps {
  /** One dash.sock call; `timeoutMs` is the call's own limit. */
  call: (request: Parameters<MxdDashCall>[0], timeoutMs: number) => Promise<MxdDashReply>
  /** Whether any provider is live (configured, with a key in the vault). */
  enabled: () => boolean
  /** Mints a grant; throws a VoiceTokenError. `main` is decided HERE: mxd's flag AND the agent's slug. */
  issue: (req: { agent: string; main: boolean; provider?: string; voice?: string; language?: string }) => Promise<VoiceTokenGrant>
  /** The voice list for an options request (GROMZOVOICEPROVIDER1207 5a); throws a VoiceTokenError. */
  options: () => Promise<VoiceOptions>
  /** The version 2 list (GROMZOVOICEPICKER1208, contract v3 C); throws a VoiceTokenError. */
  optionsV2: (req: VoiceOptionsV2Request) => Promise<VoiceOptionsV2>
  /** A settings request's decision and write (GROMZOVOICEPICKER1208, voice-settings-save.ts); never throws. */
  save: (ask: SettingsAsk) => Promise<SaveAnswer>
  mainAgentId: string
  /** The action-log row of a delivered grant: the agent and the provider, never the token. */
  record: (agent: string, provider: string) => void
}

const REQUEST_ID_RE = /^[0-9a-f]{16}$/
const SLUG_RE = /^[a-z0-9_-]{1,50}$/
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

type VoiceRequest =
  | { kind: 'token'; id: string; agent: string; main: boolean; provider?: string; voice?: string; language?: string }
  | { kind: 'options'; id: string }
  | { kind: 'options'; id: string; v: 2; req: VoiceOptionsV2Request }
  | { kind: 'settings'; ask: SettingsAsk }

/** mxd's `request` object, checked: anything else is not served (and not answered: there is no id to answer).
 *  `kind` absent is a token request (an mxd from before step 5a sends no kind). */
function readRequest(v: unknown): VoiceRequest | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  if (typeof r.id !== 'string' || !REQUEST_ID_RE.test(r.id)) return null
  if (r.kind === 'options' && r.v === 2) return readOptionsV2(r.id, r)
  if (r.kind === 'options') return { kind: 'options', id: r.id }
  if (r.kind === 'settings') return readSettings(r.id, r)
  if (r.kind !== undefined && r.kind !== null && r.kind !== 'token') return null
  if (typeof r.agent !== 'string' || !SLUG_RE.test(r.agent)) return null
  // mxd's own word on whether this agent is ITS main agent: anything but `true` is no.
  const main = r.main === true
  let provider: string | undefined
  if (r.provider !== undefined && r.provider !== null) {
    if (typeof r.provider !== 'string' || !PROVIDER_RE.test(r.provider)) return null
    provider = r.provider
  }
  let voice: string | undefined
  if (r.voice !== undefined && r.voice !== null) {
    if (typeof r.voice !== 'string' || !VOICE_FIELD_RE.test(r.voice)) return null
    voice = r.voice
  }
  // GROMZOVOICELANG1208: the language the owner picked in the app, of the closed list; absent, the install's.
  let language: string | undefined
  if (r.language !== undefined && r.language !== null) {
    if (typeof r.language !== 'string' || !(VOICE_LANGUAGES as readonly string[]).includes(r.language)) return null
    language = r.language
  }
  return { kind: 'token', id: r.id, agent: r.agent, main, ...(provider === undefined ? {} : { provider }), ...(voice === undefined ? {} : { voice }), ...(language === undefined ? {} : { language }) }
}

/** GROMZOVOICEPICKER1208 (contract v3 B): a version 2 list request, each field in mxd's own shape (provider, model,
 *  query; none required). One out of shape is not served: mxd lets none through, so it would be a broken mxd. */
function readOptionsV2(id: string, r: Record<string, unknown>): VoiceRequest | null {
  const req: VoiceOptionsV2Request = {}
  const field = (k: 'provider' | 'model' | 'query', ok: (s: string) => boolean): boolean => {
    const x = r[k]
    if (x === undefined || x === null) return true
    if (typeof x !== 'string' || !ok(x)) return false
    req[k] = x
    return true
  }
  if (!field('provider', (s) => PROVIDER_RE.test(s)) || !field('model', (s) => VOICE_MODEL_ID_RE.test(s)) || !field('query', queryOk)) return null
  // GVOICEELCHOICE1211 (contract 42479 D0): mxd passes an app's v3 list request on as v 2 with this flag, so a
  // dashboard from before it still answers a v 2 list. Only exactly true counts.
  if (r.elevenlabs_voice === true) req.elevenlabsVoice = true
  return { kind: 'options', id, v: 2, req }
}

/** mxd's device id for a settings request (marveen-mxd voice_token.rs device_ok). */
const DEVICE_RE = /^[A-Za-z0-9_-]{1,64}$/
/** The one provider with a transcription model to choose (marveen-mxd voice_token.rs TRANSCRIBE_PROVIDER). */
const TRANSCRIBE_PROVIDER = 'openai'

/** GROMZOVOICEPICKER1208 (contract v3 B, v3.1): a settings request, every field in mxd's own shape; `transcribe` only
 *  for OpenAI (Dani 40059 (2)). One out of shape is not served, so nothing is written: mxd lets none through. */
function readSettings(id: string, r: Record<string, unknown>): VoiceRequest | null {
  const str = (x: unknown, re: RegExp): x is string => typeof x === 'string' && re.test(x)
  // GVOICEELCHOICE1211 (contract 42479 D1): ElevenLabs has no model, so its request has no model key and no
  // transcribe; its voice is in mxd's ElevenLabs shape. One with a model is refused (Dani 42470 c).
  if (r.provider === 'elevenlabs') {
    if (r.v !== 1 || !str(r.device, DEVICE_RE) || 'model' in r || 'transcribe' in r || !str(r.voice, VOICE_LISTEN_ID_RE)) return null
    return { kind: 'settings', ask: { id, device: r.device, provider: r.provider, voice: r.voice } }
  }
  if (r.v !== 1 || !str(r.device, DEVICE_RE) || !str(r.provider, PROVIDER_RE) || !str(r.model, VOICE_MODEL_ID_RE) || !str(r.voice, VOICE_FIELD_RE)) return null
  const ask: SettingsAsk = { id, device: r.device, provider: r.provider, model: r.model, voice: r.voice }
  if (r.transcribe !== undefined) {
    if (r.provider !== TRANSCRIBE_PROVIDER || !str(r.transcribe, VOICE_MODEL_ID_RE)) return null
    ask.transcribe = r.transcribe
  }
  return { kind: 'settings', ask }
}

/** One round: wait for a request, serve it, answer it. Never throws. */
export async function serveOneVoiceRequest(deps: VoiceServeDeps): Promise<VoiceRound> {
  if (!deps.enabled()) return 'off'
  let waited: MxdDashReply
  try {
    waited = await deps.call({ verb: 'voice_request_wait' }, VOICE_WAIT_TIMEOUT_MS)
  } catch (err) {
    return err instanceof MxdDashError && (err.code === 'not_running' || err.code === 'no_access') ? 'mxd_down' : 'bad_reply'
  }
  if (waited.ok !== true) {
    if (waited.error === 'already_waiting') return 'busy'
    if (waited.error === 'unknown_verb' || waited.error === 'unavailable') return 'unsupported'
    return 'bad_reply'
  }
  if (waited.request === null || waited.request === undefined) return 'idle'
  const req = readRequest(waited.request)
  if (!req) return 'bad_reply'
  if (req.kind === 'options') return answerOptions(req.id, 'v' in req ? () => deps.optionsV2(req.req) : deps.options, deps)
  if (req.kind === 'settings') return answerSettings(req.ask, deps)

  let answer: Record<string, unknown>
  let grant: VoiceTokenGrant | null = null
  try {
    // The main agent's voice agent (with the decision tool) only when BOTH sides name this agent as the main one:
    // mxd's config and this install's MAIN_AGENT_ID. Where they differ, the shared voice agent is used (Dani 38092 K2).
    grant = await deps.issue({
      agent: req.agent,
      main: req.main && req.agent === deps.mainAgentId,
      ...(req.provider === undefined ? {} : { provider: req.provider }),
      ...(req.voice === undefined ? {} : { voice: req.voice }),
      ...(req.language === undefined ? {} : { language: req.language }),
    })
    answer = { provider: grant.provider, token: grant.token, connect: grant.connect, ...(grant.expiresInS === undefined ? {} : { expires_in: grant.expiresInS }) }
  } catch (err) {
    // A fixed code only: an unexpected error (never a provider's bytes) becomes one code too.
    answer = { error: err instanceof VoiceTokenError ? err.code : 'issuer_failed' }
  }
  let put: MxdDashReply
  try {
    put = await deps.call({ verb: 'voice_token_put', id: req.id, ...answer }, 15_000)
  } catch {
    return 'not_delivered'
  }
  if (put.ok !== true) return 'not_delivered'
  if (!grant) return 'refused'
  deps.record(req.agent, grant.provider)
  return 'granted'
}

/** A settings request: what was saved, or a code of mxd's SETTINGS_ERRORS. The save itself never throws. */
async function answerSettings(ask: SettingsAsk, deps: VoiceServeDeps): Promise<VoiceRound> {
  const answer = await deps.save(ask)
  let put: MxdDashReply
  try {
    put = await deps.call({ verb: 'voice_token_put', id: ask.id, ...answer }, 15_000)
  } catch {
    return 'not_delivered'
  }
  if (put.ok !== true) return 'not_delivered'
  return 'saved' in answer ? 'saved' : 'refused'
}

/** An options request: the list or a fixed code, never a token field (mxd sends an options request's answer only as
 *  options, Dani 38891, 2.). Nothing is recorded: the list holds no secret and grants nothing. */
async function answerOptions(id: string, list: () => Promise<VoiceOptions | VoiceOptionsV2>, deps: VoiceServeDeps): Promise<VoiceRound> {
  let answer: Record<string, unknown>
  let listed = false
  try {
    answer = { options: await list() }
    listed = true
  } catch (err) {
    answer = { error: err instanceof VoiceTokenError ? err.code : 'issuer_failed' }
  }
  let put: MxdDashReply
  try {
    put = await deps.call({ verb: 'voice_token_put', id, ...answer }, 15_000)
  } catch {
    return 'not_delivered'
  }
  if (put.ok !== true) return 'not_delivered'
  return listed ? 'listed' : 'refused'
}

/** How long to pause after a round before the next one. */
export function voicePauseMs(round: VoiceRound): number {
  switch (round) {
    case 'off': case 'unsupported': case 'mxd_down': return VOICE_BACKOFF_MS
    case 'busy': case 'bad_reply': return VOICE_BUSY_MS
    default: return 0
  }
}

/** Runs the rounds until `stop()` is called. A state change is logged once, not every round. */
export function startVoiceTokenServer(deps: VoiceServeDeps, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): { stop: () => void } {
  let stopped = false
  let last: VoiceRound | null = null
  void (async () => {
    while (!stopped) {
      let round: VoiceRound
      try {
        round = await serveOneVoiceRequest(deps)
      } catch {
        round = 'bad_reply' // deps.enabled or deps.record threw: never fatal for the loop
      }
      if (round !== last && round !== 'idle') {
        // The round's name only: nothing of a request or a grant.
        logger.info({ round }, 'voice token server: round')
      }
      if (round !== 'idle') last = round
      const pause = voicePauseMs(round)
      if (pause > 0 && !stopped) await sleep(pause)
    }
  })()
  return { stop: () => { stopped = true } }
}
