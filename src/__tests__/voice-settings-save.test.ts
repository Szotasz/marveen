// GROMZOVOICEPICKER1208 (contract v3 D-F, v3.1): the save of the model, voice and transcription model the owner picks
// in the Gromzo app. No network and no real settings file: the store, the lists, the notice and the change log are
// fakes, and every write is recorded. The tests name the conditions they hold (Dani 39500, 40059, 40061; Samu 93508,
// 93539). Model ids are the public catalogue (see voice-options-v2.test.ts); voice ids are invented or public.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../logger.js'
import {
  SAVE_ERRORS, SAVE_RATE_MAX, SAVE_RATE_WINDOW_MS, VOICE_SAVE_KEYS, newVoiceSaveState, saveVoiceSettings, savedNotice,
  type SaveAnswer, type SettingsAsk, type VoiceSaveDeps,
} from '../web/voice-settings-save.js'
import type { SaveLists } from '../web/voice-options-v2.js'
import { VOICE_PROVIDER_ADAPTERS, issueVoiceToken, type VoiceCallContext } from '../web/voice-token.js'
import { serveOneVoiceRequest, type VoiceServeDeps } from '../web/voice-token-server.js'
import type { MxdDashReply } from '../web/mxd-dash.js'

// Not key shapes on purpose (the commit gate scans fixtures too).
const OA_KEY = 'fixture-oa-vault-value-0123'
const GE_KEY = 'fixture-ge-vault-value-0123'
const EL_KEY = 'fixture-el-vault-value-0123'
const VAULT: Record<string, string> = { 'oa-voice': OA_KEY, 'ge-voice': GE_KEY, 'el-voice': EL_KEY }

type Stored = Record<string, { value: string; overridden: boolean }>
const STORE: Stored = {
  VOICE_LIVE_OPENAI_VAULT_ID: { value: 'oa-voice', overridden: true },
  VOICE_LIVE_OPENAI_MODEL: { value: 'gpt-realtime-2.1', overridden: true },
  VOICE_LIVE_OPENAI_VOICE: { value: 'fixture-oa-b', overridden: true },
  VOICE_LIVE_OPENAI_VOICES: { value: 'fixture-oa-a, fixture-oa-c', overridden: true },
  // From .env, not an override: a rollback must remove the override again, not pin the value.
  VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL: { value: 'gpt-realtime-whisper', overridden: false },
  VOICE_LIVE_GEMINI_VAULT_ID: { value: 'ge-voice', overridden: true },
  VOICE_LIVE_GEMINI_MODEL: { value: 'gemini-4-live', overridden: true },
  VOICE_LIVE_GEMINI_VOICE: { value: 'Zephyr', overridden: true },
  VOICE_LIVE_ELEVENLABS_VAULT_ID: { value: 'el-voice', overridden: true },
  VOICE_LIVE_ELEVENLABS_AGENT_ID: { value: 'agent_fixture01', overridden: true },
}
const OA_LISTS: SaveLists = {
  models: ['gpt-live-1.1', 'gpt-realtime-1.5', 'gpt-realtime-2.1', 'gpt-realtime-2.1-mini'],
  transcribe: ['gpt-live-transcribe', 'gpt-realtime-whisper', 'gpt-transcribe'],
  voices: [{ id: 'fixture-oa-b', name: 'fixture-oa-b' }, { id: 'fixture-oa-a', name: 'fixture-oa-a' }, { id: 'fixture-oa-c', name: 'fixture-oa-c' }],
}
const GE_LISTS: SaveLists = {
  models: ['gemini-2.5-flash-native-audio-latest', 'gemini-3.8-live', 'gemini-4-live'],
  transcribe: null,
  voices: [{ id: 'zephyr', name: 'Zephyr' }, { id: 'kore', name: 'Kore' }, { id: 'am-et-assistant-1', name: 'Digital Assistant 1' }],
}

