// GROMZOVOICEPICKER1208 (contract v3 D-F, card 39519; v3.1, 40049-40061): the install's side of the model and voice
// the owner picks in the Gromzo app. mxd admits the settings_put (the owner's DM, a verified device, a one-time nonce,
// the gates read at the moment; Dani 39500 (1)) and hands {id, kind: 'settings', v: 1, device, provider, model, voice,
// transcribe?} to the one dashboard connection that waits. This file decides and writes; the answer is `saved` or a
// code of mxd's SETTINGS_ERRORS (marveen-mxd voice_token.rs), nothing else.
//
// The rules, each with its source:
//   - Closed key list, by provider (Dani 39500 (2), 40059 (2)): openai -> MODEL, VOICE, TRANSCRIBE_MODEL; gemini ->
//     MODEL, VOICE; elevenlabs -> VOICE only, and a request for it carries no model (GVOICEELCHOICE1211, contract
//     42471, 42479 D1; one with a model is refused, Dani 42470 c). No key name comes from the request.
//     VOICE_LIVE_PROVIDER, the vault ids, the provider agent ids and the *_VOICES lists are never written here.
//   - ElevenLabs' voice list says whether the voice may be chosen (voice-options-v2.ts providerLists): empty while a
//     provider agent does not allow the override (not_choosable), null while that cannot be read (list_unavailable).
//   - The owner's notice names an ElevenLabs voice by its id, never by the provider's free-text name (Dani 42473).
//   - no_key: the provider's vault id names no vault entry, measured at the request (Dani 39500 (b)).
//   - Validation against the install's own lists (voice-options-v2.ts providerLists, the version 2 list's reads):
//     a new model in the model list, a new voice in the provider's voice list, a new transcription model in the
//     transcription list. A list that cannot be read is list_unavailable; there is no regex-only fallback (Dani 39500
//     (3), 40059 (3)). The voice list is the provider's, not a model's: no provider measured binds a voice to a model,
//     so a kept model off the list still takes any voice of the list (Dani 40059 b).
//   - The keep exemption (Dani 40059 a-c): a value BYTE-identical to the stored one read now is kept and not measured
//     against the list (no trim, no case folding; nothing stored, no exemption). The shape rules still apply, and so
//     do the gates, the rate limit, the write as a unit, the notice and the log line.
//   - A missing transcribe keeps the stored transcription model: it is neither cleared nor reset (card 40050, 1.).
//   - All values unchanged: `unchanged: true`, no write, no notice (Dani 39500 (7)).
//   - The changed values are written as one unit; when one write fails, the ones written are restored (an override
//     put back, or removed where there was none) and the answer is write_failed (Dani 39500 (4), 40059 (4)). A value
//     that cannot be restored is not silent (Samu 93591, 1.): an error line names its keys, its config change line is
//     written, and the owner gets a notice of what stayed changed.
//   - Every write: the owner's Slack notice and a config change line per key, actor gromzo-device:<device> (Dani
//     39500 (5), (6), 40059 (6)). The device is used for these two only, never for a decision (Dani 39526 (2)).
//     The answer does not wait for the notice (Samu 93591, 2.): mxd holds the request for 30 s, and a slow Slack
//     must not let it expire after the write. A failed notice is a warning line.
//   - A rate limit per device, one count per request, shared by all three values (Dani 39500 (7), 40059 (1)).
//   - The same request id gets the same answer and writes once (Samu 93508, 3.).

import { logger } from '../logger.js'
import { ELEVENLABS_VOICE_SETTING, OPENAI_VOICE_RE, GEMINI_VOICE_RE, type VoiceProviderAdapter } from './voice-token.js'
import type { VoiceOption } from './voice-options.js'
import { VOICE_LISTEN_ID_RE, type SaveLists } from './voice-options-v2.js'

