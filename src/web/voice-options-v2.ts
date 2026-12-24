// GROMZOVOICEPICKER1208 (contract v3 C, card 39519; v3.1, 40049-40075): the version 2 voice list, for the app's model
// and voice picker. mxd hands over {kind: 'options', v: 2, provider?, model?, query?} and sends this answer to a
// version 2 request only, through its own allowlist (marveen-mxd dash.rs voice_options_v2_ok, #118 and #119).
//
// Per provider, in the adapters' order: id, live, has_key, model_choice, models, voice_choice, voices; where known
// model, voice, error and voices_more; for OpenAI the transcription keys (transcribe_choice, transcribe_models,
// transcribe_model). `voice` goes out only where voice_choice is true (card 40075).
//
// THE LISTS. Measured on the owner's account by Marveen, 2026-12-09 18:34-18:36 CET (card 40057, 40060). The samples
// are not in this repository, because one of them holds the owner's own voices.
//   - OpenAI models: GET /v1/models. The reply has no capability field, so the name decides (a decision, card 40057):
//     a conversation model has "realtime" in it or starts with "gpt-live-", and has none of "transcribe",
//     "translate" or "whisper"; a transcription model has "transcribe" or "whisper", and not "diarize". A model
//     with a shutdown_date is deprecated and is not offered (card 39884; 47 of the 100 had one). OpenAI has no voice
//     list call: its voices are the install's setting list, as before.
//   - Gemini models: GET v1beta/models, those with bidiGenerateContent and none of "transcribe", "translate" or
//     "robotics". Gemini voices: GET v1beta/voices?type=prebuilt, paged (2150 voices on 3 pages). The search word
//     is matched HERE, on the read list, so it never reaches the provider (Dani 39526 F).
//   - ElevenLabs: the list of voice-options.ts, no model. Listen only, except on a request that carries mxd's
//     elevenlabs_voice flag (GVOICEELCHOICE1211, contract 42471, 42477, 42479) and only while every configured provider
//     agent allows the tts.voice_id override (GET /v1/convai/agents/{id}; of its reply ONLY that one boolean is kept,
//     Dani 42478): then the voices are choosable, in mxd's ElevenLabs shape, the saved one first.
// Every read is cached for VOICE_LIST_CACHE_MS, bound to the key's fingerprint, and has VOICE_LIST_READ_MS for all its
// pages; a failed or late read is that provider's error only. The model a request names does not narrow the voices: no provider measured binds a voice to a model.
//
// WHAT IS LEFT OUT, AND SAID: an id the save could not take (the save's rule, mxd voice_ok and model_ok), a
// deprecated model, and a listen-only id out of mxd's listen-only shape. The counts go to the log, per provider
// (Samu 93508, 1.); none was out of shape on the samples (card 40057, 40060).

import { createHash } from 'node:crypto'

import { logger } from '../logger.js'
import {
  ELEVENLABS_AGENT_ID_RE, ELEVENLABS_API, ELEVENLABS_KEY_HEADER, ELEVENLABS_VOICE_SETTING,
  GEMINI_API, GEMINI_KEY_HEADER, OPENAI_API, OPENAI_MODEL_RE, OPENAI_VOICE_RE, VOICE_FIELD_RE, VOICE_LIST_MAX,
  VoiceTokenError, liveVoiceProviders, openAiVoices, pickVoiceProvider,
  type VoiceFetch, type VoiceProviderAdapter, type VoiceTokenFailure,
} from './voice-token.js'
import {
  VOICE_LIST_CACHE_MS, VOICE_NAME_MAX, VOICE_OPTIONS_MAX_BYTES, cleanVoiceName, elevenLabsVoices,
  type VoiceListCache, type VoiceOption,
} from './voice-options.js'

/** A model as the list and the save name it: mxd's model_ok (1-64, a lowercase letter or digit first). */
export const VOICE_MODEL_ID_RE = OPENAI_MODEL_RE
/** A listen-only provider's voice id: mxd's listen-only shape (Dani 40061). */
export const VOICE_LISTEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/
/** The most models a provider's list holds: mxd's VOICE_OPTIONS_MODELS_MAX. */
export const VOICE_MODELS_MAX = 50
/** The most pages one list read follows. */
export const VOICE_LIST_PAGES_MAX = 5
/** A search word as mxd lets it through: 1-32 characters, no control character. */
export const VOICE_QUERY_MAX = 32