interface Rig {
  deps: VoiceSaveDeps
  store: Stored
  writes: Array<[string, string]>
  clears: string[]
  notices: string[]
  changes: Array<[string, string, string, string]>
  listReads: string[]
  now: { ms: number }
}
function rig(over: { store?: Stored; vault?: Record<string, string>; lists?: Record<string, SaveLists>; failWrite?: (key: string, value: string) => boolean; state?: VoiceSaveDeps['state'] } = {}): Rig {
  const store: Stored = JSON.parse(JSON.stringify({ ...STORE, ...over.store }))
  const vault = over.vault ?? VAULT
  const lists = over.lists ?? { openai: OA_LISTS, gemini: GE_LISTS }
  const r: Omit<Rig, 'deps'> = { store, writes: [], clears: [], notices: [], changes: [], listReads: [], now: { ms: Date.UTC(2026, 11, 9, 19, 0, 0) } }
  const deps: VoiceSaveDeps = {
    adapters: VOICE_PROVIDER_ADAPTERS,
    setting: (k) => store[k]?.value ?? '',
    secret: (id) => vault[id] ?? null,
    stored: (k) => store[k] ? { ...store[k] } : { value: '', overridden: false },
    write: (k, v) => {
      r.writes.push([k, v])
      if (over.failWrite?.(k, v)) return { ok: false }
      store[k] = { value: v, overridden: true }
      return { ok: true }
    },
    clear: (k) => { r.clears.push(k); store[k] = { value: STORE[k]?.overridden === false ? STORE[k].value : '', overridden: false }; return { ok: true } },
    lists: async (p, key) => { r.listReads.push(`${p}:${key === VAULT[`${p === 'openai' ? 'oa' : p === 'gemini' ? 'ge' : 'el'}-voice`] ? 'key' : 'other'}`); return lists[p] ?? { models: null, transcribe: null, voices: null } },
    notify: async (t) => { r.notices.push(t); return true },
    logChange: (k, a, b, actor) => { r.changes.push([k, a, b, actor]) },
    nowMs: () => r.now.ms,
    timeZone: 'Europe/Budapest',
    state: over.state ?? newVoiceSaveState(),
  }
  return { ...r, deps }
}
let errors: unknown[][] = []
let warns: unknown[][] = []
beforeEach(() => {
  errors = []
  warns = []
  vi.spyOn(logger, 'error').mockImplementation(((...a: unknown[]) => { errors.push(a) }) as never)
  vi.spyOn(logger, 'warn').mockImplementation(((...a: unknown[]) => { warns.push(a) }) as never)
})
afterEach(() => { vi.restoreAllMocks() })
let n = 0
const ask = (over: Partial<SettingsAsk> = {}): SettingsAsk => ({ id: (n++).toString(16).padStart(16, '0'), device: 'DEVICEFIX01', provider: 'openai', model: 'gpt-realtime-2.1', voice: 'fixture-oa-b', ...over })
const values = (r: Rig, p: 'openai' | 'gemini') => Object.fromEntries(Object.values(VOICE_SAVE_KEYS[p]).map((k) => [k, r.store[k].value]))
const nothingWritten = (r: Rig) => { expect(r.writes).toEqual([]); expect(r.clears).toEqual([]); expect(r.notices).toEqual([]); expect(r.changes).toEqual([]) }

