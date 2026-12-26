// GROMZOVOICEPICKER1208 (contract v3 C, v3.1): the version 2 voice list. No test reaches a network: every provider is
// a fake fetch. The model ids below are the providers' public catalogue as Marveen's sample read it on the owner's
// account, 2026-12-09 18:34 CET (OpenAI /v1/models, Gemini v1beta/models and v1beta/voices); only the ids, names and
// the shutdown_date field are taken over. The ElevenLabs ids are invented, in the measured shape (20 characters,
// some with a digit first, Samu 93539 4.): the owner's own voices go nowhere near this repository.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../logger.js'
import { VOICE_PROVIDER_ADAPTERS, VoiceTokenError, pickVoiceProvider, type VoiceFetch } from '../web/voice-token.js'
import { getSettingDefinition } from '../config-registry.js'
import { newVoiceListCache } from '../web/voice-options.js'
import {
  VOICE_LIST_PAGES_MAX, VOICE_LIST_READ_MS, VOICE_MODELS_MAX, buildVoiceOptionsV2, newVoiceListsCache, providerLists, queryOk,
  type VoiceOptionsV2Deps, type VoiceOptionsV2Request,
} from '../web/voice-options-v2.js'
import { serveOneVoiceRequest, type VoiceServeDeps } from '../web/voice-token-server.js'
import type { MxdDashReply } from '../web/mxd-dash.js'

// ---------------------------------------------------------------------------------------------------------------
// mxd's own rule for this answer, line by line from marveen-mxd src/dash.rs voice_options_v2_ok (#119, 2704bcc5),
// so the two sides cannot drift apart unseen (Samu 93539 2.). A change on either side fails here.
const MXD = { MAX_BYTES: 48_000, PROVIDERS_MAX: 8, VOICES_MAX: 50, MODELS_MAX: 50, TRANSCRIBE_PROVIDER: 'openai' }
const isControl = (s: string) => /\p{Cc}/u.test(s)
const word = (x: unknown) => typeof x === 'string' && x.length >= 1 && x.length <= 32 && /^[a-z0-9_-]+$/.test(x)
const modelOk = (s: unknown) => typeof s === 'string' && s.length >= 1 && s.length <= 64 && /^[a-z0-9][a-z0-9._-]*$/.test(s)
const voiceOk = (s: unknown) => typeof s === 'string' && s.length >= 1 && s.length <= 32 && /^[A-Za-z][A-Za-z0-9_-]*$/.test(s)
const listenIdOk = (s: unknown) => typeof s === 'string' && s.length >= 1 && s.length <= 32 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(s)
const shownOk = (s: unknown) => typeof s === 'string' && s.length > 0 && Array.from(s).length <= 64 && !isControl(s)
const previewOk = (s: unknown) => typeof s === 'string' && Buffer.byteLength(s) <= 512 && s.startsWith('https://') && /^[\x21-\x7e]*$/.test(s)
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : null)
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k))
function mxdVoicesOk(x: unknown, choosable: boolean): boolean {
  if (!Array.isArray(x) || x.length > MXD.VOICES_MAX) return false
  return x.every((v) => {
    const o = obj(v)
    return !!o && only(o, ['id', 'name', 'preview_url']) && (choosable ? voiceOk(o.id) : listenIdOk(o.id)) && shownOk(o.name)
      && (o.preview_url === undefined || previewOk(o.preview_url))
  })
}
function mxdModelsOk(x: unknown): boolean {
  if (!Array.isArray(x) || x.length > MXD.MODELS_MAX) return false
  return x.every((m) => { const o = obj(m); return !!o && Object.keys(o).length === 2 && modelOk(o.id) && shownOk(o.name) })
}
export function mxdV2Ok(v: unknown): boolean {
  const top = obj(v)
  if (!top || Object.keys(top).length !== 2 || !only(top, ['default', 'providers']) || !(top.default === null || word(top.default))) return false
  if (!Array.isArray(top.providers) || top.providers.length > MXD.PROVIDERS_MAX) return false
  const flag = (x: unknown) => typeof x === 'boolean'
  return top.providers.every((raw) => {
    const p = obj(raw)
    if (!p) return false
    if (!only(p, ['id', 'live', 'has_key', 'model_choice', 'models', 'voice_choice', 'voices', 'model', 'voice', 'error', 'voices_more', 'transcribe_choice', 'transcribe_models', 'transcribe_model'])) return false
    if (!word(p.id) || !['live', 'has_key', 'model_choice', 'voice_choice'].every((k) => flag(p[k]))) return false
    if ('model' in p && !modelOk(p.model)) return false
    if ('voice' in p && !voiceOk(p.voice)) return false
    if ('voice' in p && p.voice_choice === false) return false
    if ('error' in p && !word(p.error)) return false
    if ('voices_more' in p && !flag(p.voices_more)) return false
    if ('transcribe_model' in p && !modelOk(p.transcribe_model)) return false
    if ('transcribe_choice' in p && p.transcribe_choice !== false && !(p.transcribe_choice === true && p.id === MXD.TRANSCRIBE_PROVIDER)) return false
    return mxdModelsOk(p.models) && (!('transcribe_models' in p) || mxdModelsOk(p.transcribe_models)) && mxdVoicesOk(p.voices, p.voice_choice !== false)
  }) && Buffer.byteLength(JSON.stringify(v)) <= MXD.MAX_BYTES
}

