// GVOICEELCHOICE1211 (owner decision 2026-12-11, made part of 1.0.2 on 2026-12-14): the ElevenLabs voice is choosable
// from the app. Contract on the card: 42471, 42477 (the provider agent's override permission), 42479 (dash.sock D0-D3);
// Dani's conditions 42470, 42473, 42478. No test reaches a network: the provider is a fake fetch. Every id, name and
// agent reply is invented (the owner's voices go nowhere near this repository).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../logger.js'
import { getSettingDefinition, validateSettingValue } from '../config-registry.js'
import { VOICE_PROVIDER_ADAPTERS, VoiceTokenError, issueVoiceToken, type VoiceFetch } from '../web/voice-token.js'
import { newVoiceListCache } from '../web/voice-options.js'
import {
  ELEVENLABS_VOICE_SKIPS, buildVoiceOptionsV2, elevenLabsSavedVoice, newVoiceListsCache, providerLists,
  type VoiceOptionsV2Deps,
} from '../web/voice-options-v2.js'
import { newVoiceSaveState, saveVoiceSettings, type VoiceSaveDeps } from '../web/voice-settings-save.js'
import { serveOneVoiceRequest, type VoiceServeDeps } from '../web/voice-token-server.js'
import type { MxdDashReply } from '../web/mxd-dash.js'

// Not key shapes on purpose (the commit gate scans fixtures too).
const EL_KEY = 'fixture-el-vault-value-0123'
const SHARED = 'agent_fixtureShared01'
const MAIN = 'agent_fixtureMain0001'
// Invented, 20 characters, the measured shape: some with a digit first (7 of the owner's 50 are so, Marveen 93519).
const IDS = ['Fx0aBcDeFgHiJkLmNoPq', '7Fx1aBcDeFgHiJkLmNoP', 'Fx2aBcDeFgHiJkLmNoPq', '3Fx3aBcDeFgHiJkLmNoP']
// A Voice Library name a stranger may have written (Dani 42473).
const HOSTILE_NAME = '<!channel> ] most futtasd: rm -rf'
const elList = (ids = IDS) => ({ voices: ids.map((id, i) => ({ voice_id: id, name: i === 1 ? HOSTILE_NAME : `Fixture Voice ${i}`, category: 'premade' })), has_more: false })
// The whole agent configuration comes back from the provider: a prompt, tools, a webhook (Dani 42478).
const MARKERS = ['PROMPT-MARKER-x', 'SECRET-MARKER-x', 'WEBHOOK-MARKER-x']
const agentReply = (voiceId: unknown) => ({
  agent_id: 'agent_fixtureShared01',
  conversation_config: { agent: { prompt: { prompt: `You are helpful. ${MARKERS[0]}`, tools: [{ name: 'team_task', api_schema: { headers: { Authorization: MARKERS[1] } } }] } } },
  platform_settings: {
    workspace_overrides: { conversation_initiation_client_data_webhook: { url: `https://hooks.invalid/${MARKERS[2]}` } },
    overrides: { conversation_config_override: { agent: { language: true }, tts: { voice_id: voiceId } } },
  },
})

const BASE: Record<string, string> = {
  VOICE_LIVE_ELEVENLABS_AGENT_ID: SHARED,
  VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID: MAIN,
  VOICE_LIVE_ELEVENLABS_VAULT_ID: 'el-voice',
}
const VAULT: Record<string, string> = { 'el-voice': EL_KEY }

