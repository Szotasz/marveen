// OPENAIVOICEDEFAULT1210: while VOICE_LIVE_OPENAI_VOICES is empty, OpenAI's documented Realtime voices are the
// choosable list; a non-empty setting replaces them; the configured voice is always first and once. The list is built
// in one place (openAiVoices) and the three readers give the same answer: the app's version 2 list, the save's list
// and the token issuer's check. The default names are the subject here, so they are written out (owner request,
// 2026-12-10); every other fixture is invented. No network: every provider call is a stub.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../logger.js'
import {
  OPENAI_DEFAULT_VOICES, OPENAI_VOICE_RE, VOICE_PROVIDER_ADAPTERS, VoiceTokenError, issueVoiceToken, openAiVoices,
  type VoiceCallContext, type VoiceFetch,
} from '../web/voice-token.js'
import { buildVoiceOptionsV2, newVoiceListsCache, providerLists, type VoiceOptionsV2Deps } from '../web/voice-options-v2.js'
import { newVoiceListCache } from '../web/voice-options.js'
import { getSettingDefinition } from '../config-registry.js'
import { newVoiceSaveState, saveVoiceSettings, type VoiceSaveDeps } from '../web/voice-settings-save.js'

// Not key shapes on purpose (the commit gate scans fixtures too).
const OA_KEY = 'fixture-oa-vault-value-0123'
const DOCUMENTED = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']
const BASE: Record<string, string> = {
  VOICE_LIVE_OPENAI_VAULT_ID: 'oa-voice',
  VOICE_LIVE_OPENAI_MODEL: 'fixture-realtime-model',
  VOICE_LIVE_OPENAI_VOICE: 'fixture-voice',
  VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL: 'fixture-transcribe-model',
  VOICE_LIVE_OPENAI_VOICES: '',
}
const settings = (over: Record<string, string> = {}) => {
  const all: Record<string, string> = { ...BASE, ...over }
  return (k: string) => all[k] ?? ''
}
const vault = (id: string) => (id === 'oa-voice' ? OA_KEY : null)
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const CALL: VoiceCallContext = { agentName: 'Lucy', team: ['Lucy'], nowMs: NOW, timeZone: 'Europe/Budapest' }

// The model list read (the version 2 list and the save both read it) and the client secret mint.
const minted: string[] = []
const fetchStub: VoiceFetch = async (url, init) => {
  if (url.startsWith('https://api.openai.com/v1/models')) {
    return { status: 200, json: async () => ({ object: 'list', data: [{ id: 'fixture-realtime-model', object: 'model' }] }) }
  }
  if (url === 'https://api.openai.com/v1/realtime/client_secrets') {
    minted.push(JSON.parse(init.body ?? '{}').session.audio.output.voice)
    return { status: 200, json: async () => ({ value: 'ek_fixture', expires_at: Math.floor(NOW / 1000) + 60 }) }
  }
  throw new Error(`unexpected url ${url}`)
}
const v2deps = (over: Record<string, string> = {}): VoiceOptionsV2Deps => ({
  adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault, fetch: fetchStub,
  nowMs: () => NOW, cache: newVoiceListCache(), lists: newVoiceListsCache(),
})
const issue = (voice: string, over: Record<string, string> = {}) =>
  issueVoiceToken({ agent: 'lucy', provider: 'openai', voice }, { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault, fetch: fetchStub, call: () => CALL })
const code = async (p: Promise<unknown>) => p.then(() => 'resolved', (e) => (e instanceof VoiceTokenError ? e.code : `other:${String(e)}`))

beforeEach(() => {
  minted.length = 0
  vi.spyOn(logger, 'info').mockImplementation((() => {}) as never)
})
afterEach(() => { vi.restoreAllMocks() })

describe('the documented default list', () => {
  it('is the ten Realtime voices of the documentation, each in the setting shape', () => {
    expect([...OPENAI_DEFAULT_VOICES]).toEqual(DOCUMENTED)
    for (const v of OPENAI_DEFAULT_VOICES) expect(OPENAI_VOICE_RE.test(v)).toBe(true)
  })

  it('the setting description says what an empty value means now', () => {
    const d = getSettingDefinition('VOICE_LIVE_OPENAI_VOICES')?.description ?? ''
    expect(d).not.toContain('Üresen csak a beállított hang választható')
    for (const v of DOCUMENTED) expect(d).toContain(v)
  })
})

describe('openAiVoices, the one source', () => {
  it('empty setting: the configured voice first, then the documented list', () => {
    expect(openAiVoices(settings())).toEqual(['fixture-voice', ...DOCUMENTED])
  })

  it('empty setting, a configured voice that is on the list: first, and once', () => {
    const out = openAiVoices(settings({ VOICE_LIVE_OPENAI_VOICE: 'coral' }))
    expect(out[0]).toBe('coral')
    expect(out.filter((v) => v === 'coral')).toHaveLength(1)
    expect(out).toHaveLength(DOCUMENTED.length)
    expect(new Set(out)).toEqual(new Set(DOCUMENTED))
  })

  it('a whitespace-only setting counts as empty', () => {
    expect(openAiVoices(settings({ VOICE_LIVE_OPENAI_VOICES: '   ' }))).toEqual(['fixture-voice', ...DOCUMENTED])
  })

  it('a non-empty setting replaces the documented list: the configured voice and the setting only', () => {
    expect(openAiVoices(settings({ VOICE_LIVE_OPENAI_VOICES: 'fixture-a, fixture-b' }))).toEqual(['fixture-voice', 'fixture-a', 'fixture-b'])
  })

  it('a setting that does not parse offers the configured voice only, not the documented list', () => {
    expect(openAiVoices(settings({ VOICE_LIVE_OPENAI_VOICES: 'Not A Voice' }))).toEqual(['fixture-voice'])
  })

  it('no configured voice: nothing to choose (OpenAI is not configured then)', () => {
    expect(openAiVoices(settings({ VOICE_LIVE_OPENAI_VOICE: '' }))).toEqual([])
  })
})