describe('the save: what is written', () => {
  it('OpenAI model, voice and transcription model: written, one change line each, one notice, the answer names them', async () => {
    const r = rig()
    const out = await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5', voice: 'fixture-oa-a', transcribe: 'gpt-transcribe' }), r.deps)
    expect(out).toEqual({ saved: { unchanged: false, provider: 'openai', model: 'gpt-realtime-1.5', voice: 'fixture-oa-a', transcribe: 'gpt-transcribe' } })
    expect(r.writes).toEqual([['VOICE_LIVE_OPENAI_MODEL', 'gpt-realtime-1.5'], ['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-a'], ['VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL', 'gpt-transcribe']])
    expect(r.changes).toEqual([
      ['VOICE_LIVE_OPENAI_MODEL', 'gpt-realtime-2.1', 'gpt-realtime-1.5', 'gromzo-device:DEVICEFIX01'],
      ['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-b', 'fixture-oa-a', 'gromzo-device:DEVICEFIX01'],
      ['VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL', 'gpt-realtime-whisper', 'gpt-transcribe', 'gromzo-device:DEVICEFIX01'],
    ])
    expect(r.notices).toEqual([[
      'Élő hang: a telefonodról módosult a(z) openai szolgáltató beállítása.',
      'Modell: gpt-realtime-1.5 (eddig: gpt-realtime-2.1)',
      'Hang: fixture-oa-a (eddig: fixture-oa-b)',
      'Leirat-modell: gpt-transcribe (eddig: gpt-realtime-whisper)',
      'Idő: 2026. 12. 09. 20:00. Eszköz: DEVICEFIX01.',
      'Ha nem te voltál: a dashboard Beállítások oldalán állítsd vissza, és szólj.',
    ].join('\n')])
  })

  it('only the changed values are written and named', async () => {
    const r = rig()
    expect(await saveVoiceSettings(ask({ voice: 'fixture-oa-c' }), r.deps)).toMatchObject({ saved: { unchanged: false } })
    expect(r.writes).toEqual([['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-c']])
    expect(r.notices[0]).not.toContain('Modell:')
  })

  it('the notice names a Gemini voice by its shown name, not its id (Samu 93539 5.)', async () => {
    const r = rig()
    await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-4-live', voice: 'am-et-assistant-1' }), r.deps)
    expect(r.notices[0]).toContain('Hang: Digital Assistant 1 (eddig: Zephyr)')
    expect(r.notices[0]).not.toContain('am-et-assistant-1')
  })

  it('a value stored empty is named "nincs beállítva" in the notice', () => {
    const text = savedNotice('gemini', [{ what: 'voice', key: 'VOICE_LIVE_GEMINI_VOICE', before: '', overridden: false, after: 'kore' }], GE_LISTS.voices, 'D1', 'most')
    expect(text).toContain('Hang: Kore (eddig: nincs beállítva)')
  })

  it('VOICE_LIVE_PROVIDER, the vault ids and the voice lists are never written; no key name comes from the request', async () => {
    const r = rig()
    await saveVoiceSettings({ ...ask({ model: 'gpt-realtime-1.5' }), ...({ key: 'VOICE_LIVE_PROVIDER' } as object) } as SettingsAsk, r.deps)
    expect(r.writes.map(([k]) => k)).toEqual(['VOICE_LIVE_OPENAI_MODEL'])
    expect(VOICE_SAVE_KEYS).toEqual({
      openai: { model: 'VOICE_LIVE_OPENAI_MODEL', voice: 'VOICE_LIVE_OPENAI_VOICE', transcribe: 'VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL' },
      gemini: { model: 'VOICE_LIVE_GEMINI_MODEL', voice: 'VOICE_LIVE_GEMINI_VOICE' },
      elevenlabs: { voice: 'VOICE_LIVE_ELEVENLABS_VOICE' },
    })
  })
})

describe('the save: a missing transcription model is kept (card 40050 1., Dani 40059 5.)', () => {
  it('OpenAI without transcribe: the stored transcription model is byte-unchanged, and the answer carries none', async () => {
    const r = rig()
    const out = await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5' }), r.deps)
    expect(out).toEqual({ saved: { unchanged: false, provider: 'openai', model: 'gpt-realtime-1.5', voice: 'fixture-oa-b' } })
    expect(r.store.VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL).toEqual({ value: 'gpt-realtime-whisper', overridden: false })
    expect(r.writes.map(([k]) => k)).not.toContain('VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL')
    expect(r.clears).toEqual([])
  })

  it('and the token is still issued with the stored transcription model', async () => {
    const r = rig()
    await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5' }), r.deps)
    const bodies: string[] = []
    const call: VoiceCallContext = { agentName: 'Lucy', team: [], nowMs: r.now.ms, timeZone: 'UTC' }
    const grant = await issueVoiceToken({ agent: 'lucy', provider: 'openai' }, {
      adapters: VOICE_PROVIDER_ADAPTERS, setting: (k) => r.store[k]?.value ?? '', secret: (id) => VAULT[id] ?? null, call: () => call,
      fetch: async (_url, init) => { bodies.push(init.body ?? ''); return { status: 200, json: async () => ({ value: 'ek_fixture', expires_at: Math.floor(r.now.ms / 1000) + 60 }) } },
    })
    expect(grant.provider).toBe('openai')
    expect(bodies[0]).toContain('"gpt-realtime-whisper"')
    expect(bodies[0]).toContain('"gpt-realtime-1.5"')
  })
})