/** The settings each provider's choice may write: the closed list of the code, never of the request. */
export const VOICE_SAVE_KEYS: Readonly<Record<string, { model?: string; voice: string; transcribe?: string }>> = {
  openai: { model: 'VOICE_LIVE_OPENAI_MODEL', voice: 'VOICE_LIVE_OPENAI_VOICE', transcribe: 'VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL' },
  gemini: { model: 'VOICE_LIVE_GEMINI_MODEL', voice: 'VOICE_LIVE_GEMINI_VOICE' },
  elevenlabs: { voice: ELEVENLABS_VOICE_SETTING },
}
/** Each provider's voice shape (the registry's validate rule for its _VOICE). */
const VOICE_SHAPE: Readonly<Record<string, RegExp>> = { openai: OPENAI_VOICE_RE, gemini: GEMINI_VOICE_RE, elevenlabs: VOICE_LISTEN_ID_RE }

/** mxd's SETTINGS_ERRORS (marveen-mxd voice_token.rs): the only codes a save answers with. `busy` is mxd's own. */
export const SAVE_ERRORS = ['no_key', 'not_choosable', 'unknown_model', 'unknown_voice', 'list_unavailable', 'rate_limited', 'busy', 'write_failed', 'unknown_transcribe'] as const
export type SaveError = (typeof SAVE_ERRORS)[number]

/** The most saves one device may ask for in SAVE_RATE_WINDOW_MS. */
export const SAVE_RATE_MAX = 4
export const SAVE_RATE_WINDOW_MS = 60_000
/** How long, and for how many requests, an answer is kept for its request id. */
export const SAVE_ANSWER_KEEP_MS = 10 * 60_000
export const SAVE_ANSWERS_MAX = 64

/** `model`: absent exactly for a provider without one (ElevenLabs). */
export interface SettingsAsk { id: string; device: string; provider: string; model?: string; voice: string; transcribe?: string }
export interface Saved { unchanged: boolean; provider: string; model?: string; voice: string; transcribe?: string }
export type SaveAnswer = { saved: Saved } | { error: SaveError }

/** The rate counts and the answers kept per id: one per process. */
export interface VoiceSaveState { tries: Map<string, number[]>; answers: Map<string, { atMs: number; answer: SaveAnswer }> }
export const newVoiceSaveState = (): VoiceSaveState => ({ tries: new Map(), answers: new Map() })

export interface VoiceSaveDeps {
  adapters: readonly VoiceProviderAdapter[]
  /** The effective value of a setting ('' when unset), as the adapters read it. */
  setting: (key: string) => string
  secret: (id: string) => string | null
  /** A setting as stored: its effective value, untrimmed, and whether an override holds it. */
  stored: (key: string) => { value: string; overridden: boolean }
  /** The override write (the registry validates; ok false on a refusal or a failed write) and its removal. */
  write: (key: string, value: string) => { ok: boolean }
  clear: (key: string) => { ok: boolean }
  lists: (provider: string, key: string) => Promise<SaveLists>
  notify: (text: string) => Promise<unknown>
  logChange: (key: string, oldValue: string, newValue: string, actor: string) => void
  nowMs: () => number
  timeZone: string
  state: VoiceSaveState
}

/** A rate count for the device; false when it is over SAVE_RATE_MAX in the window. */
function admit(device: string, deps: VoiceSaveDeps): boolean {
  const now = deps.nowMs()
  const recent = (deps.state.tries.get(device) ?? []).filter((t) => now - t >= 0 && now - t < SAVE_RATE_WINDOW_MS)
  if (recent.length >= SAVE_RATE_MAX) { deps.state.tries.set(device, recent); return false }
  recent.push(now)
  deps.state.tries.set(device, recent)
  return true
}

function keep(id: string, answer: SaveAnswer, deps: VoiceSaveDeps): SaveAnswer {
  const now = deps.nowMs()
  for (const [k, v] of deps.state.answers) if (now - v.atMs >= SAVE_ANSWER_KEEP_MS || now < v.atMs) deps.state.answers.delete(k)
  while (deps.state.answers.size >= SAVE_ANSWERS_MAX) deps.state.answers.delete(deps.state.answers.keys().next().value as string)
  deps.state.answers.set(id, { atMs: now, answer })
  return answer
}