/** The name rules of card 40057, in one place. */
export const OPENAI_CONVERSATION_RE = /realtime|^gpt-live-/
export const OPENAI_TRANSCRIBE_RE = /transcribe|whisper/
const OPENAI_NOT_CONVERSATION_RE = /transcribe|translate|whisper/
const OPENAI_NOT_TRANSCRIBE_RE = /diarize/
const GEMINI_NOT_CONVERSATION_RE = /transcribe|translate|robotics/

export interface VoiceModelOption { id: string; name: string }
export interface VoiceProviderOptionsV2 {
  id: string
  live: boolean
  has_key: boolean
  model_choice: boolean
  models: VoiceModelOption[]
  voice_choice: boolean
  voices: VoiceOption[]
  model?: string
  voice?: string
  error?: VoiceTokenFailure
  voices_more?: boolean
  transcribe_choice?: boolean
  transcribe_models?: VoiceModelOption[]
  transcribe_model?: string
}
export interface VoiceOptionsV2 { default: string | null; providers: VoiceProviderOptionsV2[] }
/** `elevenlabsVoice`: mxd's flag for an app that can choose an ElevenLabs voice (a v3 list request, contract 42479 D0). */
export interface VoiceOptionsV2Request { provider?: string; model?: string; query?: string; elevenlabsVoice?: boolean }

/** The version 2 reads' cache: one entry per provider, list and key fingerprint. */
export interface VoiceListsCache { entries: Map<string, { atMs: number; value: unknown }> }
export const newVoiceListsCache = (): VoiceListsCache => ({ entries: new Map() })

export interface VoiceOptionsV2Deps {
  adapters: readonly VoiceProviderAdapter[]
  setting: (key: string) => string
  secret: (id: string) => string | null
  fetch: VoiceFetch
  nowMs: () => number
  /** ElevenLabs' list cache, shared with the version 1 list. */
  cache: VoiceListCache
  lists: VoiceListsCache
}

const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16)

/** One list read's time limit, its pages together: well under mxd's 30 s hold of a request (voice_token.rs
 *  LIMITS.ttl_s), so a slow provider is that provider's error and the other providers' lists still go out (Samu
 *  6267588182, 1.). Each call also has its own 10 s limit (voice-token-live.ts). */
export const VOICE_LIST_READ_MS = 15_000

/** The read, or provider_unreachable when it takes longer than VOICE_LIST_READ_MS. */
function inTime<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new VoiceTokenError('provider_unreachable')), VOICE_LIST_READ_MS) })
  return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

async function cached<T>(deps: VoiceOptionsV2Deps, name: string, key: string, read: () => Promise<T>): Promise<T> {
  const k = `${name}:${fingerprint(key)}`
  const now = deps.nowMs()
  const hit = deps.lists.entries.get(k)
  if (hit && now - hit.atMs >= 0 && now - hit.atMs < VOICE_LIST_CACHE_MS) return hit.value as T
  const value = await inTime(read())
  deps.lists.entries.set(k, { atMs: now, value })
  return value
}

/** One GET, its JSON body or a fixed code. */
async function getJson(fetch: VoiceFetch, url: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  let res: { status: number; json: () => Promise<unknown> }
  try {
    res = await fetch(url, { method: 'GET', headers })
  } catch {
    throw new VoiceTokenError('provider_unreachable')
  }
  if (res.status !== 200) throw new VoiceTokenError('provider_refused')
  let body: unknown
  try { body = await res.json() } catch { throw new VoiceTokenError('provider_bad_reply') }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new VoiceTokenError('provider_bad_reply')
  return body as Record<string, unknown>
}

/** A shown name: cleaned, else the id. */
const shown = (raw: unknown, id: string) => {
  const name = typeof raw === 'string' ? cleanVoiceName(raw) : ''
  return name === '' ? id : name
}

/** What a read left out or could not place. `language`: Gemini voices whose language code is there but not in a
 *  measured shape (kept, for a search only, with the plain name); the other lists do not have it. */
interface Left { shape: number; deprecated: number; language?: number }