// ---------------------------------------------------------------------------------------------------------------
// The samples' public catalogue (see the head of the file).
const OA_MODELS: Array<[string, string | null]> = [
  ['gpt-4o-mini-transcribe', '2027-02-26'], ['gpt-4o-mini-transcribe-2025-03-20', '2027-01-20'],
  ['gpt-4o-mini-transcribe-2025-12-15', '2027-02-26'], ['gpt-4o-transcribe', '2027-02-26'],
  ['gpt-4o-transcribe-diarize', '2027-02-26'], ['gpt-live-1', '2027-06-01'], ['gpt-live-1.1', null],
  ['gpt-live-transcribe', null], ['gpt-realtime', '2027-01-20'], ['gpt-realtime-1.5', null], ['gpt-realtime-2', '2027-06-01'],
  ['gpt-realtime-2.1', null], ['gpt-realtime-2.1-mini', null], ['gpt-realtime-2025-08-28', '2027-01-20'],
  ['gpt-realtime-mini', '2027-01-20'], ['gpt-realtime-mini-2025-12-15', '2027-01-20'], ['gpt-realtime-translate', null],
  ['gpt-realtime-whisper', null], ['gpt-transcribe', null], ['whisper-1', '2027-02-26'],
  ['gpt-5.4-mini-2026-03-17', null], ['gpt-image-2', null], ['gpt-4o-mini-tts', null], ['text-embedding-ada-002', null],
]
const oaBody = (rows = OA_MODELS) => ({ object: 'list', data: rows.map(([id, shutdown]) => ({ id, object: 'model', created: 1, owned_by: 'system', shutdown_date: shutdown })) })
const GM_BIDI: Array<[string, string]> = [
  ['gemini-3.5-transcribe-live', 'Gemini 3.5 Transcribe Live'],
  ['gemini-2.5-flash-native-audio-latest', 'Gemini 2.5 Flash Native Audio Latest'],
  ['gemini-2.5-flash-native-audio-preview-09-2025', 'Gemini 2.5 Flash Native Audio Preview 09-2025'],
  ['gemini-2.5-flash-native-audio-preview-12-2025', 'Gemini 2.5 Flash Native Audio Preview 12-2025'],
  ['gemini-3.1-flash-live-preview', 'Gemini 3.1 Flash Live Preview'], ['gemini-3.8-live', 'Gemini 3.8 Live'],
  ['gemini-3.8-live-extended-thinking', 'Gemini 3.8 Live Extended Thinking'], ['gemini-4-live', 'Gemini 4 Live'],
  ['gemini-robotics-er-2-streaming-preview', 'Gemini Robotics-ER 2 Streaming Preview'],
  ['gemini-3.5-live-translate-preview', 'Gemini 3.5 Live Translate Preview'], ['gemini-4-live-translate', 'Gemini 4 Live Translate'],
]
const gmBody = (extra: unknown[] = []) => ({ models: [
  ...GM_BIDI.map(([id, name]) => ({ name: `models/${id}`, displayName: name, supportedGenerationMethods: ['bidiGenerateContent'] })),
  { name: 'models/gemini-4-pro', displayName: 'Gemini 4 Pro', supportedGenerationMethods: ['generateContent'] },
  ...extra,
] })
const GM_KEPT = ['gemini-2.5-flash-native-audio-latest', 'gemini-2.5-flash-native-audio-preview-09-2025', 'gemini-2.5-flash-native-audio-preview-12-2025',
  'gemini-3.1-flash-live-preview', 'gemini-3.8-live', 'gemini-3.8-live-extended-thinking', 'gemini-4-live']
const GV: Array<[string, string]> = [['achernar', 'Achernar'], ['achird', 'Achird'], ['algenib', 'Algenib'], ['am-et-assistant-1', 'Digital Assistant 1'],
  ['charon', 'Charon'], ['kore', 'Kore'], ['puck', 'Puck'], ['zephyr', 'Zephyr']]
// The measured item shape (GEMVOICENAMES1210): a base voice's id has no language prefix and is en-US; any other id
// starts with its language code, lowercase ("am-et-..." is am-ET). A row may give its own language code.
const langOf = (id: string) => (/^[a-z]{2,3}-[a-z0-9]{2,3}-/.test(id) ? id.replace(/^([a-z]{2,3})-([a-z0-9]{2,3})-.*$/, (_m, l: string, r: string) => `${l}-${r.toUpperCase()}`) : 'en-US')
const gvPage = (rows: Array<[string, string] | [string, string, string]>, next?: string) => ({
  voices: rows.map(([id, name, lang]) => ({ id, display_name: name, type: 'prebuilt', language_code: lang ?? langOf(id) })),
  ...(next ? { next_page_token: next } : {}),
})
// Invented, 20 characters, the measured shape: letters and digits, some with a digit first.
const EL_IDS = ['Fx0aBcDeFgHiJkLmNoPq', '7Fx1aBcDeFgHiJkLmNoP', 'Fx2aBcDeFgHiJkLmNoPq', '3Fx3aBcDeFgHiJkLmNoP']
const elBody = (ids = EL_IDS) => ({ voices: ids.map((id, i) => ({ voice_id: id, name: `Fixture Voice ${i}`, category: 'premade' })), has_more: false })

// Not key shapes on purpose (the commit gate scans fixtures too).
const OA_KEY = 'fixture-oa-vault-value-0123'
const GE_KEY = 'fixture-ge-vault-value-0123'
const EL_KEY = 'fixture-el-vault-value-0123'
const BASE: Record<string, string> = {
  VOICE_LIVE_ELEVENLABS_AGENT_ID: 'agent_fixture01',
  VOICE_LIVE_ELEVENLABS_VAULT_ID: 'el-voice',
  VOICE_LIVE_OPENAI_VAULT_ID: 'oa-voice',
  VOICE_LIVE_OPENAI_MODEL: 'gpt-realtime-2.1',
  VOICE_LIVE_OPENAI_VOICE: 'fixture-oa-b',
  VOICE_LIVE_OPENAI_VOICES: 'fixture-oa-c, fixture-oa-a',
  VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL: 'gpt-realtime-whisper',
  VOICE_LIVE_GEMINI_VAULT_ID: 'ge-voice',
  VOICE_LIVE_GEMINI_MODEL: 'gemini-4-live',
  VOICE_LIVE_GEMINI_VOICE: 'Zephyr',
}
const VAULT: Record<string, string> = { 'el-voice': EL_KEY, 'oa-voice': OA_KEY, 'ge-voice': GE_KEY }