const nameOf = (voices: readonly VoiceOption[] | null, id: string) => voices?.find((v) => v.id === id)?.name ?? id

function when(ms: number, timeZone: string): string {
  const d = new Date(ms)
  try {
    return new Intl.DateTimeFormat('hu-HU', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d)
  } catch {
    return d.toISOString()
  }
}

interface Change { what: 'model' | 'voice' | 'transcribe'; key: string; before: string; overridden: boolean; after: string }

/** The owner's Slack notice for one write, in Hungarian: the provider, every changed value old and new (a voice by
 *  its shown name where the list has one), the device and the time. */
const LABEL = { model: 'Modell', voice: 'Hang', transcribe: 'Leirat-modell' } as const
const changeLines = (changes: readonly Change[], voices: readonly VoiceOption[] | null) => {
  const shown = (c: Change, v: string) => (v === '' ? 'nincs beállítva' : c.what === 'voice' ? nameOf(voices, v) : v)
  return changes.map((c) => `${LABEL[c.what]}: ${shown(c, c.after)} (eddig: ${shown(c, c.before)})`)
}

export function savedNotice(provider: string, changes: readonly Change[], voices: readonly VoiceOption[] | null, device: string, at: string): string {
  return [
    `Élő hang: a telefonodról módosult a(z) ${provider} szolgáltató beállítása.`,
    ...changeLines(changes, voices),
    `Idő: ${at}. Eszköz: ${device}.`,
    'Ha nem te voltál: a dashboard Beállítások oldalán állítsd vissza, és szólj.',
  ].join('\n')
}

/** The owner's notice when a failed save could not restore everything: what stayed changed. */
export function stuckNotice(provider: string, stuck: readonly Change[], voices: readonly VoiceOption[] | null, device: string, at: string): string {
  return [
    `Élő hang: a telefonodról indított mentés a(z) ${provider} szolgáltatónál félbemaradt, és nem sikerült mindent visszaállítani.`,
    'Megváltozva maradt:',
    ...changeLines(stuck, voices),
    `Idő: ${at}. Eszköz: ${device}.`,
    'A dashboard Beállítások oldalán nézd meg, és állítsd be, amit szeretnél.',
  ].join('\n')
}

/** Sends a notice without holding the answer; a failure is a warning line. */
function sendNotice(deps: VoiceSaveDeps, text: string, what: string): void {
  let sent: Promise<unknown>
  try { sent = deps.notify(text) } catch (err) { sent = Promise.reject(err) }
  sent.catch((err: unknown) => logger.warn({ notice: what, err: err instanceof Error ? err.message : String(err) }, 'voice settings: the owner notice failed'))
}

/** Decides and writes one settings request. Never throws. */
export async function saveVoiceSettings(ask: SettingsAsk, deps: VoiceSaveDeps): Promise<SaveAnswer> {
  const before = deps.state.answers.get(ask.id)
  if (before && deps.nowMs() - before.atMs >= 0 && deps.nowMs() - before.atMs < SAVE_ANSWER_KEEP_MS) return before.answer
  try {
    return keep(ask.id, await decide(ask, deps), deps)
  } catch {
    return keep(ask.id, { error: 'write_failed' }, deps)
  }
}