/** OpenAI's models, split by the name rules: the deprecated ones and the ids out of shape counted, not offered. */
export async function readOpenAiModels(key: string, fetch: VoiceFetch): Promise<{ conversation: string[]; transcribe: string[]; left: Left }> {
  const body = await getJson(fetch, `${OPENAI_API}/v1/models`, { Authorization: `Bearer ${key}` })
  if (!Array.isArray(body.data)) throw new VoiceTokenError('provider_bad_reply')
  const left: Left = { shape: 0, deprecated: 0 }
  const conversation = new Set<string>()
  const transcribe = new Set<string>()
  for (const item of body.data) {
    const m = item as { id?: unknown; shutdown_date?: unknown } | null
    if (!m || typeof m.id !== 'string') continue
    const isConversation = OPENAI_CONVERSATION_RE.test(m.id) && !OPENAI_NOT_CONVERSATION_RE.test(m.id)
    const isTranscribe = OPENAI_TRANSCRIBE_RE.test(m.id) && !OPENAI_NOT_TRANSCRIBE_RE.test(m.id)
    if (!isConversation && !isTranscribe) continue
    if (!VOICE_MODEL_ID_RE.test(m.id)) { left.shape++; continue }
    if (m.shutdown_date !== undefined && m.shutdown_date !== null) { left.deprecated++; continue }
    ;(isConversation ? conversation : transcribe).add(m.id)
  }
  return { conversation: [...conversation].sort(), transcribe: [...transcribe].sort(), left }
}