describe('the save: the triple is one unit (Dani 39500 4., 40059 4.)', () => {
  it('a failed transcription write restores the model and the voice; nothing is reported as saved', async () => {
    const r = rig({ failWrite: (k) => k === 'VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL' })
    const before = values(r, 'openai')
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5', voice: 'fixture-oa-a', transcribe: 'gpt-transcribe' }), r.deps)).toEqual({ error: 'write_failed' })
    expect(values(r, 'openai')).toEqual(before)
    expect(r.writes).toEqual([
      ['VOICE_LIVE_OPENAI_MODEL', 'gpt-realtime-1.5'], ['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-a'], ['VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL', 'gpt-transcribe'],
      ['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-b'], ['VOICE_LIVE_OPENAI_MODEL', 'gpt-realtime-2.1'],
    ])
    expect(r.notices).toEqual([])
    expect(r.changes).toEqual([])
  })

  it('a restore that fails too is not silent: an error line with the key, its change line, and a notice of what stayed changed (Samu 93591 1.)', async () => {
    const r = rig({ failWrite: (k, v) => k === 'VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL' || (k === 'VOICE_LIVE_OPENAI_VOICE' && v === 'fixture-oa-b') })
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5', voice: 'fixture-oa-a', transcribe: 'gpt-transcribe' }), r.deps)).toEqual({ error: 'write_failed' })
    expect(values(r, 'openai')).toMatchObject({ VOICE_LIVE_OPENAI_MODEL: 'gpt-realtime-2.1', VOICE_LIVE_OPENAI_VOICE: 'fixture-oa-a' })
    expect(errors).toEqual([[{ provider: 'openai', device: 'DEVICEFIX01', keys: ['VOICE_LIVE_OPENAI_VOICE'] }, 'voice settings: a failed save left settings changed']])
    expect(r.changes).toEqual([['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-b', 'fixture-oa-a', 'gromzo-device:DEVICEFIX01']])
    expect(r.notices).toEqual([[
      'Élő hang: a telefonodról indított mentés a(z) openai szolgáltatónál félbemaradt, és nem sikerült mindent visszaállítani.',
      'Megváltozva maradt:',
      'Hang: fixture-oa-a (eddig: fixture-oa-b)',
      'Idő: 2026. 12. 09. 20:00. Eszköz: DEVICEFIX01.',
      'A dashboard Beállítások oldalán nézd meg, és állítsd be, amit szeretnél.',
    ].join('\n')])
  })

  it('a removal that answers not ok, or throws, is a failed restore too', async () => {
    for (const clear of [() => ({ ok: false }), () => { throw new Error('disk') }]) {
      errors = []
      const r = rig({ failWrite: (k) => k === 'VOICE_LIVE_OPENAI_VOICE' })
      r.store.VOICE_LIVE_OPENAI_MODEL = { value: 'gpt-realtime-2.1', overridden: false }
      r.deps.clear = clear
      expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5', voice: 'fixture-oa-a' }), r.deps)).toEqual({ error: 'write_failed' })
      expect(errors.map(([o]) => (o as { keys: string[] }).keys)).toEqual([['VOICE_LIVE_OPENAI_MODEL']])
      expect(r.notices[0]).toContain('Modell: gpt-realtime-1.5 (eddig: gpt-realtime-2.1)')
    }
  })

  it('a value that was not an override is restored by removing the override, not by pinning it', async () => {
    const r = rig({ failWrite: (k) => k === 'VOICE_LIVE_OPENAI_VOICE' })
    r.store.VOICE_LIVE_OPENAI_MODEL = { value: 'gpt-realtime-2.1', overridden: false }
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5', voice: 'fixture-oa-a' }), r.deps)).toEqual({ error: 'write_failed' })
    expect(r.clears).toEqual(['VOICE_LIVE_OPENAI_MODEL'])
    expect(r.writes.filter(([k]) => k === 'VOICE_LIVE_OPENAI_MODEL')).toEqual([['VOICE_LIVE_OPENAI_MODEL', 'gpt-realtime-1.5']])
  })

  it('a write that throws is a failed write too', async () => {
    const r = rig()
    const write = r.deps.write
    r.deps.write = (k, v) => { if (k === 'VOICE_LIVE_OPENAI_VOICE' && v === 'fixture-oa-a') throw new Error('disk'); return write(k, v) }
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5', voice: 'fixture-oa-a' }), r.deps)).toEqual({ error: 'write_failed' })
    expect(r.store.VOICE_LIVE_OPENAI_MODEL.value).toBe('gpt-realtime-2.1')
  })
})