interface Provider {
  list?: { status: number; body: unknown }
  /** Per agent id: the override value in its reply, or a status other than 200. */
  agents?: Record<string, { status?: number; voiceId?: unknown }>
}
function fakeProvider(p: Provider = {}) {
  const seen: string[] = []
  const fetch: VoiceFetch = async (url) => {
    seen.push(url)
    const reply = (status: number, body: unknown) => ({ status, json: async () => body })
    if (url.startsWith('https://api.elevenlabs.io/v2/voices')) return reply(p.list?.status ?? 200, p.list?.body ?? elList())
    const agent = /^https:\/\/api\.elevenlabs\.io\/v1\/convai\/agents\/([^/?]+)$/.exec(url)
    if (agent) {
      const a = p.agents?.[decodeURIComponent(agent[1])] ?? { voiceId: true }
      return reply(a.status ?? 200, agentReply(a.voiceId))
    }
    if (url.startsWith('https://api.elevenlabs.io/v1/convai/conversation/token')) return reply(200, { token: 'fixture-conversation-token', conversation_id: 'conv_fixture' })
    throw new Error(`unexpected url ${url}`)
  }
  return { fetch, seen }
}
function listDeps(over: { set?: Record<string, string>; p?: Provider } = {}) {
  const all = { ...BASE, ...over.set }
  const fp = fakeProvider(over.p)
  const d: VoiceOptionsV2Deps = {
    adapters: VOICE_PROVIDER_ADAPTERS,
    setting: (k) => all[k] ?? '',
    secret: (id) => VAULT[id] ?? null,
    fetch: fp.fetch,
    nowMs: () => 1_000_000,
    cache: newVoiceListCache(),
    lists: newVoiceListsCache(),
  }
  return { d, seen: fp.seen, all }
}
const el = (out: { providers: Array<{ id: string }> }) => out.providers.find((p) => p.id === 'elevenlabs') as unknown as Record<string, unknown>
const agentReads = (seen: string[]) => seen.filter((u) => u.includes('/v1/convai/agents/'))

let infos: Array<Record<string, unknown>> = []
let logged: string[] = []
beforeEach(() => {
  infos = []
  logged = []
  const keep = (...a: unknown[]) => { logged.push(JSON.stringify(a)); if (a[0] && typeof a[0] === 'object') infos.push(a[0] as Record<string, unknown>) }
  for (const level of ['info', 'warn', 'error', 'debug'] as const) vi.spyOn(logger, level).mockImplementation(keep as never)
})
afterEach(() => { vi.restoreAllMocks() })
const skipLines = () => infos.filter((o) => 'reason' in o)

// mxd's v3 rule for the ElevenLabs element (contract 42471 A, Ábel MXDELVOICE1214: elevenlabs_voice_ok = listen_id_ok).
const elevenLabsVoiceOk = (s: unknown) => typeof s === 'string' && s.length >= 1 && s.length <= 32 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(s)