describe('the three readers give the same list', () => {
  it('the app list (version 2), the save list and the token adapter agree, empty setting', async () => {
    const want = ['fixture-voice', ...DOCUMENTED]
    const list = await buildVoiceOptionsV2({ provider: 'openai' }, v2deps())
    const oa = list.providers.find((p) => p.id === 'openai')
    expect(oa?.voice_choice).toBe(true)
    expect(oa?.voice).toBe('fixture-voice')
    // the configured voice first, the rest in the list's own name order
    expect(oa?.voices?.map((v) => v.id)).toEqual(['fixture-voice', ...[...DOCUMENTED].sort()])
    const save = await providerLists('openai', OA_KEY, v2deps())
    expect(save.voices?.map((v) => v.id)).toEqual(want)
    const adapter = VOICE_PROVIDER_ADAPTERS.find((a) => a.id === 'openai')
    expect(adapter?.voices?.(settings())).toEqual(want)
  })

  it('with a non-empty setting none of the three offers a documented voice', async () => {
    const over = { VOICE_LIVE_OPENAI_VOICES: 'fixture-a' }
    const list = await buildVoiceOptionsV2({ provider: 'openai' }, v2deps(over))
    expect(list.providers.find((p) => p.id === 'openai')?.voices?.map((v) => v.id)).toEqual(['fixture-voice', 'fixture-a'])
    expect((await providerLists('openai', OA_KEY, v2deps(over))).voices?.map((v) => v.id)).toEqual(['fixture-voice', 'fixture-a'])
    expect(VOICE_PROVIDER_ADAPTERS.find((a) => a.id === 'openai')?.voices?.(settings(over))).toEqual(['fixture-voice', 'fixture-a'])
  })
})

// The save as the live wiring builds it: its lists come from providerLists (voice-token-live.ts).
function saveRig(over: Record<string, string> = {}) {
  const store: Record<string, { value: string; overridden: boolean }> = {}
  for (const [k, v] of Object.entries({ ...BASE, ...over })) store[k] = { value: v, overridden: true }
  const writes: Array<[string, string]> = []
  const deps: VoiceSaveDeps = {
    adapters: VOICE_PROVIDER_ADAPTERS,
    setting: (k) => store[k]?.value ?? '',
    secret: vault,
    stored: (k) => (store[k] ? { ...store[k] } : { value: '', overridden: false }),
    write: (k, v) => { writes.push([k, v]); store[k] = { value: v, overridden: true }; return { ok: true } },
    clear: (k) => { store[k] = { value: '', overridden: false }; return { ok: true } },
    lists: (provider, key) => providerLists(provider, key, v2deps(over)),
    notify: async () => true,
    logChange: () => {},
    nowMs: () => NOW,
    timeZone: 'Europe/Budapest',
    state: newVoiceSaveState(),
  }
  return { deps, writes }
}
let n = 0
const ask = (voice: string) => ({ id: (n++).toString(16).padStart(16, '0'), device: 'DEVICEFIX01', provider: 'openai', model: 'fixture-realtime-model', voice })

describe('the save', () => {
  it('empty setting: a documented voice is saved', async () => {
    const r = saveRig()
    expect(await saveVoiceSettings(ask('marin'), r.deps)).toMatchObject({ saved: { unchanged: false } })
    expect(r.writes).toContainEqual(['VOICE_LIVE_OPENAI_VOICE', 'marin'])
  })

  it('empty setting: a voice off the list is refused and nothing is written', async () => {
    const r = saveRig()
    expect(await saveVoiceSettings(ask('fixture-off-list'), r.deps)).toEqual({ error: 'unknown_voice' })
    expect(r.writes).toEqual([])
  })

  it('non-empty setting: a documented voice is refused', async () => {
    const r = saveRig({ VOICE_LIVE_OPENAI_VOICES: 'fixture-a' })
    expect(await saveVoiceSettings(ask('marin'), r.deps)).toEqual({ error: 'unknown_voice' })
    expect(r.writes).toEqual([])
  })
})

describe('the token issuer', () => {
  it('empty setting: a documented voice is minted into the session', async () => {
    expect(await code(issue('ballad'))).toBe('resolved')
    expect(minted).toEqual(['ballad'])
  })

  it('empty setting: a voice off the list is refused before any provider call', async () => {
    expect(await code(issue('fixture-off-list'))).toBe('voice_not_allowed')
    expect(minted).toEqual([])
  })

  it('non-empty setting: a documented voice is refused', async () => {
    expect(await code(issue('ballad', { VOICE_LIVE_OPENAI_VOICES: 'fixture-a' }))).toBe('voice_not_allowed')
    expect(minted).toEqual([])
  })
})
