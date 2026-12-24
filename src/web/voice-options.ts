// GROMZOVOICEPROVIDER1207 step 5a: the voice list the owner's app shows in its provider and voice selector.
//
// The app asks with `io.gromzo.voice.options_request` in the owner DM; marveen-mxd admits it into the same queue as
// the token requests (Dani 38891, D3) and this side answers with the list below, which mxd sends to the asking device
// only. The final shape is on the GROMZOKEYPUT1207 card (38885, 38890, 38893).
//
// WHAT GOES OUT is built field by field here (Dani 38891, 3.): no key, no token, no provider bytes beyond a voice's
// id, its cleaned name and, for ElevenLabs, a preview address from an allowed host. Every string is capped, a list
// has at most VOICE_LIST_MAX voices, and the whole answer has a byte ceiling.
//
// THE VOICES:
//   - OpenAI and Gemini: from the owner-gated settings (D1, Samu 38880): the configured voice and the list setting.
//     These voices are the app's to choose. While OpenAI's list setting is empty, its documented Realtime voices are
//     offered (OPENAI_DEFAULT_VOICES, OPENAIVOICEDEFAULT1210, owner request 2026-12-10); Gemini has no default.
//   - ElevenLabs: GET /v2/voices with the owner's key, a free read (Marveen 91560, 2.). The voice of a call is the
//     provider agent's, so here the list is to listen to only (D2, Marveen 91782): voice_choice is always false.
//     The read is cached for VOICE_LIST_CACHE_MS, bound to the key's fingerprint (Dani 38891, 5.).

import { createHash } from 'node:crypto'

import {
  ELEVENLABS_API, ELEVENLABS_KEY_HEADER, VOICE_LIST_MAX, VoiceTokenError, liveVoiceProviders, pickVoiceProvider,
  type VoiceFetch, type VoiceProviderAdapter, type VoiceTokenFailure,
} from './voice-token.js'

/** Where a preview address may point: a host, exactly, and a path prefix of whole segments, exactly (Dani 38894,
 *  Samu 91819). Measured live by Marveen on 2026-12-08 (card 38897, 50 voices, every one with a preview): 38 on
 *  storage.googleapis.com, all in the one bucket below as the first path segment; 12 on api.us.elevenlabs.io, all
 *  under the two segments below. An address that no rule takes goes out without a preview, not as an error. */
export interface VoicePreviewRule { host: string; prefix: string }
export const VOICE_PREVIEW_RULES: readonly VoicePreviewRule[] = [
  { host: 'storage.googleapis.com', prefix: '/eleven-public-prod/' },
  { host: 'api.us.elevenlabs.io', prefix: '/v1/voices/' },
]
/** A rule's prefix: one or more whole segments, each starting with a letter or digit (so no dot segment and no
 *  percent-encoding), with a slash before and after. A rule of another shape takes nothing. */
const PREFIX_RE = /^(\/[a-z0-9][a-z0-9._-]{0,62})+\/$/
export const VOICE_ID_MAX = 64
export const VOICE_NAME_MAX = 64
export const VOICE_PREVIEW_URL_MAX = 512
/** The whole answer's ceiling in bytes of JSON: well under a to-device event's size. */
export const VOICE_OPTIONS_MAX_BYTES = 48_000
/** How long one ElevenLabs list read is reused. */
export const VOICE_LIST_CACHE_MS = 10 * 60_000
/** ElevenLabs documents page_size up to 100 (read 2026-12-08); one page is read, the order below picks 50 of it. */
export const ELEVENLABS_VOICES_PAGE = 100

export interface VoiceOption { id: string; name: string; preview_url?: string }
export interface VoiceProviderOptions {
  id: string
  live: boolean
  /** The configured voice, where the install has one (not for ElevenLabs: that one is the provider agent's). */
  voice?: string
  voice_choice: boolean
  voices: VoiceOption[]
  /** Set when this provider's list could not be read: the other providers' lists still go out. */
  error?: VoiceTokenFailure
}
export interface VoiceOptions { default: string; providers: VoiceProviderOptions[] }

export interface VoiceOptionsDeps {
  adapters: readonly VoiceProviderAdapter[]
  setting: (key: string) => string
  secret: (id: string) => string | null
  fetch: VoiceFetch
  nowMs: () => number
  /** The ElevenLabs list cache; one per process in the live wiring, a fresh one per test. */
  cache: VoiceListCache
}

/** A voice name as the app may show it: control and format characters (bidi marks among them) removed, trimmed, at
 *  most VOICE_NAME_MAX code points. */
export function cleanVoiceName(raw: string): string {
  const text = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
  return Array.from(text).slice(0, VOICE_NAME_MAX).join('')
}

/** A preview address the app may fetch (Dani 38891, 38894): https, a rule's host exactly (not a suffix, not a
 *  substring), no user or password, the default port, at most VOICE_PREVIEW_URL_MAX characters, and the path starts
 *  with that rule's prefix, whole segments up to and including the slash after them. And the address must be in the
 *  parser's own canonical form: one the parser would rewrite (dot segments, an upper-case host, an explicit :443)
 *  is refused, so what is checked is what the app fetches. */
export function previewUrlOk(raw: unknown, rules: readonly VoicePreviewRule[] = VOICE_PREVIEW_RULES): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > VOICE_PREVIEW_URL_MAX) return false
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (u.href !== raw) return false
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') return false
  return rules.some((r) => r.host === u.hostname && PREFIX_RE.test(r.prefix) && u.pathname.startsWith(r.prefix))
}