/** Gemini's live conversation models, every page (at most VOICE_LIST_PAGES_MAX). */
export async function readGeminiModels(key: string, fetch: VoiceFetch): Promise<{ models: VoiceModelOption[]; left: Left }> {
  const left: Left = { shape: 0, deprecated: 0 }
  const out = new Map<string, string>()
  let token = ''
  for (let page = 0; page < VOICE_LIST_PAGES_MAX; page++) {
    const url = `${GEMINI_API}/v1beta/models?pageSize=1000${token === '' ? '' : `&pageToken=${encodeURIComponent(token)}`}`
    const body = await getJson(fetch, url, { [GEMINI_KEY_HEADER]: key })
    if (!Array.isArray(body.models)) throw new VoiceTokenError('provider_bad_reply')
    for (const item of body.models) {
      const m = item as { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown } | null
      if (!m || typeof m.name !== 'string' || !m.name.startsWith('models/')) continue
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : []
      const id = m.name.slice('models/'.length)
      if (!methods.includes('bidiGenerateContent') || GEMINI_NOT_CONVERSATION_RE.test(id)) continue
      if (!VOICE_MODEL_ID_RE.test(id)) { left.shape++; continue }
      if (!out.has(id)) out.set(id, shown(m.displayName, id))
    }
    token = typeof body.nextPageToken === 'string' ? body.nextPageToken : ''
    if (token === '') break
  }
  const models = [...out].map(([id, name]) => ({ id, name })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { models, left }
}

/** A Gemini language code as the list measured it (GEMVOICENAMES1210, the 12-09 sample: aa-AA, aa-999, aaa-AA). It is
 *  shown next to a name, so nothing else gets in. */
export const GEMINI_LANGUAGE_RE = /^[a-z]{2,3}-(?:[A-Z]{2}|[0-9]{3})$/
/** Between a name and its language code: "Authoritative Advisor 1 · de-DE". */
export const GEMINI_LANGUAGE_SEP = ' \u00b7 '

/** A name with something after it, still within VOICE_NAME_MAX (mxd refuses the whole list over 64 characters, so
 *  the name gives way, never the suffix). */
function nameWith(name: string, suffix: string): string {
  return Array.from(name).slice(0, VOICE_NAME_MAX - Array.from(suffix).length).join('') + suffix
}

export interface GeminiVoices {
  /** The save's voice shape: every voice, its id and its shown name. */
  voices: VoiceOption[]
  /** The base voices: the ones offered without a search word. */
  base: ReadonlySet<string>
  /** A voice's language code, where it has one in shape. */
  language: ReadonlyMap<string, string>
  left: Left
}

/** Gemini's prebuilt voices, every page (at most VOICE_LIST_PAGES_MAX), in the save's voice shape.
 *
 *  GEMVOICENAMES1210: the list repeats names across languages ("Authoritative Advisor 1" is 30 voices, one per
 *  language), so a voice in a language is shown as "Name · language code". A base voice is one whose id does not
 *  start with its own language code, lowercase, and a hyphen: in the 12-09 sample 2120 of 2150 ids do and the 30 that
 *  do not are the star-named base voices (zephyr, puck, ...), which keep their plain name. A voice with no language
 *  code counts as a base voice. A voice whose code is there but not in a measured shape is NOT a base voice (Samu
 *  6280600883, 1.): a new code shape would otherwise move a whole language into the plain view; it waits for a
 *  search, with its plain name, and is counted in the log line. */
export async function readGeminiVoices(key: string, fetch: VoiceFetch): Promise<GeminiVoices> {
  const left: Left = { shape: 0, deprecated: 0, language: 0 }
  const out = new Map<string, string>()
  const base = new Set<string>()
  const language = new Map<string, string>()
  let token = ''
  for (let page = 0; page < VOICE_LIST_PAGES_MAX; page++) {
    const url = `${GEMINI_API}/v1beta/voices?type=prebuilt&page_size=1000${token === '' ? '' : `&page_token=${encodeURIComponent(token)}`}`
    const body = await getJson(fetch, url, { [GEMINI_KEY_HEADER]: key })
    if (!Array.isArray(body.voices)) throw new VoiceTokenError('provider_bad_reply')
    for (const item of body.voices) {
      const v = item as { id?: unknown; display_name?: unknown; language_code?: unknown } | null
      if (!v || typeof v.id !== 'string') continue
      if (!VOICE_FIELD_RE.test(v.id)) { left.shape++; continue }
      if (out.has(v.id)) continue
      const given = v.language_code !== undefined && v.language_code !== null && v.language_code !== ''
      const lang = typeof v.language_code === 'string' && GEMINI_LANGUAGE_RE.test(v.language_code) ? v.language_code : ''
      if (lang !== '') language.set(v.id, lang)
      if (given && lang === '') {
        left.language!++
        out.set(v.id, shown(v.display_name, v.id))
      } else if (lang === '' || !v.id.startsWith(`${lang.toLowerCase()}-`)) {
        base.add(v.id)
        out.set(v.id, shown(v.display_name, v.id))
      } else {
        out.set(v.id, nameWith(shown(v.display_name, v.id), `${GEMINI_LANGUAGE_SEP}${lang}`))
      }
    }
    token = typeof body.next_page_token === 'string' ? body.next_page_token : ''
    if (token === '') break
  }
  return { voices: [...out].map(([id, name]) => ({ id, name })), base, language, left }
}

/** The search word over a list: case-insensitive, in the id or the shown name. */
function matches(v: VoiceOption, query: string | undefined): boolean {
  if (query === undefined) return true
  const q = query.normalize('NFC').toLocaleLowerCase()
  return v.id.toLocaleLowerCase().includes(q) || v.name.normalize('NFC').toLocaleLowerCase().includes(q)
}

/** The configured voice first (case-insensitive: Gemini takes "Zephyr" and "zephyr" alike, Marveen 93519), then by
 *  name and id; at most VOICE_LIST_MAX, and whether more matched. */
function pick(voices: readonly VoiceOption[], configured: string, query: string | undefined): { voices: VoiceOption[]; more: boolean } {
  const want = configured.toLocaleLowerCase()
  const hits = voices.filter((v) => matches(v, query))
  const first = hits.filter((v) => want !== '' && v.id.toLocaleLowerCase() === want).slice(0, 1)
  const byKey = (a: VoiceOption, b: VoiceOption) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const rest = hits.filter((v) => !first.includes(v)).sort(byKey)
  const all = [...first, ...rest]
  return { voices: all.slice(0, VOICE_LIST_MAX), more: all.length > VOICE_LIST_MAX }
}

/** No two rows of one answer read the same (Marveen 94230, GEMVOICENAMES1210): a name met again gets " (2)",
 *  " (3)" ..., within VOICE_NAME_MAX. Name and language code are unique in the measured list, so this is the guard
 *  for a provider that one day repeats a pair. `keep`: the end of a row's name that must stay whole (its language
 *  code), so only the part before it gives way to the number. */
export function distinctNames(voices: readonly VoiceOption[], keep: (v: VoiceOption) => string = () => ''): VoiceOption[] {
  const used = new Set<string>()
  return voices.map((v) => {
    const k = keep(v)
    const tail = k !== '' && v.name.endsWith(k) ? k : ''
    const head = v.name.slice(0, v.name.length - tail.length)
    let name = v.name
    for (let n = 2; used.has(name); n++) name = nameWith(head, `${tail} (${n})`)
    used.add(name)
    return name === v.name ? v : { ...v, name }
  })
}

/** Gemini's choice (GEMVOICENAMES1210). Without a search word: the configured voice first (a base voice or not),
 *  then the base voices only; voices_more stays true while voices wait for a search. With one: every voice whose id,
 *  shown name or language code holds it. */
function pickGemini(read: GeminiVoices, configured: string, query: string | undefined): { voices: VoiceOption[]; more: boolean } {
  const want = configured.toLocaleLowerCase()
  const keep = (v: VoiceOption) => (read.base.has(v.id) || !read.language.has(v.id) ? '' : `${GEMINI_LANGUAGE_SEP}${read.language.get(v.id)}`)
  if (query === undefined) {
    const offered = read.voices.filter((v) => read.base.has(v.id) || (want !== '' && v.id.toLocaleLowerCase() === want))
    const picked = pick(offered, configured, undefined)
    return { voices: distinctNames(picked.voices, keep), more: picked.more || offered.length < read.voices.length }
  }
  const q = query.normalize('NFC').toLocaleLowerCase()
  const hits = read.voices.filter((v) => matches(v, query) || (read.language.get(v.id) ?? '').toLocaleLowerCase().includes(q))
  const picked = pick(hits, configured, undefined)
  return { voices: distinctNames(picked.voices, keep), more: picked.more }
}

function logLeft(provider: string, list: string, left: Left): void {
  if (left.shape > 0 || left.deprecated > 0 || (left.language ?? 0) > 0) {
    logger.info({ provider, list, out_of_shape: left.shape, deprecated: left.deprecated,
      ...(left.language === undefined ? {} : { language_out_of_shape: left.language }) }, 'voice options: left out of the list')
  }
}
/** The count of a fresh read, logged once as it comes in; a cache hit is not logged again (Samu 6267588182, 2.). */
const logged = (provider: string, list: string) => <T extends { left: Left }>(read: T): T => { logLeft(provider, list, read.left); return read }

const failure = (err: unknown): VoiceTokenFailure => (err instanceof VoiceTokenError ? err.code : 'provider_unreachable')

async function openAiOptions(base: VoiceProviderOptionsV2, key: string | null, req: VoiceOptionsV2Request, deps: VoiceOptionsV2Deps): Promise<VoiceProviderOptionsV2> {
  const out: VoiceProviderOptionsV2 = { ...base }
  const stored = (k: string) => deps.setting(k).trim()
  const model = stored('VOICE_LIVE_OPENAI_MODEL')
  if (VOICE_MODEL_ID_RE.test(model)) out.model = model
  const transcribe = stored('VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL')
  // The install's voices (no provider list call exists): the same list the save and the token issuer measure against.
  const configured = stored('VOICE_LIVE_OPENAI_VOICE')
  const own = openAiVoices(deps.setting).map((v) => ({ id: v, name: v }))
  if (key === null) return out
  try {
    const read = await cached(deps, 'openai-models', key, () => readOpenAiModels(key, deps.fetch).then(logged('openai', 'models')))
    out.models = read.conversation.slice(0, VOICE_MODELS_MAX).map((id) => ({ id, name: id }))
    out.model_choice = out.models.length > 0
    out.transcribe_models = read.transcribe.slice(0, VOICE_MODELS_MAX).map((id) => ({ id, name: id }))
    out.transcribe_choice = out.transcribe_models.length > 0
    if (VOICE_MODEL_ID_RE.test(transcribe)) out.transcribe_model = transcribe
  } catch (err) {
    out.error = failure(err)
  }
  if (own.length > 0) {
    const picked = pick(own, configured, req.query)
    out.voice_choice = true
    out.voices = picked.voices
    if (picked.more) out.voices_more = true
    if (OPENAI_VOICE_RE.test(configured)) out.voice = configured
  }
  return out
}

async function geminiOptions(base: VoiceProviderOptionsV2, key: string | null, req: VoiceOptionsV2Request, deps: VoiceOptionsV2Deps): Promise<VoiceProviderOptionsV2> {
  const out: VoiceProviderOptionsV2 = { ...base }
  const model = deps.setting('VOICE_LIVE_GEMINI_MODEL').trim()
  if (VOICE_MODEL_ID_RE.test(model)) out.model = model
  const configured = deps.setting('VOICE_LIVE_GEMINI_VOICE').trim()
  if (key === null) return out
  // Both reads at once: mxd keeps a request for 30 s (voice_token.rs LIMITS.ttl_s), the first uncached list included.
  const [models, voices] = await Promise.allSettled([
    cached(deps, 'gemini-models', key, () => readGeminiModels(key, deps.fetch).then(logged('gemini', 'models'))),
    cached(deps, 'gemini-voices', key, () => readGeminiVoices(key, deps.fetch).then(logged('gemini', 'voices'))),
  ])
  try {
    if (models.status === 'rejected') throw models.reason
    const read = models.value
    out.models = read.models.slice(0, VOICE_MODELS_MAX)
    out.model_choice = out.models.length > 0
  } catch (err) {
    out.error = failure(err)
  }
  try {
    if (voices.status === 'rejected') throw voices.reason
    const read = voices.value
    const picked = pickGemini(read, configured, req.query)
    out.voice_choice = read.voices.length > 0
    out.voices = picked.voices
    if (picked.more) out.voices_more = true
    if (out.voice_choice && VOICE_FIELD_RE.test(configured)) out.voice = configured
  } catch (err) {
    out.error ??= failure(err)
  }
  return out
}

/** ElevenLabs' voices in mxd's ElevenLabs shape; what is out of it is counted on a fresh read only (Samu
 *  6267588182, 2.: a new cache entry is one). Throws a VoiceTokenError. */
async function elevenLabsFit(key: string, deps: VoiceOptionsV2Deps): Promise<VoiceOption[]> {
  const before = deps.cache.entry
  const all = await inTime(elevenLabsVoices(key, deps))
  const fit = all.filter((v) => VOICE_LISTEN_ID_RE.test(v.id))
  if (deps.cache.entry !== before) logLeft('elevenlabs', 'voices', { shape: all.length - fit.length, deprecated: 0 })
  return fit
}

/** Whether a provider agent allows a client to override the TTS voice: ONLY
 *  platform_settings.overrides.conversation_config_override.tts.voice_id, and only the boolean true. The rest of the
 *  reply (the agent's prompt, tools, webhooks) is read past and kept nowhere (Dani 42478). Throws a VoiceTokenError. */
async function readElevenLabsOverride(key: string, agentId: string, fetch: VoiceFetch): Promise<boolean> {
  const body = await getJson(fetch, `${ELEVENLABS_API}/v1/convai/agents/${encodeURIComponent(agentId)}`, { [ELEVENLABS_KEY_HEADER]: key })
  const at = (o: unknown, k: string): unknown => (o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>)[k] : undefined)
  return at(at(at(at(at(body, 'platform_settings'), 'overrides'), 'conversation_config_override'), 'tts'), 'voice_id') === true
}