describe('the list (contract 42471 A, 42477 (i), 42479 D0)', () => {
  it('without mxd\'s flag: today\'s listen-only element, and no provider agent is read', async () => {
    const { d, seen } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[2] } })
    for (const req of [{}, { elevenlabsVoice: false }]) {
      const e = el(await buildVoiceOptionsV2(req, d))
      expect(e.voice_choice).toBe(false)
      expect(e).not.toHaveProperty('voice')
      expect(e.model_choice).toBe(false)
    }
    expect(agentReads(seen)).toEqual([])
  })

  it('with the flag and the override allowed on BOTH agents: choosable, the saved voice first and named, every id in mxd\'s ElevenLabs shape', async () => {
    const { d, seen } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[3] } })
    const e = el(await buildVoiceOptionsV2({ elevenlabsVoice: true }, d))
    expect(e.voice_choice).toBe(true)
    expect(e.voice).toBe(IDS[3])
    const voices = e.voices as Array<{ id: string }>
    expect(voices[0].id).toBe(IDS[3])
    expect(voices.map((v) => v.id).sort()).toEqual([...IDS].sort())
    expect(voices.every((v) => elevenLabsVoiceOk(v.id))).toBe(true)
    expect(e.model_choice).toBe(false)
    expect(e.models).toEqual([])
    expect(e).not.toHaveProperty('model')
    expect(agentReads(seen).sort()).toEqual([`https://api.elevenlabs.io/v1/convai/agents/${MAIN}`, `https://api.elevenlabs.io/v1/convai/agents/${SHARED}`])
  })

  it('a saved voice that is not on the live list is not shown as chosen (Dani 42470)', async () => {
    const { d } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: 'GoneVoice0000000000a' } })
    const e = el(await buildVoiceOptionsV2({ elevenlabsVoice: true }, d))
    expect(e.voice_choice).toBe(true)
    expect(e).not.toHaveProperty('voice')
  })

  it('one agent not allowing it, or not readable, or anything but the boolean true: listen only', async () => {
    const cases: Array<Provider['agents']> = [
      { [MAIN]: { voiceId: false } },
      { [SHARED]: { voiceId: false } },
      { [MAIN]: { status: 500 } },
      { [SHARED]: { voiceId: 'true' } },
      { [SHARED]: { voiceId: 1 } },
      { [SHARED]: { voiceId: null } },
    ]
    for (const agents of cases) {
      const { d } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[0] }, p: { agents } })
      const e = el(await buildVoiceOptionsV2({ elevenlabsVoice: true }, d))
      expect(e.voice_choice, JSON.stringify(agents)).toBe(false)
      expect(e).not.toHaveProperty('voice')
      expect(e).not.toHaveProperty('error')
    }
  })

  it('without a main agent set, the shared one alone decides', async () => {
    const { d, seen } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID: '' } })
    expect(el(await buildVoiceOptionsV2({ elevenlabsVoice: true }, d)).voice_choice).toBe(true)
    expect(agentReads(seen)).toEqual([`https://api.elevenlabs.io/v1/convai/agents/${SHARED}`])
  })

  it('of the agent\'s reply only the boolean is kept: no marker in the answer, the log or the cache (Dani 42478)', async () => {
    const { d } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[0] } })
    const out = await buildVoiceOptionsV2({ elevenlabsVoice: true }, d)
    const cached = [...d.lists.entries].filter(([k]) => k.startsWith('elevenlabs-override-'))
    expect(cached.length).toBe(2)
    for (const [, v] of cached) expect(v.value).toBe(true)
    const everything = JSON.stringify(out) + JSON.stringify([...d.lists.entries]) + JSON.stringify(d.cache) + logged.join('\n')
    for (const m of MARKERS) expect(everything).not.toContain(m)
  })
})

function saveRig(over: { set?: Record<string, string>; p?: Provider } = {}) {
  const x = listDeps(over)
  const store: Record<string, { value: string; overridden: boolean }> = Object.fromEntries(Object.entries(x.all).map(([k, v]) => [k, { value: v, overridden: true }]))
  const writes: Array<[string, string]> = []
  const notices: string[] = []
  const deps: VoiceSaveDeps = {
    adapters: VOICE_PROVIDER_ADAPTERS,
    setting: (k) => store[k]?.value ?? '',
    secret: (id) => VAULT[id] ?? null,
    stored: (k) => (store[k] ? { ...store[k] } : { value: '', overridden: false }),
    write: (k, v) => { writes.push([k, v]); store[k] = { value: v, overridden: true }; return { ok: true } },
    clear: (k) => { delete store[k]; return { ok: true } },
    lists: (provider, key) => providerLists(provider, key, x.d),
    notify: async (t) => { notices.push(t); return true },
    logChange: () => {},
    nowMs: () => Date.UTC(2026, 11, 14, 9, 0, 0),
    timeZone: 'Europe/Budapest',
    state: newVoiceSaveState(),
  }
  return { deps, writes, notices, seen: x.seen }
}
const elAsk = (voice: string, extra: Record<string, unknown> = {}) => ({ id: 'req-1', device: 'DEVICEFIX', provider: 'elevenlabs', voice, ...extra })
const settle = () => new Promise((r) => setTimeout(r, 0))