type Seen = { url: string; headers: Record<string, string> }
interface Bodies { oa?: unknown; oaStatus?: number; gm?: unknown; gmStatus?: number; gv?: unknown[]; gvStatus?: number; el?: unknown; elStatus?: number }
function providers(b: Bodies = {}) {
  const seen: Seen[] = []
  const fetch: VoiceFetch = async (url, init) => {
    seen.push({ url, headers: init.headers })
    const reply = (status: number, body: unknown) => ({ status, json: async () => body })
    if (url.startsWith('https://api.openai.com/v1/models')) return reply(b.oaStatus ?? 200, b.oa ?? oaBody())
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) return reply(b.gmStatus ?? 200, b.gm ?? gmBody())
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/voices')) {
      const pages = b.gv ?? [gvPage(GV)]
      const token = new URL(url).searchParams.get('page_token')
      const i = token === null ? 0 : Number(token.replace('p', ''))
      return reply(b.gvStatus ?? 200, pages[i])
    }
    if (url.startsWith('https://api.elevenlabs.io/')) return reply(b.elStatus ?? 200, b.el ?? elBody())
    throw new Error(`unexpected url ${url}`)
  }
  return { fetch, seen }
}
function deps(over: { set?: Record<string, string>; vault?: Record<string, string>; b?: Bodies; nowMs?: () => number; lists?: VoiceOptionsV2Deps['lists'] } = {}) {
  const all = { ...BASE, ...over.set }
  const vault = over.vault ?? VAULT
  const p = providers(over.b)
  const d: VoiceOptionsV2Deps = {
    adapters: VOICE_PROVIDER_ADAPTERS,
    setting: (k) => all[k] ?? '',
    secret: (id) => vault[id] ?? null,
    fetch: p.fetch,
    nowMs: over.nowMs ?? (() => 1_000_000),
    cache: newVoiceListCache(),
    lists: over.lists ?? newVoiceListsCache(),
  }
  return { d, seen: p.seen }
}
const build = (req: VoiceOptionsV2Request = {}, over: Parameters<typeof deps>[0] = {}) => { const x = deps(over); return buildVoiceOptionsV2(req, x.d).then((out) => ({ out, seen: x.seen })) }
const code = async (p: Promise<unknown>) => p.then(() => 'resolved', (e) => (e instanceof VoiceTokenError ? e.code : `other:${String(e)}`))

let infos: Array<Record<string, unknown>> = []
beforeEach(() => {
  infos = []
  vi.spyOn(logger, 'info').mockImplementation(((o: unknown) => { if (o && typeof o === 'object') infos.push(o as Record<string, unknown>) }) as never)
})
afterEach(() => { vi.restoreAllMocks() })
const leftLines = () => infos.filter((o) => 'out_of_shape' in o)