/** One provider agent's override permission: 'on', 'off' (false, missing, any other value, or an agent id out of
 *  shape) or 'unknown' (the read failed). Only the boolean is cached. Never throws. */
export async function elevenLabsOverride(key: string, agentId: string, deps: VoiceOptionsV2Deps): Promise<'on' | 'off' | 'unknown'> {
  if (!ELEVENLABS_AGENT_ID_RE.test(agentId)) return 'off'
  try {
    return (await cached(deps, `elevenlabs-override-${agentId}`, key, () => readElevenLabsOverride(key, agentId, deps.fetch))) ? 'on' : 'off'
  } catch {
    return 'unknown'
  }
}

/** Whether the owner may choose an ElevenLabs voice: one voice serves both provider agents, so every configured one
 *  must allow the override ('off' wins over 'unknown'). No agent configured: 'off'. Never throws. */
async function elevenLabsChoosable(key: string, deps: VoiceOptionsV2Deps): Promise<'on' | 'off' | 'unknown'> {
  const shared = deps.setting('VOICE_LIVE_ELEVENLABS_AGENT_ID').trim()
  const main = deps.setting('VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID').trim()
  if (shared === '') return 'off'
  const states = await Promise.all((main === '' ? [shared] : [shared, main]).map((id) => elevenLabsOverride(key, id, deps)))
  return states.includes('off') ? 'off' : states.includes('unknown') ? 'unknown' : 'on'
}