async function decide(ask: SettingsAsk, deps: VoiceSaveDeps): Promise<SaveAnswer> {
  if (!admit(ask.device, deps)) return { error: 'rate_limited' }
  const keys = VOICE_SAVE_KEYS[ask.provider]
  const adapter = deps.adapters.find((a) => a.id === ask.provider)
  if (!keys || !adapter) return { error: 'not_choosable' }
  // A model for a provider without one (or none for one with it) never reaches here (readSettings refuses it); held twice.
  if ((keys.model === undefined) !== (ask.model === undefined)) return { error: 'not_choosable' }
  // A transcription model for a provider without one never reaches here (readSettings refuses it); held twice.
  if (ask.transcribe !== undefined && keys.transcribe === undefined) return { error: 'not_choosable' }
  const vaultId = adapter.secretId(deps.setting)
  const key = vaultId === '' ? '' : (deps.secret(vaultId) ?? '').trim()
  if (key === '') return { error: 'no_key' }
  if (!VOICE_SHAPE[ask.provider].test(ask.voice)) return { error: 'unknown_voice' }

  const model = keys.model === undefined ? null : deps.stored(keys.model)
  const voice = deps.stored(keys.voice)
  const transcribe = keys.transcribe === undefined ? null : deps.stored(keys.transcribe)
  // Dani 40059 a: kept only when byte-identical to a stored value.
  const kept = (asked: string, s: { value: string }) => s.value !== '' && asked === s.value
  const modelKept = model === null || kept(ask.model!, model)
  const voiceKept = kept(ask.voice, voice)
  const transcribeKept = ask.transcribe === undefined || (transcribe !== null && kept(ask.transcribe, transcribe))
  const result: Saved = { unchanged: true, provider: ask.provider, ...(ask.model === undefined ? {} : { model: ask.model }), voice: ask.voice, ...(ask.transcribe === undefined ? {} : { transcribe: ask.transcribe }) }
  if (modelKept && voiceKept && transcribeKept) return { saved: result }

  const lists = await deps.lists(ask.provider, key)
  if (!modelKept) {
    if (lists.models === null) return { error: 'list_unavailable' }
    if (!lists.models.includes(ask.model!)) return { error: 'unknown_model' }
  }
  if (!voiceKept) {
    if (lists.voices === null) return { error: 'list_unavailable' }
    if (lists.voices.length === 0) return { error: 'not_choosable' }
    if (!lists.voices.some((v) => v.id === ask.voice)) return { error: 'unknown_voice' }
  }
  if (!transcribeKept) {
    if (lists.transcribe === null) return { error: 'list_unavailable' }
    if (!lists.transcribe.includes(ask.transcribe!)) return { error: 'unknown_transcribe' }
  }

  const changes: Change[] = []
  const add = (what: Change['what'], k: string, s: { value: string; overridden: boolean }, after: string) => {
    if (after !== s.value) changes.push({ what, key: k, before: s.value, overridden: s.overridden, after })
  }
  if (keys.model !== undefined && model !== null) add('model', keys.model, model, ask.model!)
  add('voice', keys.voice, voice, ask.voice)
  if (ask.transcribe !== undefined && keys.transcribe !== undefined && transcribe !== null) add('transcribe', keys.transcribe, transcribe, ask.transcribe)

  // The notices' voice names: ElevenLabs' are free text a stranger may have written (Dani 42473), so its id is used.
  const named = ask.provider === 'elevenlabs' ? null : lists.voices
  // One unit: a failed write restores the ones before it.
  const written: Change[] = []
  for (const c of changes) {
    let ok = false
    try { ok = deps.write(c.key, c.after).ok } catch { ok = false }
    if (!ok) {
      const stuck: Change[] = []
      for (const w of written.reverse()) {
        let back = false
        try { back = (w.overridden ? deps.write(w.key, w.before) : deps.clear(w.key)).ok } catch { back = false }
        if (!back) stuck.push(w)
      }
      if (stuck.length > 0) {
        logger.error({ provider: ask.provider, device: ask.device, keys: stuck.map((w) => w.key) }, 'voice settings: a failed save left settings changed')
        const actor = `gromzo-device:${ask.device}`
        for (const w of stuck) {
          try { deps.logChange(w.key, w.before, w.after, actor) } catch { /* the error line above names it */ }
        }
        sendNotice(deps, stuckNotice(ask.provider, stuck, named, ask.device, when(deps.nowMs(), deps.timeZone)), 'stuck')
      }
      return { error: 'write_failed' }
    }
    written.push(c)
  }
  const actor = `gromzo-device:${ask.device}`
  for (const c of changes) {
    try { deps.logChange(c.key, c.before, c.after, actor) } catch { /* the write stands; the notice still goes */ }
  }
  sendNotice(deps, savedNotice(ask.provider, changes, named, ask.device, when(deps.nowMs(), deps.timeZone)), 'saved')
  return { saved: { ...result, unchanged: false } }
}