describe('the version 2 list', () => {
  it('every provider in order, the whole answer field by field, and mxd takes it', async () => {
    const { out } = await build()
    expect(out).toEqual({
      default: 'elevenlabs',
      providers: [
        { id: 'elevenlabs', live: true, has_key: true, model_choice: false, models: [], voice_choice: false,
          voices: [0, 1, 2, 3].map((i) => ({ id: EL_IDS[i], name: `Fixture Voice ${i}` })).sort((a, b) => (a.name < b.name ? -1 : 1)) },
        { id: 'openai', live: true, has_key: true, model_choice: true,
          models: ['gpt-live-1.1', 'gpt-realtime-1.5', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini'].map((id) => ({ id, name: id })),
          voice_choice: true,
          voices: [{ id: 'fixture-oa-b', name: 'fixture-oa-b' }, { id: 'fixture-oa-a', name: 'fixture-oa-a' }, { id: 'fixture-oa-c', name: 'fixture-oa-c' }],
          model: 'gpt-realtime-2.1', voice: 'fixture-oa-b',
          transcribe_choice: true,
          transcribe_models: ['gpt-live-transcribe', 'gpt-realtime-whisper', 'gpt-transcribe'].map((id) => ({ id, name: id })),
          transcribe_model: 'gpt-realtime-whisper' },
        { id: 'gemini', live: true, has_key: true, model_choice: true,
          models: GM_KEPT.map((id) => ({ id, name: GM_BIDI.find(([g]) => g === id)![1] })),
          voice_choice: true,
          // The configured "Zephyr" is the list's "zephyr" (Gemini takes either, Marveen 93519): first, then by name.
          // Without a search word only the base voices (GEMVOICENAMES1210): the am-ET voice waits for a search.
          voices: [['zephyr', 'Zephyr'], ['achernar', 'Achernar'], ['achird', 'Achird'], ['algenib', 'Algenib'], ['charon', 'Charon'],
            ['kore', 'Kore'], ['puck', 'Puck']].map(([id, name]) => ({ id, name })),
          voices_more: true,
          model: 'gemini-4-live', voice: 'Zephyr' },
      ],
    })
    expect(mxdV2Ok(out)).toBe(true)
  })

  it('the deprecated models (a shutdown_date) are counted in the log, not offered; the sample had 11 of them in these names', async () => {
    const { out } = await build({ provider: 'openai' })
    const ids = [...out.providers[0].models, ...out.providers[0].transcribe_models!].map((m) => m.id)
    for (const [id, shutdown] of OA_MODELS) if (shutdown !== null) expect(ids).not.toContain(id)
    expect(leftLines()).toEqual([{ provider: 'openai', list: 'models', out_of_shape: 0, deprecated: 11 }])
  })

  it('the name rules: no translate, no diarize, no whisper or transcribe among the conversation models, nothing else', async () => {
    const { out } = await build({ provider: 'openai' })
    const p = out.providers[0]
    expect(p.models.map((m) => m.id)).not.toContain('gpt-realtime-translate')
    expect(p.models.map((m) => m.id)).not.toContain('gpt-realtime-whisper')
    expect(p.transcribe_models!.map((m) => m.id)).not.toContain('gpt-realtime-translate')
    expect([...p.models, ...p.transcribe_models!].map((m) => m.id).some((id) => /^(gpt-5|gpt-image|text-|gpt-4o-mini-tts)/.test(id))).toBe(false)
  })

  it('a model id out of the save shape is counted, never offered', async () => {
    const { out } = await build({ provider: 'openai' }, { b: { oa: oaBody([...OA_MODELS, ['gpt-realtime-Upper', null], [`gpt-realtime-${'x'.repeat(60)}`, null]]) } })
    expect(out.providers[0].models.map((m) => m.id)).toEqual(['gpt-live-1.1', 'gpt-realtime-1.5', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini'])
    expect(leftLines()).toEqual([{ provider: 'openai', list: 'models', out_of_shape: 2, deprecated: 11 }])
  })

  it('Gemini: the live models only (no transcribe, translate or robotics, no plain generateContent), the prefix taken off', async () => {
    const { out } = await build({ provider: 'gemini' })
    expect(out.providers[0].models.map((m) => m.id)).toEqual(GM_KEPT)
    expect(out.providers[0]).not.toHaveProperty('transcribe_choice')
    expect(out.providers[0]).not.toHaveProperty('transcribe_models')
  })

  it('Gemini voices: every page is read, the token goes back encoded, and a voice out of the save shape is counted', async () => {
    const pages = [gvPage(GV.slice(0, 3), 'p1'), gvPage([...GV.slice(3, 6), ['9digit', 'Nine']], 'p2'), gvPage(GV.slice(6))]
    const { out, seen } = await build({ provider: 'gemini' }, { b: { gv: pages } })
    // every base voice of the three pages; the one am-ET voice waits for a search (GEMVOICENAMES1210)
    expect(out.providers[0].voices).toHaveLength(GV.length - 1)
    const voiceUrls = seen.filter((s) => s.url.includes('/v1beta/voices')).map((s) => s.url)
    expect(voiceUrls).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&page_size=1000',
      'https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&page_size=1000&page_token=p1',
      'https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&page_size=1000&page_token=p2',
    ])
    expect(leftLines()).toEqual([{ provider: 'gemini', list: 'voices', out_of_shape: 1, deprecated: 0, language_out_of_shape: 0 }])
  })

  it('a page token is encoded into the address, and the pages stop at five', async () => {
    expect(VOICE_LIST_PAGES_MAX).toBe(5)
    const pages = Array.from({ length: 8 }, (_, i) => gvPage([[`v${'a'.repeat(3)}${i}`, `V ${i}`]], `p${i + 1}&x=/`))
    const p = providers({ gv: pages })
    const fetch: VoiceFetch = async (url, init) => {
      const t = new URL(url).searchParams.get('page_token')
      return p.fetch(t === null ? url : url.replace(encodeURIComponent(t), encodeURIComponent(t.split('&')[0])), init)
    }
    const x = deps()
    const out = await buildVoiceOptionsV2({ provider: 'gemini' }, { ...x.d, fetch })
    expect(out.providers[0].voices).toHaveLength(5)
    const urls = p.seen.filter((s) => s.url.includes('/v1beta/voices')).map((s) => s.url)
    expect(urls[1]).toBe('https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&page_size=1000&page_token=p1')
  })

  it('the search word is matched here, never sent to a provider; voices_more when more than VOICE_LIST_MAX match', async () => {
    const many = Array.from({ length: 60 }, (_, i): [string, string] => [`fx${String(i).padStart(2, '0')}`, `Fixture ${i}`])
    const { out, seen } = await build({ query: 'FIXTURE' }, { b: { gv: [gvPage([...many, ...GV])] } })
    const ge = out.providers.find((p) => p.id === 'gemini')!
    expect(ge.voices).toHaveLength(50)
    expect(ge.voices_more).toBe(true)
    expect(ge.voices.every((v) => v.name.startsWith('Fixture'))).toBe(true)
    expect(seen.every((s) => !/fixture/i.test(s.url))).toBe(true)
    expect(mxdV2Ok(out)).toBe(true)
    const { out: one } = await build({ query: 'zeph' })
    expect(one.providers.find((p) => p.id === 'gemini')!.voices).toEqual([{ id: 'zephyr', name: 'Zephyr' }])
    expect(one.providers.find((p) => p.id === 'gemini')).not.toHaveProperty('voices_more')
  })

  it('ElevenLabs is listen only: digit-first ids pass, no voice key, and an id out of the listen shape is counted', async () => {
    const long = `Fx${'a'.repeat(38)}`
    const { out } = await build({ provider: 'elevenlabs' }, { b: { el: elBody([...EL_IDS, long]) } })
    const el = out.providers[0]
    expect(el.voice_choice).toBe(false)
    expect(el).not.toHaveProperty('voice')
    expect(el.voices.map((v) => v.id).sort()).toEqual([...EL_IDS].sort())
    expect(el.voices.some((v) => /^[0-9]/.test(v.id))).toBe(true)
    expect(leftLines()).toEqual([{ provider: 'elevenlabs', list: 'voices', out_of_shape: 1, deprecated: 0 }])
    expect(mxdV2Ok(out)).toBe(true)
  })

  it('an empty list is no choice: no voice key with no voices, no transcribe_choice with no transcription model', async () => {
    const { out } = await build({}, { b: { gv: [gvPage([])], oa: oaBody(OA_MODELS.filter(([id]) => !/transcribe|whisper/.test(id))) } })
    const ge = out.providers.find((p) => p.id === 'gemini')!
    expect(ge).toMatchObject({ voice_choice: false, voices: [] })
    expect(ge).not.toHaveProperty('voice')
    const oa = out.providers.find((p) => p.id === 'openai')!
    expect(oa).toMatchObject({ model_choice: true, transcribe_choice: false, transcribe_models: [] })
    expect(mxdV2Ok(out)).toBe(true)
  })

  it('the first reads go out at once, not one after the other (mxd keeps a request for 30 s)', async () => {
    const p = providers()
    const started = new Set<string>()
    let open!: () => void
    const all = new Promise<void>((r) => { open = r })
    const fetch: VoiceFetch = async (url, init) => {
      started.add(new URL(url).host + new URL(url).pathname)
      if (started.size === 4) open()
      // A read that waits for the others: one after the other, the first never gets its answer and is refused.
      const ok = await Promise.race([all.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 200))])
      return ok ? p.fetch(url, init) : { status: 503, json: async () => ({}) }
    }
    const x = deps()
    const out = await buildVoiceOptionsV2({}, { ...x.d, fetch })
    expect([...started].sort()).toEqual(['api.elevenlabs.io/v2/voices', 'api.openai.com/v1/models',
      'generativelanguage.googleapis.com/v1beta/models', 'generativelanguage.googleapis.com/v1beta/voices'])
    expect(out.providers.map((q) => q.error)).toEqual([undefined, undefined, undefined])
    expect(out.providers.map((q) => q.id)).toEqual(['elevenlabs', 'openai', 'gemini'])
  })

  it('a list read that takes too long, its pages together, is that provider error only; the others go out', async () => {
    vi.useFakeTimers()
    try {
      const pages = [gvPage(GV.slice(0, 3), 'p1'), gvPage(GV.slice(3, 6), 'p2'), gvPage(GV.slice(6))]
      const p = providers({ gv: pages })
      // Gemini voices: every page answers inside the 10 s call limit, so only the shared limit can stop the read.
      const fetch: VoiceFetch = (url, init) => (url.includes('/v1beta/voices')
        ? new Promise((resolve) => { setTimeout(() => resolve(p.fetch(url, init)), 9_000) })
        : p.fetch(url, init))
      let out: Awaited<ReturnType<typeof buildVoiceOptionsV2>> | null = null
      void buildVoiceOptionsV2({}, { ...deps().d, fetch }).then((o) => { out = o })
      await vi.advanceTimersByTimeAsync(VOICE_LIST_READ_MS)
      expect(out).not.toBeNull()
      const ge = out!.providers.find((q) => q.id === 'gemini')!
      expect(ge).toMatchObject({ error: 'provider_unreachable', model_choice: true, voice_choice: false, voices: [] })
      expect(out!.providers.find((q) => q.id === 'openai')).not.toHaveProperty('error')
      expect(out!.providers.find((q) => q.id === 'elevenlabs')).not.toHaveProperty('error')
      expect(VOICE_LIST_READ_MS).toBeLessThan(30_000)
      await vi.advanceTimersByTimeAsync(60_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a stuck ElevenLabs read is the ElevenLabs error only', async () => {
    vi.useFakeTimers()
    try {
      const p = providers()
      const fetch: VoiceFetch = (url, init) => (url.includes('elevenlabs') ? new Promise(() => {}) : p.fetch(url, init))
      let out: Awaited<ReturnType<typeof buildVoiceOptionsV2>> | null = null
      void buildVoiceOptionsV2({}, { ...deps().d, fetch }).then((o) => { out = o })
      await vi.advanceTimersByTimeAsync(VOICE_LIST_READ_MS)
      expect(out).not.toBeNull()
      expect(out!.providers.map((q) => q.error)).toEqual(['provider_unreachable', undefined, undefined])
    } finally {
      vi.useRealTimers()
    }
  })

  it('the left-out line is logged on a fresh read only, not again for a cached list', async () => {
    const lists = newVoiceListsCache()
    const cache = newVoiceListCache()
    const els = elBody([...EL_IDS, 'Fx' + 'a'.repeat(38)])
    const first = deps({ lists })
    await buildVoiceOptionsV2({}, { ...first.d, cache, fetch: providers({ el: els }).fetch })
    expect(leftLines().map((o) => String(o.provider) + ':' + String(o.list)).sort()).toEqual(['elevenlabs:voices', 'openai:models'])
    infos = []
    const again = deps({ lists })
    await buildVoiceOptionsV2({}, { ...again.d, cache, fetch: providers({ el: els }).fetch })
    expect(leftLines()).toEqual([])
  })

  it('a provider narrows the list to itself', async () => {
    const { out, seen } = await build({ provider: 'gemini' })
    expect(out.providers.map((p) => p.id)).toEqual(['gemini'])
    expect(seen.every((s) => s.url.startsWith('https://generativelanguage.googleapis.com/'))).toBe(true)
  })

  it('a provider without a key: has_key false, no lists, no read; with a key but not live: listed (Geri 39498 1a)', async () => {
    const { out, seen } = await build({}, { vault: { 'el-voice': EL_KEY, 'ge-voice': GE_KEY } })
    const oa = out.providers.find((p) => p.id === 'openai')!
    expect(oa).toMatchObject({ has_key: false, live: false, model_choice: false, models: [], voice_choice: false, voices: [] })
    expect(oa).not.toHaveProperty('voice')
    expect(seen.some((s) => s.url.includes('api.openai.com'))).toBe(false)
    const { out: notLive } = await build({}, { set: { VOICE_LIVE_GEMINI_MODEL: '' } })
    expect(notLive.providers.find((p) => p.id === 'gemini')).toMatchObject({ has_key: true, live: false, model_choice: true })
    expect(mxdV2Ok(out)).toBe(true)
    expect(mxdV2Ok(notLive)).toBe(true)
  })

  it('no key anywhere: voice_off, and nothing is read', async () => {
    const x = deps({ vault: {} })
    expect(await code(buildVoiceOptionsV2({}, x.d))).toBe('voice_off')
    expect(x.seen).toEqual([])
  })

  it('a refused read is that provider error only: the others are served, and the install voices still go out', async () => {
    const { out } = await build({}, { b: { oaStatus: 401, gvStatus: 500 } })
    const oa = out.providers.find((p) => p.id === 'openai')!
    expect(oa).toMatchObject({ error: 'provider_refused', model_choice: false, models: [], voice_choice: true, voice: 'fixture-oa-b' })
    expect(oa).not.toHaveProperty('transcribe_choice')
    const ge = out.providers.find((p) => p.id === 'gemini')!
    expect(ge).toMatchObject({ error: 'provider_refused', model_choice: true, voice_choice: false, voices: [] })
    expect(ge).not.toHaveProperty('voice')
    expect(out.providers.find((p) => p.id === 'elevenlabs')).not.toHaveProperty('error')
    expect(mxdV2Ok(out)).toBe(true)
  })

  it('a reply in the wrong shape is provider_bad_reply, and the key goes in the header only', async () => {
    const { out, seen } = await build({}, { b: { oa: { data: 'x' }, gm: [] } })
    expect(out.providers.find((p) => p.id === 'openai')!.error).toBe('provider_bad_reply')
    expect(out.providers.find((p) => p.id === 'gemini')!.error).toBe('provider_bad_reply')
    for (const s of seen) for (const key of [OA_KEY, GE_KEY, EL_KEY]) expect(s.url).not.toContain(key)
    expect(seen.find((s) => s.url.includes('api.openai.com'))!.headers).toEqual({ Authorization: `Bearer ${OA_KEY}` })
    expect(seen.find((s) => s.url.includes('/v1beta/models'))!.headers).toEqual({ 'x-goog-api-key': GE_KEY })
  })

  it('reads are cached for the key: a second list reads nothing, a new key or the end of the period reads again', async () => {
    const lists = newVoiceListsCache()
    let now = 1_000_000
    const first = deps({ lists, nowMs: () => now })
    await buildVoiceOptionsV2({ provider: 'gemini' }, first.d)
    expect(first.seen).toHaveLength(2)
    const again = deps({ lists, nowMs: () => now })
    await buildVoiceOptionsV2({ provider: 'gemini' }, again.d)
    expect(again.seen).toHaveLength(0)
    const rekeyed = deps({ lists, nowMs: () => now, vault: { ...VAULT, 'ge-voice': `${GE_KEY}-2` } })
    await buildVoiceOptionsV2({ provider: 'gemini' }, rekeyed.d)
    expect(rekeyed.seen).toHaveLength(2)
    now += 24 * 60 * 60 * 1000
    const later = deps({ lists, nowMs: () => now })
    await buildVoiceOptionsV2({ provider: 'gemini' }, later.d)
    expect(later.seen).toHaveLength(2)
  })

  it('at the caps (50 models, 50 voices, the longest names) the answer still fits mxd', async () => {
    const models = Array.from({ length: VOICE_MODELS_MAX + 5 }, (_, i): [string, null] => [`gpt-realtime-${String(i).padStart(50, '0')}`, null])
    const voices = Array.from({ length: 80 }, (_, i): [string, string] => [`v${String(i).padStart(31, '0')}`, `${'Ű'.repeat(60)}${String(i).padStart(4, '0')}`])
    const { out } = await build({}, { b: { oa: oaBody(models), gv: [gvPage(voices)], gm: gmBody(models.map(([id]) => ({ name: `models/${id.replace('gpt-realtime', 'gemini-live')}`, displayName: 'Ű'.repeat(64), supportedGenerationMethods: ['bidiGenerateContent'] }))) } })
    expect(out.providers.find((p) => p.id === 'openai')!.models).toHaveLength(VOICE_MODELS_MAX)
    expect(out.providers.find((p) => p.id === 'gemini')!.models).toHaveLength(VOICE_MODELS_MAX)
    expect(out.providers.find((p) => p.id === 'gemini')!.voices).toHaveLength(50)
    expect(mxdV2Ok(out)).toBe(true)
  })

  it('the mxd rule copy itself refuses what mxd refuses (so a pass above means something)', async () => {
    const { out } = await build()
    const el = (o: typeof out) => o.providers.find((p) => p.id === 'elevenlabs')! as unknown as Record<string, unknown>
    const ge = (o: typeof out) => o.providers.find((p) => p.id === 'gemini')! as unknown as Record<string, unknown>
    const copy = () => JSON.parse(JSON.stringify(out)) as typeof out
    let c = copy(); el(c).voice = 'Fx0aBcDeFgHiJkLmNoPq'; expect(mxdV2Ok(c)).toBe(false)
    c = copy(); ge(c).transcribe_choice = true; expect(mxdV2Ok(c)).toBe(false)
    c = copy(); ge(c).transcribe_choice = false; expect(mxdV2Ok(c)).toBe(true)
    c = copy(); (ge(c).voices as Array<{ id: string }>)[0].id = '9zephyr'; expect(mxdV2Ok(c)).toBe(false)
    c = copy(); (ge(c).models as Array<{ id: string }>)[0].id = 'Gemini'; expect(mxdV2Ok(c)).toBe(false)
    c = copy(); ge(c).secret = 'x'; expect(mxdV2Ok(c)).toBe(false)
  })

  it('the search word shape is mxd query_ok: 1-32 characters of any script, no control character', () => {
    expect(queryOk('á'.repeat(32))).toBe(true)
    expect(queryOk('á'.repeat(33))).toBe(false)
    expect(queryOk('')).toBe(false)
    expect(queryOk('a\u0007')).toBe(false)
    expect(queryOk('😀'.repeat(32))).toBe(true)
  })
})

describe('the server: a version 2 list request', () => {
  const ID = '0123456789abcdef'
  function rig(request: unknown, over: Partial<VoiceServeDeps> = {}) {
    const calls: Array<Record<string, unknown>> = []
    const asked: VoiceOptionsV2Request[] = []
    const replies: MxdDashReply[] = [{ ok: true, request }, { ok: true }]
    const d: VoiceServeDeps = {
      call: async (r) => { calls.push(r); return replies.shift()! },
      enabled: () => true,
      issue: async () => { throw new Error('no token in this test') },
      options: async () => ({ default: 'openai', providers: [] }),
      optionsV2: async (req) => { asked.push(req); return { default: null, providers: [] } },
      save: async () => { throw new Error('no save in this test') },
      mainAgentId: 'marveen',
      record: () => {},
      ...over,
    }
    return { d, calls, asked }
  }

  it('a version 2 request goes to the version 2 list with what it narrows to, and its answer goes back', async () => {
    const r = rig({ id: ID, kind: 'options', v: 2, provider: 'gemini', model: 'gemini-4-live', query: 'zeph' })
    expect(await serveOneVoiceRequest(r.d)).toBe('listed')
    expect(r.asked).toEqual([{ provider: 'gemini', model: 'gemini-4-live', query: 'zeph' }])
    expect(r.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, options: { default: null, providers: [] } })
  })

  it('a version 1 request still gets the version 1 list', async () => {
    const r = rig({ id: ID, kind: 'options' })
    expect(await serveOneVoiceRequest(r.d)).toBe('listed')
    expect(r.asked).toEqual([])
    expect(r.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, options: { default: 'openai', providers: [] } })
  })

  it('a field out of mxd shape is not served (no answer)', async () => {
    for (const bad of [{ provider: 'Gemini' }, { model: 'Gemini-4' }, { query: '' }, { query: 'a'.repeat(33) }, { query: 7 }]) {
      const r = rig({ id: ID, kind: 'options', v: 2, ...bad })
      expect(await serveOneVoiceRequest(r.d)).toBe('bad_reply')
      expect(r.calls).toHaveLength(1)
      expect(r.asked).toEqual([])
    }
  })

})