async function elevenLabsOptions(base: VoiceProviderOptionsV2, key: string | null, req: VoiceOptionsV2Request, deps: VoiceOptionsV2Deps): Promise<VoiceProviderOptionsV2> {
  const out: VoiceProviderOptionsV2 = { ...base }
  if (key === null) return out
  const configured = deps.setting(ELEVENLABS_VOICE_SETTING).trim()
  const [voices, choosable] = await Promise.allSettled([
    elevenLabsFit(key, deps),
    req.elevenlabsVoice === true ? elevenLabsChoosable(key, deps) : Promise.resolve('off' as const),
  ])
  try {
    if (voices.status === 'rejected') throw voices.reason
    const fit = voices.value
    const choice = choosable.status === 'fulfilled' && choosable.value === 'on' && fit.length > 0
    const picked = pick(fit, choice ? configured : '', req.query)
    out.voices = picked.voices
    if (picked.more) out.voices_more = true
    if (choice) {
      out.voice_choice = true
      // Only a saved voice that is on the live list is shown as chosen (Dani 42470): the call would not have another.
      if (fit.some((v) => v.id === configured)) out.voice = configured
    }
  } catch (err) {
    out.error = failure(err)
  }
  return out
}

/** GVOICEELCHOICE1211: why a saved ElevenLabs voice stayed out of a grant; the log line carries the code only. */
export const ELEVENLABS_VOICE_SKIPS = ['bad_shape', 'not_on_list', 'list_unavailable', 'override_off', 'override_unknown'] as const