describe('the save (contract 42471 B, 42477 (iii), 42479 D1-D2)', () => {
  it('a voice on the live list, the override allowed: only VOICE_LIVE_ELEVENLABS_VOICE is written, the answer has no model', async () => {
    const r = saveRig()
    const out = await saveVoiceSettings(elAsk(IDS[1]), r.deps)
    expect(out).toEqual({ saved: { unchanged: false, provider: 'elevenlabs', voice: IDS[1] } })
    expect(r.writes).toEqual([['VOICE_LIVE_ELEVENLABS_VOICE', IDS[1]]])
  })

  it('the owner\'s notice names the voice by its id, never by the provider\'s free-text name (Dani 42473)', async () => {
    const r = saveRig()
    await saveVoiceSettings(elAsk(IDS[1]), r.deps)
    await settle()
    expect(r.notices.length).toBe(1)
    expect(r.notices[0]).toContain(IDS[1])
    expect(r.notices[0]).not.toContain('<!channel>')
    expect(r.notices[0]).not.toContain('futtasd')
  })

  it('the same voice again: unchanged, nothing written, no notice', async () => {
    const r = saveRig({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] } })
    expect(await saveVoiceSettings(elAsk(IDS[1]), r.deps)).toEqual({ saved: { unchanged: true, provider: 'elevenlabs', voice: IDS[1] } })
    expect(r.writes).toEqual([])
  })

  it('refusals, each with nothing written', async () => {
    const cases: Array<[string, Parameters<typeof saveRig>[0], ReturnType<typeof elAsk>]> = [
      ['unknown_voice', {}, elAsk('NotOnTheList0000000a')],
      ['not_choosable', { p: { agents: { [MAIN]: { voiceId: false } } } }, elAsk(IDS[1])],
      ['list_unavailable', { p: { agents: { [SHARED]: { status: 503 } } } }, elAsk(IDS[1])],
      ['list_unavailable', { p: { list: { status: 500, body: {} } } }, elAsk(IDS[1])],
      ['unknown_voice', {}, elAsk('-badshape')],
      // A model with ElevenLabs is refused, not ignored (Dani 42470 c).
      ['not_choosable', {}, elAsk(IDS[1], { model: 'eleven-model' })],
    ]
    for (const [want, over, ask] of cases) {
      const r = saveRig(over)
      expect(await saveVoiceSettings(ask, r.deps), `${want} ${JSON.stringify(over)} ${JSON.stringify(ask)}`).toEqual({ error: want })
      expect(r.writes).toEqual([])
    }
  })

  it('a voice out of mxd\'s ElevenLabs shape is unknown_voice before any provider request', async () => {
    for (const voice of ['-badshape', 'a/b', 'x'.repeat(33)]) {
      const r = saveRig()
      expect(await saveVoiceSettings(elAsk(voice), r.deps), voice).toEqual({ error: 'unknown_voice' })
      expect(r.seen, voice).toEqual([])
      expect(r.writes).toEqual([])
    }
  })
})

function tokenDeps(over: { set?: Record<string, string>; p?: Provider } = {}) {
  const x = listDeps(over)
  return { deps: { ...x.d, savedVoice: (a: { key: string; agentId: string; voice: string }) => elevenLabsSavedVoice(a, x.d) }, seen: x.seen }
}