describe('VOICE_LIVE_PROVIDER is the fallback (card 40055)', () => {
  it('its caption starts with the owner approved text, word for word', () => {
    expect(getSettingDefinition('VOICE_LIVE_PROVIDER')!.description.startsWith(
      'Tartalék szolgáltató. Ha az appban szolgáltatót választasz, a hívás azzal megy, és ez a beállítás nem számít. Csak akkor érvényes, ha az app nem nevez meg szolgáltatót.',
    )).toBe(true)
  })

  it('what the caption says: a named provider wins, the setting counts only when none is named', () => {
    const { d } = deps({ set: { VOICE_LIVE_PROVIDER: 'openai' } })
    expect(pickVoiceProvider('gemini', d)).toBe('gemini')
    expect(pickVoiceProvider(undefined, d)).toBe('openai')
  })
})

describe('the save lists (providerLists): the same reads and caps as the list', () => {
  it('OpenAI: the offered models and transcription models, the install voices; a failed read is null, the voices stay', async () => {
    const { d } = deps()
    expect(await providerLists('openai', OA_KEY, d)).toEqual({
      models: ['gpt-live-1.1', 'gpt-realtime-1.5', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini'],
      transcribe: ['gpt-live-transcribe', 'gpt-realtime-whisper', 'gpt-transcribe'],
      voices: [{ id: 'fixture-oa-b', name: 'fixture-oa-b' }, { id: 'fixture-oa-c', name: 'fixture-oa-c' }, { id: 'fixture-oa-a', name: 'fixture-oa-a' }],
    })
    const down = deps({ b: { oaStatus: 500 } })
    expect(await providerLists('openai', OA_KEY, down.d)).toMatchObject({ models: null, transcribe: null })
    expect((await providerLists('openai', OA_KEY, down.d)).voices).toHaveLength(3)
  })

  it('Gemini: the models and every voice with its shown name; each list null on its own failure', async () => {
    const { d } = deps()
    const got = await providerLists('gemini', GE_KEY, d)
    expect(got.models).toEqual(GM_KEPT)
    expect(got.transcribe).toBeNull()
    expect(got.voices).toContainEqual({ id: 'zephyr', name: 'Zephyr' })
    expect(await providerLists('gemini', GE_KEY, deps({ b: { gvStatus: 500 } }).d)).toMatchObject({ models: GM_KEPT, voices: null })
    expect(await providerLists('gemini', GE_KEY, deps({ b: { gmStatus: 500 } }).d)).toMatchObject({ models: null })
  })

  it('what the list cannot offer cannot be saved: the models are capped as in the list', async () => {
    const models = Array.from({ length: VOICE_MODELS_MAX + 5 }, (_, i): [string, null] => [`gpt-realtime-${String(i).padStart(3, '0')}`, null])
    const { d } = deps({ b: { oa: oaBody(models) } })
    expect((await providerLists('openai', OA_KEY, d)).models).toHaveLength(VOICE_MODELS_MAX)
  })

  it('a fresh read for the save logs the left-out line once, as the list does; a cached one does not', async () => {
    const lists = newVoiceListsCache()
    await providerLists('openai', OA_KEY, deps({ lists }).d)
    expect(leftLines()).toEqual([{ provider: 'openai', list: 'models', out_of_shape: 0, deprecated: 11 }])
    infos = []
    await providerLists('openai', OA_KEY, deps({ lists }).d)
    await buildVoiceOptionsV2({ provider: 'openai' }, deps({ lists }).d)
    expect(leftLines()).toEqual([])
    const gv = [gvPage([...GV, ['9digit', 'Nine']])]
    await providerLists('gemini', GE_KEY, deps({ b: { gv } }).d)
    expect(leftLines()).toEqual([{ provider: 'gemini', list: 'voices', out_of_shape: 1, deprecated: 0, language_out_of_shape: 0 }])
  })

  it('a provider the save does not know: nothing to choose from, nothing read (ElevenLabs: voice-elevenlabs-choice.test.ts)', async () => {
    const { d, seen } = deps()
    expect(await providerLists('unknown-provider', EL_KEY, d)).toEqual({ models: null, transcribe: null, voices: null })
    expect(seen).toEqual([])
  })
})

// GEMVOICENAMES1210 (owner on an iPhone, build 43: "Authoritative Advisor 1" five times in a row). Invented voices in
// the measured item shape: the base voices keep their plain name, a voice in a language reads "Name · code".
describe('Gemini voice names', () => {
  const SEP = ' · '
  const NAMED: Array<[string, string, string]> = [
    ['de-de-fixture-advisor-1', 'Fixture Advisor 1', 'de-DE'],
    ['fr-fr-fixture-advisor-1', 'Fixture Advisor 1', 'fr-FR'],
    ['en-au-fixture-advisor-1', 'Fixture Advisor 1', 'en-AU'],
    ['ar-001-fixture-advisor-1', 'Fixture Advisor 1', 'ar-001'],
    ['cmn-cn-fixture-guide', 'Fixture Guide', 'cmn-CN'],
  ]
  const ALL = [...GV.filter(([id]) => !id.includes('-')), ...NAMED]
  const gem = async (query: string | undefined, set: Record<string, string> = {}, rows: Array<[string, string] | [string, string, string]> = ALL) => {
    const { out } = await build({ provider: 'gemini', ...(query === undefined ? {} : { query }) }, { set, b: { gv: [gvPage(rows)] } })
    expect(mxdV2Ok(out)).toBe(true)
    return out.providers.find((p) => p.id === 'gemini')!
  }
  const names = (ge: { voices: Array<{ name: string }> }) => ge.voices.map((v) => v.name)
  const distinct = (ge: { voices: Array<{ name: string }> }) => expect(new Set(names(ge)).size).toBe(ge.voices.length)

  it('without a search word: the configured base voice first, then the base voices only, and more waits for a search', async () => {
    const ge = await gem(undefined)
    expect(ge.voices.map((v) => v.id)).toEqual(['zephyr', 'achernar', 'achird', 'algenib', 'charon', 'kore', 'puck'])
    expect(ge.voices_more).toBe(true)
    distinct(ge)
  })

  it('a configured voice in a language is first in the plain view too, with its language', async () => {
    const ge = await gem(undefined, { VOICE_LIVE_GEMINI_VOICE: 'fr-fr-fixture-advisor-1' })
    expect(ge.voices[0]).toEqual({ id: 'fr-fr-fixture-advisor-1', name: `Fixture Advisor 1${SEP}fr-FR` })
    expect(ge.voices.slice(1).map((v) => v.id)).toEqual(['achernar', 'achird', 'algenib', 'charon', 'kore', 'puck', 'zephyr'])
    expect(ge.voice).toBe('fr-fr-fixture-advisor-1')
    distinct(ge)
  })

  it('only base voices and nothing else: no more flag', async () => {
    const ge = await gem(undefined, {}, GV.filter(([id]) => !id.includes('-')))
    expect(ge).not.toHaveProperty('voices_more')
  })

  it('a search finds every same-named voice, each with its language code, so no two rows read the same', async () => {
    const ge = await gem('advisor')
    expect(names(ge)).toEqual([`Fixture Advisor 1${SEP}ar-001`, `Fixture Advisor 1${SEP}de-DE`, `Fixture Advisor 1${SEP}en-AU`, `Fixture Advisor 1${SEP}fr-FR`])
    expect(ge).not.toHaveProperty('voices_more')
    distinct(ge)
  })

  it('the search matches the language code too, in any case', async () => {
    expect((await gem('DE-de')).voices.map((v) => v.id)).toEqual(['de-de-fixture-advisor-1'])
    expect((await gem('ar-001')).voices.map((v) => v.id)).toEqual(['ar-001-fixture-advisor-1'])
    expect((await gem('cmn-CN')).voices.map((v) => v.id)).toEqual(['cmn-cn-fixture-guide'])
    // the base voices are en-US: a search for it finds them by their code, with their plain names (the configured first)
    const us = await gem('en-us')
    expect(us.voices.map((v) => v.id)).toEqual(['zephyr', 'achernar', 'achird', 'algenib', 'charon', 'kore', 'puck'])
    expect(names(us)).toEqual(['Zephyr', 'Achernar', 'Achird', 'Algenib', 'Charon', 'Kore', 'Puck'])
  })

  it('a provider that repeats a name and language pair: still no two rows alike, the later one numbered', async () => {
    const twins: Array<[string, string, string]> = [['de-de-fixture-twin-a', 'Fixture Twin', 'de-DE'], ['de-de-fixture-twin-b', 'Fixture Twin', 'de-DE']]
    const ge = await gem('twin', {}, [...ALL, ...twins])
    expect(names(ge)).toEqual([`Fixture Twin${SEP}de-DE`, `Fixture Twin${SEP}de-DE (2)`])
    // two base voices with one name: the same rule
    const plain = await gem(undefined, { VOICE_LIVE_GEMINI_VOICE: '' }, [['fxbase', 'Fixture Base'], ['fxbasetwo', 'Fixture Base']])
    expect(names(plain)).toEqual(['Fixture Base', 'Fixture Base (2)'])
  })

  it('no answer ever has two equal names, over every search here (Marveen 94230)', async () => {
    const twins: Array<[string, string, string]> = [['de-de-fixture-twin-a', 'Fixture Twin', 'de-DE'], ['de-de-fixture-twin-b', 'Fixture Twin', 'de-DE']]
    for (const q of [undefined, 'fixture', 'a', 'de', 'twin', '-', 'e']) distinct(await gem(q, {}, [...ALL, ...twins]))
  })

  it('a long name gives way to the language code: within 64 characters, the code kept whole', async () => {
    const long = 'Ű'.repeat(64)
    const ge = await gem('de-de', {}, [...ALL, ['de-de-fixture-long', long, 'de-DE']])
    const row = ge.voices.find((v) => v.id === 'de-de-fixture-long')!
    expect(Array.from(row.name)).toHaveLength(64)
    expect(row.name.endsWith(`${SEP}de-DE`)).toBe(true)
  })

  it('a language code there but out of shape: not a base voice (a new code shape never floods the plain view), plain name, counted', async () => {
    // each id starts with its code, lowercase, where it has one: only the code's shape decides here
    const odd: Array<[string, string, string]> = [['xx-yy-fixture-odd', 'Fixture Odd', 'xx-YY\u0007'], ['de-de-fixture-under', 'Fixture Under', 'de_DE'],
      ['de-de-x-fixture-long', 'Fixture Long', 'de-DE-x']]
    const plain = await gem(undefined, {}, [...ALL, ...odd])
    expect(plain.voices.map((v) => v.id)).toEqual(['zephyr', 'achernar', 'achird', 'algenib', 'charon', 'kore', 'puck'])
    expect(plain.voices_more).toBe(true)
    expect(leftLines()).toContainEqual({ provider: 'gemini', list: 'voices', out_of_shape: 0, deprecated: 0, language_out_of_shape: 3 })
    // a search finds them, with the plain name: the code is not shown and not searched
    const hit = await gem('fixture', {}, [...ALL, ...odd])
    expect(hit.voices.filter((v) => odd.some(([id]) => id === v.id)).map((v) => [v.id, v.name])).toEqual([
      ['de-de-x-fixture-long', 'Fixture Long'], ['xx-yy-fixture-odd', 'Fixture Odd'], ['de-de-fixture-under', 'Fixture Under']])
    expect((await gem('de_DE', {}, [...ALL, ...odd])).voices).toEqual([])
  })

  it('a voice with no language code at all is a base voice; a code that is not a string is there, so not', async () => {
    const page = { voices: [{ id: 'fxnocode', display_name: 'Fixture No Code', type: 'prebuilt' },
      { id: 'fxnullcode', display_name: 'Fixture Null Code', type: 'prebuilt', language_code: null },
      { id: 'fxnumcode', display_name: 'Fixture Num Code', type: 'prebuilt', language_code: 7 }] }
    const { out } = await build({ provider: 'gemini' }, { set: { VOICE_LIVE_GEMINI_VOICE: '' }, b: { gv: [page] } })
    const ge = out.providers[0]
    expect(ge.voices).toEqual([{ id: 'fxnocode', name: 'Fixture No Code' }, { id: 'fxnullcode', name: 'Fixture Null Code' }])
    expect(ge.voices_more).toBe(true)
    expect(leftLines()).toEqual([{ provider: 'gemini', list: 'voices', out_of_shape: 0, deprecated: 0, language_out_of_shape: 1 }])
  })

  it('mxd takes the new names: the middle dot and the numbered guard, at the 64 limit (marveen-mxd src/dash.rs:169-170, 192)', async () => {
    // mxd's name rule is shown_text_ok: not empty, at most 64 characters, no char::is_control (Unicode Cc). U+00B7 is Po,
    // "(" and ")" are Ps and Pe, so only the length can refuse a name. The worst case here: a 64-character name, twice,
    // in a language, so the second row carries both the code and the " (2)".
    const long = 'Ű'.repeat(64)
    const twins: Array<[string, string, string]> = [['de-de-fixture-long-a', long, 'de-DE'], ['de-de-fixture-long-b', long, 'de-DE']]
    const ge = await gem('de-de', {}, [...ALL, ...twins])
    const rows = ge.voices.filter((v) => v.id.startsWith('de-de-fixture-long'))
    expect(rows.map((v) => [Array.from(v.name).length, v.name.endsWith(`${SEP}de-DE`), v.name.endsWith(`${SEP}de-DE (2)`)]))
      .toEqual([[64, true, false], [64, false, true]])
    expect(['\u00b7', '(', ')'].map((c) => /\p{Cc}/u.test(c))).toEqual([false, false, false])
    // the mirror bites: one character more and mxd refuses the whole answer
    const over = { default: null, providers: [{ ...ge, voices: [{ id: 'fxover', name: `${rows[1].name}x` }] }] }
    expect(mxdV2Ok(over)).toBe(false)
  })

  it('a row carries id and name only: the language and the base flag stay in the server', async () => {
    const ge = await gem('fixture')
    for (const v of ge.voices) expect(Object.keys(v).sort()).toEqual(['id', 'name'])
  })

  it('the save list still has every voice, a voice in a language included', async () => {
    const { d } = deps({ b: { gv: [gvPage(ALL)] } })
    const lists = await providerLists('gemini', GE_KEY, d)
    expect(lists.voices!.map((v) => v.id).sort()).toEqual(ALL.map(([id]) => id).sort())
  })
})