/** The fixed order (Samu 38880, 2.): the configured voice first, then by name in code point order, then by id; at most
 *  VOICE_LIST_MAX, and the configured voice is kept even where the order would cut it. */
export function orderVoices(voices: readonly VoiceOption[], configured?: string): VoiceOption[] {
  const byKey = (a: VoiceOption, b: VoiceOption) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const first = configured === undefined ? [] : voices.filter((v) => v.id === configured).slice(0, 1)
  const rest = voices.filter((v) => !first.includes(v)).slice().sort(byKey)
  return [...first, ...rest].slice(0, VOICE_LIST_MAX)
}

const ELEVENLABS_VOICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export interface VoiceListCache { entry: { fingerprint: string; atMs: number; voices: VoiceOption[] } | null }
export const newVoiceListCache = (): VoiceListCache => ({ entry: null })

/** The key's fingerprint for the cache: a hash, never the key itself (the cache holds no secret). */
function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/** One ElevenLabs list read, shaped. Throws a VoiceTokenError with a fixed code. */
async function readElevenLabsVoices(key: string, fetch: VoiceFetch): Promise<VoiceOption[]> {
  let res: { status: number; json: () => Promise<unknown> }
  try {
    res = await fetch(`${ELEVENLABS_API}/v2/voices?page_size=${ELEVENLABS_VOICES_PAGE}`, { method: 'GET', headers: { [ELEVENLABS_KEY_HEADER]: key } })
  } catch {
    throw new VoiceTokenError('provider_unreachable')
  }
  if (res.status !== 200) throw new VoiceTokenError('provider_refused')
  let body: unknown
  try { body = await res.json() } catch { throw new VoiceTokenError('provider_bad_reply') }
  const list = (body as { voices?: unknown } | null)?.voices
  if (!Array.isArray(list)) throw new VoiceTokenError('provider_bad_reply')
  const out: VoiceOption[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const v = item as { voice_id?: unknown; name?: unknown; preview_url?: unknown } | null
    if (!v || typeof v.voice_id !== 'string' || !ELEVENLABS_VOICE_ID_RE.test(v.voice_id) || seen.has(v.voice_id)) continue
    const name = typeof v.name === 'string' ? cleanVoiceName(v.name) : ''
    // Anything that is not a plain https address on an allowed host goes out without a preview, never with an error.
    const ok = previewUrlOk(v.preview_url) && !v.preview_url.includes(key)
    seen.add(v.voice_id)
    out.push({ id: v.voice_id, name: name === '' ? v.voice_id : name, ...(ok ? { preview_url: v.preview_url as string } : {}) })
  }
  return out
}

export async function elevenLabsVoices(key: string, deps: VoiceOptionsDeps): Promise<VoiceOption[]> {
  const fingerprint = keyFingerprint(key)
  const now = deps.nowMs()
  const hit = deps.cache.entry
  if (hit && hit.fingerprint === fingerprint && now - hit.atMs >= 0 && now - hit.atMs < VOICE_LIST_CACHE_MS) return hit.voices
  const voices = orderVoices(await readElevenLabsVoices(key, deps.fetch))
  deps.cache.entry = { fingerprint, atMs: now, voices }
  return voices
}

/** One provider's element. Only a live provider gets voices; a failed read is this element's error only. */
async function providerOptions(a: VoiceProviderAdapter, live: boolean, deps: VoiceOptionsDeps): Promise<VoiceProviderOptions> {
  const choosable = a.voices?.(deps.setting) ?? null
  if (!live) return { id: a.id, live: false, voice_choice: false, voices: [] }
  if (choosable !== null) {
    // The setting's voices: the name is the id (the providers spell their built-in voices so).
    const voices = choosable.map((v) => ({ id: v, name: v }))
    return { id: a.id, live: true, ...(choosable.length > 0 ? { voice: choosable[0] } : {}), voice_choice: choosable.length > 0, voices }
  }
  if (a.id !== 'elevenlabs') return { id: a.id, live: true, voice_choice: false, voices: [] }
  const key = (deps.secret(a.secretId(deps.setting)) ?? '').trim()
  try {
    return { id: a.id, live: true, voice_choice: false, voices: await elevenLabsVoices(key, deps) }
  } catch (err) {
    return { id: a.id, live: true, voice_choice: false, voices: [], error: err instanceof VoiceTokenError ? err.code : 'provider_unreachable' }
  }
}

/** The answer to one options request. Throws VoiceTokenError('voice_off') when no provider is live here. */
export async function buildVoiceOptions(deps: VoiceOptionsDeps): Promise<VoiceOptions> {
  const live = liveVoiceProviders(deps)
  const def = pickVoiceProvider(undefined, deps)
  const providers: VoiceProviderOptions[] = []
  for (const a of deps.adapters) providers.push(await providerOptions(a, live.includes(a.id), deps))
  const out: VoiceOptions = { default: def, providers }
  if (Buffer.byteLength(JSON.stringify(out)) <= VOICE_OPTIONS_MAX_BYTES) return out
  // Over the ceiling: the previews go first (the longest strings); a list still too large is not sent at all.
  const lean: VoiceOptions = { default: def, providers: providers.map((p) => ({ ...p, voices: p.voices.map(({ id, name }) => ({ id, name })) })) }
  if (Buffer.byteLength(JSON.stringify(lean)) <= VOICE_OPTIONS_MAX_BYTES) return lean
  throw new VoiceTokenError('provider_bad_reply')
}