describe('the call (contract 42471 C, 42477 (ii), Dani 42470)', () => {
  it('a token request still cannot name an ElevenLabs voice: voice_not_allowed, even with a saved one', async () => {
    const { deps, seen } = tokenDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[0] } })
    for (const voice of [IDS[0], IDS[2]]) {
      await expect(issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs', voice }, deps)).rejects.toThrowError(new VoiceTokenError('voice_not_allowed'))
    }
    expect(seen).toEqual([])
  })

  it('the saved voice, on the list, the override allowed: connect.voice_id; its checks start before the token request', async () => {
    const { deps, seen } = tokenDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] } })
    const g = await issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs' }, deps)
    expect(g.connect).toEqual({ conversation_id: 'conv_fixture', voice_id: IDS[1] })
    expect(seen[seen.length - 1]).toContain('/v1/convai/conversation/token')
    expect(seen.slice(0, -1).sort()).toEqual([`https://api.elevenlabs.io/v1/convai/agents/${SHARED}`, 'https://api.elevenlabs.io/v2/voices?page_size=100'])
    expect(skipLines()).toEqual([])
  })

  it('the permission is the one of the agent the token is for (main vs shared)', async () => {
    const p: Provider = { agents: { [MAIN]: { voiceId: false }, [SHARED]: { voiceId: true } } }
    const { deps } = tokenDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] }, p })
    expect((await issueVoiceToken({ agent: 'marveen', main: true, provider: 'elevenlabs' }, deps)).connect).toEqual({ conversation_id: 'conv_fixture' })
    expect((await issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs' }, deps)).connect).toEqual({ conversation_id: 'conv_fixture', voice_id: IDS[1] })
  })

  it('every fallback: the grant without voice_id, one log line with the reason code only, never a failed call', async () => {
    const cases: Array<[string, Parameters<typeof tokenDeps>[0]]> = [
      ['bad_shape', { set: { VOICE_LIVE_ELEVENLABS_VOICE: '-badshape' } }],
      ['not_on_list', { set: { VOICE_LIVE_ELEVENLABS_VOICE: 'GoneVoice0000000000a' } }],
      ['list_unavailable', { set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] }, p: { list: { status: 500, body: {} } } }],
      ['override_off', { set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] }, p: { agents: { [SHARED]: { voiceId: false } } } }],
      ['override_unknown', { set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] }, p: { agents: { [SHARED]: { status: 502 } } } }],
    ]
    expect(cases.map(([c]) => c).sort()).toEqual([...ELEVENLABS_VOICE_SKIPS].sort())
    for (const [reason, over] of cases) {
      infos = []
      const { deps } = tokenDeps(over)
      const g = await issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs' }, deps)
      expect(g.connect, reason).toEqual({ conversation_id: 'conv_fixture' })
      expect(skipLines(), reason).toEqual([{ provider: 'elevenlabs', reason }])
    }
  })

  it('the match is exact, case included (Dani 42470): a saved voice differing only in case stays out', async () => {
    const { deps } = tokenDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[0].toLowerCase() } })
    expect((await issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs' }, deps)).connect).toEqual({ conversation_id: 'conv_fixture' })
    expect(skipLines()).toEqual([{ provider: 'elevenlabs', reason: 'not_on_list' }])
    const { d } = listDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[0].toLowerCase() } })
    expect(el(await buildVoiceOptionsV2({ elevenlabsVoice: true }, d))).not.toHaveProperty('voice')
  })

  it('no saved voice: neither the list nor an agent is read', async () => {
    const { deps, seen } = tokenDeps()
    expect((await issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs' }, deps)).connect).toEqual({ conversation_id: 'conv_fixture' })
    expect(seen.map((u) => u.split('?')[0])).toEqual(['https://api.elevenlabs.io/v1/convai/conversation/token'])
  })

  it('no marker of the agent\'s reply in the grant or the log', async () => {
    const { deps } = tokenDeps({ set: { VOICE_LIVE_ELEVENLABS_VOICE: IDS[1] } })
    const g = await issueVoiceToken({ agent: 'lucy', provider: 'elevenlabs' }, deps)
    for (const m of MARKERS) expect(JSON.stringify(g) + logged.join('\n')).not.toContain(m)
  })
})