describe('the save: the keep exemption (Dani 40059 a-c)', () => {
  const OFF = { VOICE_LIVE_OPENAI_MODEL: { value: 'gpt-realtime-legacy', overridden: true } }
  it('a stored model off the list, kept, with a voice change from the list: saved', async () => {
    const r = rig({ store: OFF })
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-legacy', voice: 'fixture-oa-a' }), r.deps)).toMatchObject({ saved: { unchanged: false, model: 'gpt-realtime-legacy' } })
    expect(r.writes).toEqual([['VOICE_LIVE_OPENAI_VOICE', 'fixture-oa-a']])
  })

  it('the same model one byte different: unknown_model, nothing written', async () => {
    const r = rig({ store: OFF })
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-legacz', voice: 'fixture-oa-a' }), r.deps)).toEqual({ error: 'unknown_model' })
    nothingWritten(r)
  })

  it('a kept model off the list with a new voice off the list: unknown_voice, nothing written', async () => {
    const r = rig({ store: OFF })
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-legacy', voice: 'fixture-oa-z' }), r.deps)).toEqual({ error: 'unknown_voice' })
    nothingWritten(r)
  })

  it('no trim: a stored value with a space is not the same value, and is measured against the list', async () => {
    const r = rig({ store: { VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL: { value: ' gpt-realtime-legacy', overridden: true } } })
    expect(await saveVoiceSettings(ask({ transcribe: 'gpt-realtime-legacy' }), r.deps)).toEqual({ error: 'unknown_transcribe' })
    nothingWritten(r)
  })

  it('nothing stored: no exemption', async () => {
    const r = rig({ store: { VOICE_LIVE_GEMINI_MODEL: { value: '', overridden: false } } })
    expect(await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-9-unlisted', voice: 'Zephyr' }), r.deps)).toEqual({ error: 'unknown_model' })
    nothingWritten(r)
  })

  it('Gemini "Zephyr" stored: a bare model change keeps it (byte-identical); the list id "zephyr" is a change and is written', async () => {
    const r = rig()
    expect(await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-3.8-live', voice: 'Zephyr' }), r.deps)).toMatchObject({ saved: { unchanged: false } })
    expect(r.writes).toEqual([['VOICE_LIVE_GEMINI_MODEL', 'gemini-3.8-live']])
    await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-3.8-live', voice: 'zephyr' }), r.deps)
    expect(r.writes[1]).toEqual(['VOICE_LIVE_GEMINI_VOICE', 'zephyr'])
  })

  it('everything unchanged: unchanged, no write, no notice, no list read (Dani 39500 7.)', async () => {
    const r = rig()
    expect(await saveVoiceSettings(ask({ transcribe: 'gpt-realtime-whisper' }), r.deps)).toEqual({ saved: { unchanged: true, provider: 'openai', model: 'gpt-realtime-2.1', voice: 'fixture-oa-b', transcribe: 'gpt-realtime-whisper' } })
    nothingWritten(r)
    expect(r.listReads).toEqual([])
  })

  it('the exemption skips the list only: the rate limit still counts an unchanged save', async () => {
    const r = rig()
    for (let i = 0; i < SAVE_RATE_MAX; i++) await saveVoiceSettings(ask(), r.deps)
    expect(await saveVoiceSettings(ask(), r.deps)).toEqual({ error: 'rate_limited' })
  })
})

describe('the save: refusals, each with nothing written', () => {
  it('ElevenLabs WITH a model: not_choosable, whatever the voice, no list read (Dani 40061 3., 42470 c; the model-less save: voice-elevenlabs-choice.test.ts)', async () => {
    for (const voice of ['Fx0aBcDeFgHiJkLmNoPq', 'Zephyr']) {
      const r = rig()
      expect(await saveVoiceSettings(ask({ provider: 'elevenlabs', model: 'eleven-model', voice }), r.deps)).toEqual({ error: 'not_choosable' })
      nothingWritten(r)
      expect(r.listReads).toEqual([])
    }
  })

  it('a transcription model for Gemini: refused, nothing written (Dani 40059 2.)', async () => {
    const r = rig()
    expect(await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-4-live', voice: 'Zephyr', transcribe: 'gpt-transcribe' }), r.deps)).toEqual({ error: 'not_choosable' })
    nothingWritten(r)
  })

  it('no key in the vault: no_key (the vault id names nothing, or nothing is named)', async () => {
    let r = rig({ vault: {} })
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5' }), r.deps)).toEqual({ error: 'no_key' })
    nothingWritten(r)
    r = rig({ store: { VOICE_LIVE_GEMINI_VAULT_ID: { value: '', overridden: false } } })
    expect(await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-3.8-live', voice: 'Zephyr' }), r.deps)).toEqual({ error: 'no_key' })
    nothingWritten(r)
  })

  it('a key without a live provider may still save (Dani 39500 b): the model is all OpenAI needs here', async () => {
    const r = rig({ store: { VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL: { value: '', overridden: false } } })
    expect(await saveVoiceSettings(ask({ transcribe: 'gpt-live-transcribe' }), r.deps)).toMatchObject({ saved: { unchanged: false } })
    expect(r.writes).toEqual([['VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL', 'gpt-live-transcribe']])
  })

  it('off the list: unknown_model, unknown_voice, unknown_transcribe', async () => {
    for (const [a, code] of [[{ model: 'gpt-realtime' }, 'unknown_model'], [{ voice: 'fixture-oa-z' }, 'unknown_voice'], [{ transcribe: 'whisper-1' }, 'unknown_transcribe']] as const) {
      const r = rig()
      expect(await saveVoiceSettings(ask(a), r.deps)).toEqual({ error: code })
      nothingWritten(r)
    }
  })

  it('a voice out of the provider shape is unknown_voice before any list (OpenAI voices are lowercase)', async () => {
    const r = rig()
    expect(await saveVoiceSettings(ask({ voice: 'Fixture-oa-a' }), r.deps)).toEqual({ error: 'unknown_voice' })
    expect(r.listReads).toEqual([])
    nothingWritten(r)
  })

  it('a list that cannot be read: list_unavailable for a value that needs it, no regex-only fallback', async () => {
    const down: SaveLists = { models: null, transcribe: null, voices: OA_LISTS.voices }
    for (const a of [{ model: 'gpt-realtime-1.5' }, { transcribe: 'gpt-transcribe' }]) {
      const r = rig({ lists: { openai: down } })
      expect(await saveVoiceSettings(ask(a), r.deps)).toEqual({ error: 'list_unavailable' })
      nothingWritten(r)
    }
    const r = rig({ lists: { gemini: { ...GE_LISTS, voices: null } } })
    expect(await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-4-live', voice: 'kore' }), r.deps)).toEqual({ error: 'list_unavailable' })
    nothingWritten(r)
    // A value that needs no list is not held up by one that cannot be read.
    const kept = rig({ lists: { openai: down } })
    expect(await saveVoiceSettings(ask({ voice: 'fixture-oa-a' }), kept.deps)).toMatchObject({ saved: { unchanged: false } })
  })

  it('an empty voice list is no choice: not_choosable for a new voice', async () => {
    const r = rig({ lists: { gemini: { ...GE_LISTS, voices: [] } } })
    expect(await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-4-live', voice: 'kore' }), r.deps)).toEqual({ error: 'not_choosable' })
    nothingWritten(r)
  })

  it('the lists are read with this provider key', async () => {
    const r = rig()
    await saveVoiceSettings(ask({ provider: 'gemini', model: 'gemini-3.8-live', voice: 'Zephyr' }), r.deps)
    expect(r.listReads).toEqual(['gemini:key'])
  })
})

describe('the save: rate, idempotency, codes', () => {
  it('per device, SAVE_RATE_MAX in the window; another device has its own count; the window ends', async () => {
    const r = rig()
    for (let i = 0; i < SAVE_RATE_MAX; i++) expect(await saveVoiceSettings(ask({ voice: i % 2 ? 'fixture-oa-a' : 'fixture-oa-c' }), r.deps)).toHaveProperty('saved')
    expect(await saveVoiceSettings(ask({ voice: 'fixture-oa-b' }), r.deps)).toEqual({ error: 'rate_limited' })
    expect(await saveVoiceSettings(ask({ device: 'DEVICEFIX02' }), r.deps)).toHaveProperty('saved')
    r.now.ms += SAVE_RATE_WINDOW_MS
    expect(await saveVoiceSettings(ask({ voice: 'fixture-oa-b' }), r.deps)).toHaveProperty('saved')
    expect(r.writes).toHaveLength(SAVE_RATE_MAX + 1)
  })

  it('the same request id: the same answer, one write, one count', async () => {
    const r = rig()
    const a = ask({ model: 'gpt-realtime-1.5' })
    const first = await saveVoiceSettings(a, r.deps)
    r.store.VOICE_LIVE_OPENAI_MODEL = { value: 'gpt-realtime-2.1', overridden: true }
    expect(await saveVoiceSettings(a, r.deps)).toEqual(first)
    expect(r.writes).toHaveLength(1)
    expect(r.notices).toHaveLength(1)
    for (let i = 1; i < SAVE_RATE_MAX; i++) await saveVoiceSettings(ask(), r.deps)
    expect(await saveVoiceSettings(ask(), r.deps)).toEqual({ error: 'rate_limited' })
  })

  it('a save that throws is write_failed, and the same id gets that answer again without a second try', async () => {
    const r = rig()
    let reads = 0
    r.deps.lists = async () => { reads++; throw new Error('list read blew up') }
    const a = ask({ model: 'gpt-realtime-1.5' })
    expect(await saveVoiceSettings(a, r.deps)).toEqual({ error: 'write_failed' })
    expect(await saveVoiceSettings(a, r.deps)).toEqual({ error: 'write_failed' })
    expect(reads).toBe(1)
    nothingWritten(r)
  })

  it('the answer does not wait for the notice; a notice that never ends still lets the save answer (Samu 93591 2.)', async () => {
    const r = rig()
    let asked = 0
    r.deps.notify = () => { asked++; return new Promise(() => undefined) }
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5' }), r.deps)).toMatchObject({ saved: { unchanged: false } })
    expect(asked).toBe(1)
  })

  it('a notice that fails, or throws, is a warning line, and the answer is still saved', async () => {
    for (const notify of [() => Promise.reject(new Error('slack down')), () => { throw new Error('slack gone') }]) {
      warns = []
      const r = rig()
      r.deps.notify = notify
      expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5' }), r.deps)).toMatchObject({ saved: { unchanged: false } })
      await new Promise((res) => setTimeout(res, 0))
      expect(warns).toEqual([[{ notice: 'saved', err: expect.stringMatching(/^slack /) }, 'voice settings: the owner notice failed']])
    }
  })

  it('a failed notice does not undo the write or change the answer', async () => {
    const r = rig()
    r.deps.notify = async () => { throw new Error('slack down') }
    expect(await saveVoiceSettings(ask({ model: 'gpt-realtime-1.5' }), r.deps)).toMatchObject({ saved: { unchanged: false } })
    expect(r.store.VOICE_LIVE_OPENAI_MODEL.value).toBe('gpt-realtime-1.5')
  })

  it('the codes are mxd SETTINGS_ERRORS exactly (marveen-mxd voice_token.rs, #119)', () => {
    expect([...SAVE_ERRORS]).toEqual(['no_key', 'not_choosable', 'unknown_model', 'unknown_voice', 'list_unavailable', 'rate_limited', 'busy', 'write_failed', 'unknown_transcribe'])
  })
})

describe('the server: a settings request', () => {
  const ID = '0123456789abcdef'
  const GOOD = { id: ID, kind: 'settings', v: 1, device: 'DEVICEFIX01', provider: 'openai', model: 'gpt-realtime-1.5', voice: 'fixture-oa-b' }
  function serve(request: unknown, answer: SaveAnswer = { saved: { unchanged: false, provider: 'openai', model: 'gpt-realtime-1.5', voice: 'fixture-oa-b' } }) {
    const calls: Array<Record<string, unknown>> = []
    const asks: SettingsAsk[] = []
    const replies: MxdDashReply[] = [{ ok: true, request }, { ok: true }]
    const d: VoiceServeDeps = {
      call: async (q) => { calls.push(q); return replies.shift()! },
      enabled: () => true,
      issue: async () => { throw new Error('no token here') },
      options: async () => { throw new Error('no list here') },
      optionsV2: async () => { throw new Error('no list here') },
      save: async (a) => { asks.push(a); return answer },
      mainAgentId: 'marveen',
      record: () => {},
    }
    return { d, calls, asks }
  }

  it('is read field by field and answered with what was saved', async () => {
    const s = serve({ ...GOOD, transcribe: 'gpt-transcribe' })
    expect(await serveOneVoiceRequest(s.d)).toBe('saved')
    expect(s.asks).toEqual([{ id: ID, device: 'DEVICEFIX01', provider: 'openai', model: 'gpt-realtime-1.5', voice: 'fixture-oa-b', transcribe: 'gpt-transcribe' }])
    expect(s.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, saved: { unchanged: false, provider: 'openai', model: 'gpt-realtime-1.5', voice: 'fixture-oa-b' } })
  })

  it('a refusal goes back as the code alone', async () => {
    const s = serve(GOOD, { error: 'unknown_model' })
    expect(await serveOneVoiceRequest(s.d)).toBe('refused')
    expect(s.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, error: 'unknown_model' })
  })

  it('a field out of mxd shape, or a transcription model for another provider, is not served: no save, no answer', async () => {
    for (const bad of [{ v: 2 }, { device: 'bad device' }, { device: undefined }, { provider: 'Open' }, { model: 'GPT' }, { voice: '9x' },
      { transcribe: 'GPT' }, { provider: 'gemini', model: 'gemini-4-live', voice: 'Zephyr', transcribe: 'gpt-transcribe' }]) {
      const s = serve({ ...GOOD, ...bad })
      expect(await serveOneVoiceRequest(s.d)).toBe('bad_reply')
      expect(s.asks).toEqual([])
      expect(s.calls).toHaveLength(1)
    }
  })

  it('the answer that did not reach mxd is not_delivered', async () => {
    const s = serve(GOOD)
    s.d.call = (async (q: Record<string, unknown>) => (q.verb === 'voice_request_wait' ? { ok: true, request: GOOD } : { ok: false, error: 'unknown_request' })) as VoiceServeDeps['call']
    expect(await serveOneVoiceRequest(s.d)).toBe('not_delivered')
  })
})