/** The saved voice for one ElevenLabs grant (voice-token.ts ElevenLabsSavedVoice): the voice when it is in shape, on
 *  the live list exactly, and the provider agent this token is for allows the override; else undefined, with one log
 *  line naming the reason only (no voice, no name, no provider bytes; Dani 42470). The same caches as the list, one
 *  read each, no retry. Never throws: the call goes on with the agent's own voice. */
export async function elevenLabsSavedVoice(args: { key: string; agentId: string; voice: string }, deps: VoiceOptionsV2Deps): Promise<string | undefined> {
  const skip = (reason: (typeof ELEVENLABS_VOICE_SKIPS)[number]): undefined => {
    logger.info({ provider: 'elevenlabs', reason }, 'voice token: the saved voice is not used, the agent speaks with its own')
    return undefined
  }
  if (!VOICE_LISTEN_ID_RE.test(args.voice)) return skip('bad_shape')
  try {
    const [voices, override] = await Promise.all([
      elevenLabsFit(args.key, deps).then((v) => v, () => null),
      elevenLabsOverride(args.key, args.agentId, deps),
    ])
    if (override === 'off') return skip('override_off')
    if (override === 'unknown') return skip('override_unknown')
    if (voices === null) return skip('list_unavailable')
    if (!voices.some((v) => v.id === args.voice)) return skip('not_on_list')
    return args.voice
  } catch {
    return skip('list_unavailable')
  }
}

/** The answer to one version 2 options request. Throws VoiceTokenError('voice_off') when no provider has a key here
 *  (Geri 39498 1a: a key without a live provider still gets its list, that is the owner's case). */