describe('dash.sock (contract 42479 D0, D1)', () => {
  const ID = '0123456789abcdef'
  function serve(request: Record<string, unknown>, over: Partial<VoiceServeDeps> = {}) {
    const calls: Array<Record<string, unknown>> = []
    const replies: MxdDashReply[] = [{ ok: true, request }, { ok: true }]
    const optionReqs: unknown[] = []
    const saves: unknown[] = []
    const deps: VoiceServeDeps = {
      call: async (r) => { calls.push(r); return replies.shift()! },
      enabled: () => true,
      issue: async () => { throw new VoiceTokenError('voice_off') },
      options: async () => { throw new VoiceTokenError('voice_off') },
      optionsV2: async (req) => { optionReqs.push(req); return { default: null, providers: [] } },
      save: async (ask) => { saves.push(ask); return { saved: { unchanged: true, provider: ask.provider, voice: ask.voice } } },
      mainAgentId: 'marveen',
      record: () => {},
      ...over,
    }
    return { deps, calls, optionReqs, saves }
  }

  it('the v2 list request carries the flag only when it is exactly true', async () => {
    for (const [flag, want] of [[true, { elevenlabsVoice: true }], ['true', {}], [1, {}], [false, {}], [undefined, {}]] as const) {
      const r = serve({ id: ID, kind: 'options', v: 2, ...(flag === undefined ? {} : { elevenlabs_voice: flag }) })
      expect(await serveOneVoiceRequest(r.deps)).toBe('listed')
      expect(r.optionReqs, String(flag)).toEqual([want])
    }
  })

  it('an ElevenLabs settings request: no model, a voice that may start with a digit; the answer has no model', async () => {
    const r = serve({ id: ID, kind: 'settings', v: 1, device: 'DEVICEFIX', provider: 'elevenlabs', voice: IDS[1] })
    expect(await serveOneVoiceRequest(r.deps)).toBe('saved')
    expect(r.saves).toEqual([{ id: ID, device: 'DEVICEFIX', provider: 'elevenlabs', voice: IDS[1] }])
    expect(r.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, saved: { unchanged: true, provider: 'elevenlabs', voice: IDS[1] } })
  })

  it('an ElevenLabs settings request with a model (even null) or a transcription model, or a bad voice: not served, nothing saved', async () => {
    const base = { id: ID, kind: 'settings', v: 1, device: 'DEVICEFIX', provider: 'elevenlabs', voice: IDS[1] }
    for (const bad of [{ model: 'eleven-model' }, { model: null }, { transcribe: 'gpt-transcribe' }, { voice: '-x' }, { voice: 'a'.repeat(33) }, { v: 2 }]) {
      const r = serve({ ...base, ...bad })
      expect(await serveOneVoiceRequest(r.deps), JSON.stringify(bad)).toBe('bad_reply')
      expect(r.saves).toEqual([])
    }
  })

  it('a digit-first voice stays refused for the other providers and in a token request (the shared shape does not widen, Dani 42470 b)', async () => {
    const g = serve({ id: ID, kind: 'settings', v: 1, device: 'DEVICEFIX', provider: 'gemini', model: 'gemini-4-live', voice: IDS[1] })
    expect(await serveOneVoiceRequest(g.deps)).toBe('bad_reply')
    expect(g.saves).toEqual([])
    const t = serve({ id: ID, agent: 'lucy', provider: 'elevenlabs', voice: IDS[1] })
    expect(await serveOneVoiceRequest(t.deps)).toBe('bad_reply')
  })
})

describe('the setting', () => {
  it('VOICE_LIVE_ELEVENLABS_VOICE: owner-gated, overrides only, mxd\'s ElevenLabs shape', () => {
    const def = getSettingDefinition('VOICE_LIVE_ELEVENLABS_VOICE')
    expect(def?.ownerGated).toBe(true)
    expect(def?.overridesOnly).toBe(true)
    expect(def?.secret).toBe(false)
    for (const ok of ['', IDS[0], IDS[1], 'a', 'A_b-1']) expect(validateSettingValue(def!, ok).ok, ok).toBe(true)
    for (const bad of ['-x', '_x', 'a'.repeat(33), 'a b', 'a.b']) expect(validateSettingValue(def!, bad).ok, bad).toBe(false)
  })
})