export async function buildVoiceOptionsV2(req: VoiceOptionsV2Request, deps: VoiceOptionsV2Deps): Promise<VoiceOptionsV2> {
  const live = liveVoiceProviders(deps)
  const keyOf = (a: VoiceProviderAdapter): string | null => {
    const id = a.secretId(deps.setting)
    const key = id === '' ? '' : (deps.secret(id) ?? '').trim()
    return key === '' ? null : key
  }
  if (!deps.adapters.some((a) => keyOf(a) !== null)) throw new VoiceTokenError('voice_off')
  let def: string | null = null
  try { def = pickVoiceProvider(undefined, deps) } catch { def = null }
  // The providers are read at once, and listed in the adapters' order.
  const providers = await Promise.all(deps.adapters.filter((a) => req.provider === undefined || a.id === req.provider).map((a) => {
    const key = keyOf(a)
    const base: VoiceProviderOptionsV2 = { id: a.id, live: live.includes(a.id), has_key: key !== null, model_choice: false, models: [], voice_choice: false, voices: [] }
    if (a.id === 'openai') return openAiOptions(base, key, req, deps)
    if (a.id === 'gemini') return geminiOptions(base, key, req, deps)
    if (a.id === 'elevenlabs') return elevenLabsOptions(base, key, req, deps)
    return Promise.resolve(base)
  }))
  const out: VoiceOptionsV2 = { default: def, providers }
  if (Buffer.byteLength(JSON.stringify(out)) <= VOICE_OPTIONS_MAX_BYTES) return out
  // Over the ceiling: the previews go first (the longest strings); a list still too large is not sent at all.
  const lean: VoiceOptionsV2 = { default: def, providers: providers.map((p) => ({ ...p, voices: p.voices.map(({ id, name }) => ({ id, name })) })) }
  if (Buffer.byteLength(JSON.stringify(lean)) <= VOICE_OPTIONS_MAX_BYTES) return lean
  throw new VoiceTokenError('provider_bad_reply')
}

/** A search word as mxd lets it through (marveen-mxd voice_token.rs query_ok), so one that is not is not served. */
export function queryOk(q: string): boolean {
  const n = Array.from(q).length
  return n >= 1 && n <= VOICE_QUERY_MAX && !/\p{Cc}/u.test(q)
}

/** GROMZOVOICEPICKER1208, the save: the lists one provider's choice is measured against, from the same cached reads
 *  as the version 2 list (Dani 39500 (3)). A list that could not be read is null: the save answers list_unavailable
 *  for a value that needs it, never a regex-only fallback. The voices carry their shown names for the owner's
 *  notice. OpenAI's voices are openAiVoices (it has no voice list call), never null. The models are capped as in
 *  the list: what the list cannot offer cannot be saved (card 40050, 4.). */
export interface SaveLists { models: string[] | null; transcribe: string[] | null; voices: VoiceOption[] | null }
export async function providerLists(provider: string, key: string, deps: VoiceOptionsV2Deps): Promise<SaveLists> {
  if (provider === 'openai') {
    const voices = openAiVoices(deps.setting).map((v) => ({ id: v, name: v }))
    try {
      const read = await cached(deps, 'openai-models', key, () => readOpenAiModels(key, deps.fetch).then(logged('openai', 'models')))
      return { models: read.conversation.slice(0, VOICE_MODELS_MAX), transcribe: read.transcribe.slice(0, VOICE_MODELS_MAX), voices }
    } catch {
      return { models: null, transcribe: null, voices }
    }
  }
  if (provider === 'gemini') {
    const [models, voices] = await Promise.allSettled([
      cached(deps, 'gemini-models', key, () => readGeminiModels(key, deps.fetch).then(logged('gemini', 'models'))),
      cached(deps, 'gemini-voices', key, () => readGeminiVoices(key, deps.fetch).then(logged('gemini', 'voices'))),
    ])
    return {
      models: models.status === 'fulfilled' ? models.value.models.slice(0, VOICE_MODELS_MAX).map((m) => m.id) : null,
      transcribe: null,
      voices: voices.status === 'fulfilled' ? voices.value.voices : null,
    }
  }
  if (provider === 'elevenlabs') {
    // GVOICEELCHOICE1211: no model. A permission that cannot be read is list_unavailable, one that is off makes the
    // list empty, so the save answers not_choosable (42477 (iii)).
    const [voices, choosable] = await Promise.all([elevenLabsFit(key, deps).then((v) => v, () => null), elevenLabsChoosable(key, deps)])
    return { models: null, transcribe: null, voices: choosable === 'off' ? [] : choosable === 'unknown' ? null : voices }
  }
  return { models: null, transcribe: null, voices: null }
}
