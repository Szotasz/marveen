// GROMZOVOICEPROVIDER1207 step 5a: the voice list for the app's selector, and the voice the app may choose for a
// call. No test here reaches a network: the provider is a fake fetch. The shape is the GROMZOKEYPUT1207 card's
// (38885, 38890, 38893); every field that goes out is asserted, so a change to it is a reviewed change.
import { describe, expect, it } from 'vitest'
import {
  VOICE_FIELD_RE, VOICE_LIST_MAX, VOICE_PROVIDER_ADAPTERS, VoiceTokenError, issueVoiceToken, parseVoiceList,
  OPENAI_VOICE_RE, GEMINI_VOICE_RE,
  type VoiceCallContext, type VoiceFetch,
} from '../web/voice-token.js'
import {
  ELEVENLABS_VOICES_PAGE, VOICE_LIST_CACHE_MS, VOICE_NAME_MAX, VOICE_OPTIONS_MAX_BYTES, VOICE_PREVIEW_RULES,
  buildVoiceOptions, cleanVoiceName, newVoiceListCache, orderVoices, previewUrlOk,
  type VoiceOptionsDeps,
} from '../web/voice-options.js'
import { serveOneVoiceRequest, type VoiceServeDeps } from '../web/voice-token-server.js'
import type { MxdDashReply } from '../web/mxd-dash.js'
import { getSettingDefinition, isOverridesOnly, validateSettingValue } from '../config-registry.js'

// Not key shapes on purpose (the commit gate scans fixtures too).
const EL_KEY = 'fixture-el-vault-value-0123'
const OA_KEY = 'fixture-oa-vault-value-0123'
const GE_KEY = 'fixture-ge-vault-value-0123'
// Invented voice names on purpose (Samu 38721): no provider voice name goes into the code or the tests.
const BASE: Record<string, string> = {
  VOICE_LIVE_ELEVENLABS_AGENT_ID: 'agent_fixture01',
  VOICE_LIVE_ELEVENLABS_VAULT_ID: 'el-voice',
  VOICE_LIVE_OPENAI_VAULT_ID: 'oa-voice',
  VOICE_LIVE_OPENAI_MODEL: 'fixture-realtime-model',
  VOICE_LIVE_OPENAI_VOICE: 'fixture-oa-b',
  VOICE_LIVE_OPENAI_VOICES: 'fixture-oa-c, fixture-oa-a, fixture-oa-b',
  VOICE_LIVE_OPENAI_TRANSCRIBE_MODEL: 'fixture-transcribe-model',
  VOICE_LIVE_GEMINI_VAULT_ID: 'ge-voice',
  VOICE_LIVE_GEMINI_MODEL: 'fixture-live-model',
  VOICE_LIVE_GEMINI_VOICE: 'FixtureGeA',
  VOICE_LIVE_GEMINI_VOICES: '',
}
const settings = (over: Record<string, string> = {}) => {
  const all: Record<string, string> = { ...BASE, ...over }
  return (k: string) => all[k] ?? ''
}
const VAULT: Record<string, string> = { 'el-voice': EL_KEY, 'oa-voice': OA_KEY, 'ge-voice': GE_KEY }
const vault = (entries: Record<string, string> = VAULT) => (id: string) => entries[id] ?? null

type Call = { url: string; method: string; headers: Record<string, string> }
const elVoice = (id: string, name: unknown, preview?: unknown) => ({ voice_id: id, name, ...(preview === undefined ? {} : { preview_url: preview }), category: 'premade', settings: { x: 1 } })
const GOOD = 'https://api.us.elevenlabs.io/v1/voices/vB/preview'
// Another bucket on the shared storage host: its previews do not go out (Dani 38894).
const SHARED = 'https://storage.googleapis.com/fixture-bucket/v/1.mp3'
const STORED = 'https://storage.googleapis.com/eleven-public-prod/premade/voices/vS/x.mp3'
function elFetch(body: unknown, status = 200) {
  const calls: Call[] = []
  const fetch: VoiceFetch = async (url, init) => { calls.push({ url, method: init.method, headers: init.headers }); return { status, json: async () => body } }
  return { fetch, calls }
}
const deps = (over: Partial<VoiceOptionsDeps> & { set?: Record<string, string> } = {}): VoiceOptionsDeps => ({
  adapters: VOICE_PROVIDER_ADAPTERS,
  setting: settings(over.set),
  secret: vault(),
  fetch: async () => { throw new Error('no network in this test') },
  nowMs: () => 1_000_000,
  cache: newVoiceListCache(),
  ...over,
})
const code = async (p: Promise<unknown>) => p.then(() => 'resolved', (e) => (e instanceof VoiceTokenError ? e.code : `other:${String(e)}`))

describe('the options answer', () => {
  it('every provider in order with its live flag; the setting voices choosable, the configured one first; ElevenLabs to listen to only', async () => {
    const el = elFetch({ voices: [elVoice('vB', 'Beta', GOOD), elVoice('vA', 'Alpha', SHARED)] })
    const out = await buildVoiceOptions(deps({ fetch: el.fetch }))
    expect(out).toEqual({
      default: 'elevenlabs',
      providers: [
        { id: 'elevenlabs', live: true, voice_choice: false, voices: [
          { id: 'vA', name: 'Alpha' },
          { id: 'vB', name: 'Beta', preview_url: GOOD },
        ] },
        { id: 'openai', live: true, voice: 'fixture-oa-b', voice_choice: true, voices: [
          { id: 'fixture-oa-b', name: 'fixture-oa-b' }, { id: 'fixture-oa-c', name: 'fixture-oa-c' }, { id: 'fixture-oa-a', name: 'fixture-oa-a' },
        ] },
        { id: 'gemini', live: true, voice: 'FixtureGeA', voice_choice: true, voices: [{ id: 'FixtureGeA', name: 'FixtureGeA' }] },
      ],
    })
    expect(el.calls).toEqual([{ url: `https://api.elevenlabs.io/v2/voices?page_size=${ELEVENLABS_VOICES_PAGE}`, method: 'GET', headers: { 'xi-api-key': EL_KEY } }])
    const text = JSON.stringify(out)
    for (const k of [EL_KEY, OA_KEY, GE_KEY]) expect(text).not.toContain(k)
    expect(text).not.toContain('category')
  })

  it('a provider that is not live is listed without voices; no live provider is voice_off', async () => {
    const out = await buildVoiceOptions(deps({ secret: vault({ 'oa-voice': OA_KEY }) }))
    expect(out.default).toBe('openai')
    expect(out.providers.map((p) => [p.id, p.live, p.voices.length, p.voice_choice])).toEqual([['elevenlabs', false, 0, false], ['openai', true, 3, true], ['gemini', false, 0, false]])
    expect(await code(buildVoiceOptions(deps({ secret: vault({}) })))).toBe('voice_off')
  })

  it('a failed ElevenLabs read is that element\'s fixed code only; the other lists still go out', async () => {
    const cases: Array<[VoiceFetch, string]> = [
      [elFetch({}, 401).fetch, 'provider_refused'],
      [async () => { throw new Error('ECONNREFUSED https://api.elevenlabs.io/?xi=' + EL_KEY) }, 'provider_unreachable'],
      [async () => ({ status: 200, json: async () => { throw new Error('not json') } }), 'provider_bad_reply'],
      [elFetch({ voices: 'nope' }).fetch, 'provider_bad_reply'],
    ]
    for (const [fetch, want] of cases) {
      const out = await buildVoiceOptions(deps({ fetch }))
      expect(out.providers[0]).toEqual({ id: 'elevenlabs', live: true, voice_choice: false, voices: [], error: want })
      expect(out.providers[1].voices.length).toBe(3)
      expect(JSON.stringify(out)).not.toContain(EL_KEY)
    }
  })

  it('ElevenLabs items: a bad id is skipped, a duplicate once, a missing name is the id, the name cleaned', async () => {
    const el = elFetch({ voices: [
      elVoice('bad id', 'X'), elVoice('', 'X'), { name: 'no id' }, null, 'str',
      elVoice('v1', 'One'), elVoice('v1', 'One again'), elVoice('v2', 42), elVoice('v3', '\u202eevil\u0007 name\u200b'),
    ] })
    const out = await buildVoiceOptions(deps({ fetch: el.fetch }))
    expect(out.providers[0].voices).toEqual([{ id: 'v1', name: 'One' }, { id: 'v3', name: 'evil name' }, { id: 'v2', name: 'v2' }])
  })

  it('a preview goes out only by a rule: exact host, plain canonical https, no user, no port; otherwise the voice goes without one', async () => {
    const H = 'https://api.us.elevenlabs.io'
    const urls: Record<string, unknown> = {
      a: GOOD,
      b: `${H}/v1/voices/b/preview?x=1`,
      c: 'http://api.us.elevenlabs.io/v1/voices/c',
      d: 'https://api.us.elevenlabs.io.evil.example/v1/voices/d',
      e: 'https://evil-api.us.elevenlabs.io/v1/voices/e',
      f: 'https://x.api.us.elevenlabs.io/v1/voices/f',
      g: 'https://evil.example/api.us.elevenlabs.io/v1/g',
      h: 'https://user:pw@api.us.elevenlabs.io/v1/voices/h',
      i: 'https://api.us.elevenlabs.io:8443/v1/voices/i',
      j: 'https://api.us.elevenlabs.io:443/v1/voices/j',
      k: 'https://API.US.ELEVENLABS.IO/v1/voices/k',
      l: `${H}/v1/x/../voices/l`,
      m: `${H}/v1/voices/` + 'x'.repeat(474), // 513 characters: one over the cap
      n: 'not a url',
      o: 42,
      p: `${H}/v1/voices/p?k=${EL_KEY}`,
      q: 'https://us.elevenlabs.io/v1/q',
      r: SHARED,
      s: STORED,
      t: `${H}/v1/voicesx/t/preview`,
      u: `${H}/v1/models/u`,
      w: 'https://storage.googleapis.com/eleven-public-prod-x/w.mp3',
      x: 'https://storage.googleapis.com/x/eleven-public-prod/x.mp3',
      y: `${H}/eleven-public-prod/y.mp3`,
      z: 'https://storage.googleapis.com/v1/voices/z',
      zz: 'https://evil-storage.googleapis.com/eleven-public-prod/zz.mp3',
    }
    const el = elFetch({ voices: Object.entries(urls).map(([id, u]) => elVoice(id, id, u)) })
    const out = await buildVoiceOptions(deps({ fetch: el.fetch }))
    const withPreview = out.providers[0].voices.filter((v) => v.preview_url !== undefined).map((v) => v.id)
    expect(withPreview).toEqual(['a', 'b', 's'])
    expect(out.providers[0].voices.length).toBe(Object.keys(urls).length)
    expect(VOICE_PREVIEW_RULES).toEqual([
      { host: 'storage.googleapis.com', prefix: '/eleven-public-prod/' },
      { host: 'api.us.elevenlabs.io', prefix: '/v1/voices/' },
    ])
  })

  it('a rule takes whole path segments: the bucket, or a fixed two-segment prefix, then a slash', () => {
    const rules = [{ host: 'storage.googleapis.com', prefix: '/fixture-bucket/' }]
    const ok = (u: string) => previewUrlOk(u, rules)
    expect(ok('https://storage.googleapis.com/fixture-bucket/v/1.mp3')).toBe(true)
    expect(ok('https://storage.googleapis.com/fixture-bucket')).toBe(false)
    expect(ok('https://storage.googleapis.com/fixture-bucket-evil/v/1.mp3')).toBe(false)
    expect(ok('https://storage.googleapis.com/other/fixture-bucket/1.mp3')).toBe(false)
    expect(ok('https://storage.googleapis.com/%66ixture-bucket/v/1.mp3')).toBe(false)
    expect(ok('https://storage.googleapis.com/other/../fixture-bucket/v/1.mp3')).toBe(false)
    expect(ok('https://storage.googleapis.com/fixture-bucket/../other/1.mp3')).toBe(false)
    expect(ok('https://storage.googleapis.com/x/%2e%2e/fixture-bucket/1.mp3')).toBe(false)
    // Two segments: the sibling of either segment is refused.
    const two = (u: string) => previewUrlOk(u, [{ host: 'api.us.elevenlabs.io', prefix: '/v1/voices/' }])
    expect(two('https://api.us.elevenlabs.io/v1/voices/vA/preview')).toBe(true)
    expect(two('https://api.us.elevenlabs.io/v1/voices')).toBe(false)
    expect(two('https://api.us.elevenlabs.io/v1/voices2/vA/preview')).toBe(false)
    expect(two('https://api.us.elevenlabs.io/v2/voices/vA/preview')).toBe(false)
    expect(two('https://api.us.elevenlabs.io/v1/history/vA')).toBe(false)
    expect(two('https://api.us.elevenlabs.io/x/v1/voices/vA')).toBe(false)
    expect(two('https://api.us.elevenlabs.io/v1/%76oices/vA')).toBe(false)
    // Two rules on one host: either prefix.
    const both = [{ host: 'h.example', prefix: '/a/' }, { host: 'h.example', prefix: '/b/c/' }]
    expect(previewUrlOk('https://h.example/a/1', both)).toBe(true)
    expect(previewUrlOk('https://h.example/b/c/1', both)).toBe(true)
    expect(previewUrlOk('https://h.example/b/1', both)).toBe(false)
    // A prefix of another shape takes nothing.
    for (const prefix of ['', '/', 'a/', '/a', '//a/', '/../', '/./', '/%61/', '/%2e%2e/', '/.a/', '/A/', '/a//']) {
      // Also against an address that starts with that very prefix, so the shape check alone refuses it.
      for (const u of ['https://h.example/a/1', `https://h.example${prefix.startsWith('/') ? '' : '/'}${prefix}1`]) {
        expect(previewUrlOk(u, [{ host: 'h.example', prefix }]), `${prefix} ${u}`).toBe(false)
      }
    }
  })

  it('at most 50 voices in a fixed order: by name, then id; the configured voice first and always kept', async () => {
    const many = Array.from({ length: 120 }, (_, i) => elVoice(`v${String(i).padStart(3, '0')}`, `N${String(119 - i).padStart(3, '0')}`))
    const out = await buildVoiceOptions(deps({ fetch: elFetch({ voices: many }).fetch }))
    const ids = out.providers[0].voices.map((v) => v.id)
    expect(ids.length).toBe(VOICE_LIST_MAX)
    expect(ids[0]).toBe('v119') // name N000
    expect(ids[49]).toBe('v070') // name N049
    expect(orderVoices([{ id: 'b', name: 'S' }, { id: 'a', name: 'S' }, { id: 'c', name: 'R' }])).toEqual([{ id: 'c', name: 'R' }, { id: 'a', name: 'S' }, { id: 'b', name: 'S' }])
    const big = Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, name: `A${String(i).padStart(2, '0')}` }))
    const kept = orderVoices([...big, { id: 'zz', name: 'zzz' }], 'zz')
    expect(kept.length).toBe(VOICE_LIST_MAX)
    expect(kept[0].id).toBe('zz')
    // The setting side: 50 listed plus a configured voice not on the list keeps the configured one first.
    const listed = Array.from({ length: 50 }, (_, i) => `fixture-l${i}`).join(',')
    const oa = await buildVoiceOptions(deps({ set: { VOICE_LIVE_OPENAI_VOICES: listed }, secret: vault({ 'oa-voice': OA_KEY }) }))
    expect(oa.providers[1].voices.length).toBe(VOICE_LIST_MAX)
    expect(oa.providers[1].voices[0].id).toBe('fixture-oa-b')
  })

  it('a list setting that does not parse offers the configured voice only', async () => {
    const out = await buildVoiceOptions(deps({ set: { VOICE_LIVE_OPENAI_VOICES: 'good-one, Bad Name' }, secret: vault({ 'oa-voice': OA_KEY }) }))
    expect(out.providers[1].voices).toEqual([{ id: 'fixture-oa-b', name: 'fixture-oa-b' }])
  })

  it('the ElevenLabs read is cached for 10 minutes, bound to the key: a new key or an expired entry reads again', async () => {
    const el = elFetch({ voices: [elVoice('v1', 'One')] })
    let now = 1_000_000
    let key = EL_KEY
    const d = deps({ fetch: el.fetch, nowMs: () => now, secret: (id) => (id === 'el-voice' ? key : VAULT[id] ?? null) })
    await buildVoiceOptions(d)
    now += VOICE_LIST_CACHE_MS - 1
    await buildVoiceOptions(d)
    expect(el.calls.length).toBe(1)
    key = 'fixture-el-other-account-99'
    await buildVoiceOptions(d)
    expect(el.calls.length).toBe(2)
    expect(el.calls[1].headers['xi-api-key']).toBe(key)
    now += VOICE_LIST_CACHE_MS
    await buildVoiceOptions(d)
    expect(el.calls.length).toBe(3)
    expect(JSON.stringify(d.cache)).not.toContain(key)
    expect(JSON.stringify(d.cache)).not.toContain(EL_KEY)
    // A failed read is not cached.
    const bad = elFetch({}, 500)
    const d2 = deps({ fetch: bad.fetch })
    await buildVoiceOptions(d2)
    await buildVoiceOptions(d2)
    expect(bad.calls.length).toBe(2)
  })

  it('the whole answer has a byte ceiling: over it the previews go first', async () => {
    const wide = '\u{1F600}'.repeat(VOICE_NAME_MAX)
    const many = Array.from({ length: 50 }, (_, i) => elVoice(`v${i}`.padEnd(64, 'x'), wide, 'https://api.us.elevenlabs.io/v1/voices/' + 'p'.repeat(470) + String(i).padStart(3, '0')))
    const out = await buildVoiceOptions(deps({ fetch: elFetch({ voices: many }).fetch, set: {
      VOICE_LIVE_OPENAI_VOICES: Array.from({ length: 49 }, (_, i) => `fixture-voice-name-long-${i}`).join(','),
      VOICE_LIVE_GEMINI_VOICES: Array.from({ length: 49 }, (_, i) => `FixtureVoiceNameLong${i}`).join(','),
    } }))
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(VOICE_OPTIONS_MAX_BYTES)
    expect(many.every((v) => previewUrlOk(v.preview_url))).toBe(true) // each preview alone would go out
    expect(out.providers[0].voices.length).toBe(50)
    expect(out.providers[0].voices.every((v) => v.preview_url === undefined)).toBe(true)
  })

  it('a voice name: control and format characters out, at most 64 code points', () => {
    expect(cleanVoiceName('  A\u0000B\u200fC\u2028D  ')).toBe('ABCD')
    expect(Array.from(cleanVoiceName('é'.repeat(100))).length).toBe(VOICE_NAME_MAX)
  })
})

describe('the voice a token request names', () => {
  const CALL: VoiceCallContext = { agentName: 'Lucy', team: [], nowMs: Date.UTC(2026, 11, 8, 9, 0, 0), timeZone: 'UTC' }
  function capture(reply: unknown) {
    const bodies: Array<Record<string, any>> = []
    const fetch: VoiceFetch = async (_url, init) => { bodies.push(JSON.parse(init.body ?? '{}')); return { status: 200, json: async () => reply } }
    return { fetch, bodies }
  }
  const issue = (provider: string, voice: string | undefined, fetch: VoiceFetch, over: Record<string, string> = {}) =>
    issueVoiceToken({ agent: 'lucy', provider, ...(voice === undefined ? {} : { voice }) }, { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault(), fetch, call: () => CALL })

  it('OpenAI: a voice on the list goes into the secret\'s session; none named keeps the configured one', async () => {
    const c = capture({ value: 'fixture-secret-value', expires_at: CALL.nowMs / 1000 + 60 })
    await issue('openai', 'fixture-oa-a', c.fetch)
    await issue('openai', undefined, c.fetch)
    expect(c.bodies.map((b) => b.session.audio.output.voice)).toEqual(['fixture-oa-a', 'fixture-oa-b'])
  })

  it('Gemini: a voice on the list goes into the token\'s setup', async () => {
    const c = capture({ name: 'auth_tokens/fixture' })
    await issue('gemini', 'FixtureGeB', c.fetch, { VOICE_LIVE_GEMINI_VOICES: 'FixtureGeB' })
    expect(c.bodies[0].bidiGenerateContentSetup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('FixtureGeB')
  })

  it('voice_not_allowed, before any provider call: off the list, another provider\'s voice, ElevenLabs, a malformed name', async () => {
    const c = capture({})
    expect(await code(issue('openai', 'fixture-oa-z', c.fetch))).toBe('voice_not_allowed')
    expect(await code(issue('openai', 'FixtureGeA', c.fetch))).toBe('voice_not_allowed')
    expect(await code(issue('gemini', 'fixture-oa-a', c.fetch))).toBe('voice_not_allowed')
    expect(await code(issue('elevenlabs', 'vA', c.fetch))).toBe('voice_not_allowed')
    expect(await code(issue('openai', 'fixture oa a', c.fetch))).toBe('voice_not_allowed')
    expect(c.bodies.length).toBe(0)
  })

  it('the wire rule is the union of the two voice shapes', () => {
    for (const v of ['a', 'fixture-oa-a', 'FixtureGeA', 'x'.repeat(32)]) expect(VOICE_FIELD_RE.test(v)).toBe(true)
    for (const v of ['', '1abc', '-a', 'a b', 'x'.repeat(33), 'á']) expect(VOICE_FIELD_RE.test(v)).toBe(false)
    expect(OPENAI_VOICE_RE.source.replace('[a-z]', '[A-Za-z]').replace('[a-z0-9_-]', '[A-Za-z0-9_-]')).toBe(VOICE_FIELD_RE.source)
    expect(GEMINI_VOICE_RE.source).toBe(VOICE_FIELD_RE.source)
  })
})

describe('the server: an options request', () => {
  const ID = '0123456789abcdef'
  function rig(waitReply: unknown, over: Partial<VoiceServeDeps> = {}) {
    const calls: Array<Record<string, unknown>> = []
    const issued: unknown[] = []
    const replies: MxdDashReply[] = [{ ok: true, request: waitReply }, { ok: true }]
    const d: VoiceServeDeps = {
      call: async (request) => { calls.push(request); return replies.shift()! },
      enabled: () => true,
      issue: async (req) => { issued.push(req); return { provider: 'openai', token: 'fixture-token', connect: {} } },
      options: async () => ({ default: 'openai', providers: [] }),
      optionsV2: async () => ({ default: null, providers: [] }),
      save: async () => ({ error: 'write_failed' }),
      mainAgentId: 'marveen',
      record: () => {},
      ...over,
    }
    return { d, calls, issued }
  }

  it('is answered with the list and nothing else; no token is minted for it', async () => {
    const r = rig({ id: ID, kind: 'options' })
    expect(await serveOneVoiceRequest(r.d)).toBe('listed')
    expect(r.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, options: { default: 'openai', providers: [] } })
    expect(r.issued).toEqual([])
  })

  it('a failed list is a fixed code', async () => {
    const r = rig({ id: ID, kind: 'options' }, { options: async () => { throw new VoiceTokenError('voice_off') } })
    expect(await serveOneVoiceRequest(r.d)).toBe('refused')
    expect(r.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, error: 'voice_off' })
    const r2 = rig({ id: ID, kind: 'options' }, { options: async () => { throw new Error('boom with bytes') } })
    await serveOneVoiceRequest(r2.d)
    expect(r2.calls[1]).toEqual({ verb: 'voice_token_put', id: ID, error: 'issuer_failed' })
  })

  it('a token request passes a well-formed voice on; a malformed voice or an unknown kind is not served', async () => {
    const r = rig({ id: ID, kind: 'token', agent: 'lucy', provider: 'openai', voice: 'fixture-oa-a' })
    expect(await serveOneVoiceRequest(r.d)).toBe('granted')
    expect(r.issued).toEqual([{ agent: 'lucy', main: false, provider: 'openai', voice: 'fixture-oa-a' }])
    expect(r.calls[1]).not.toHaveProperty('options')
    for (const bad of [
      { id: ID, agent: 'lucy', voice: 'a b' }, { id: ID, agent: 'lucy', voice: 7 }, { id: ID, agent: 'lucy', voice: 'x'.repeat(33) },
      { id: ID, kind: 'other', agent: 'lucy' }, { id: 'short', kind: 'options' },
    ]) {
      const b = rig(bad)
      expect(await serveOneVoiceRequest(b.d)).toBe('bad_reply')
      expect(b.calls.length).toBe(1)
    }
  })
})

describe('the voice list settings', () => {
  it.each(['VOICE_LIVE_OPENAI_VOICES', 'VOICE_LIVE_GEMINI_VOICES'])('%s: owner-gated, overrides-only, not secret, empty by default, validated', (key) => {
    const def = getSettingDefinition(key)!
    expect(def.ownerGated).toBe(true)
    expect(isOverridesOnly(def)).toBe(true)
    expect(def.secret).toBe(false)
    expect(def.default).toBe('')
    expect(validateSettingValue(def, '')).toEqual({ ok: true, value: '' })
    expect(validateSettingValue(def, Array.from({ length: 51 }, (_, i) => `v${i}`).join(',')).ok).toBe(false)
    expect(validateSettingValue(def, 'v1,v1').ok).toBe(false)
    expect(validateSettingValue(def, 'v1, two words').ok).toBe(false)
  })

  it('the registry check and parseVoiceList agree', () => {
    const samples = ['', 'a', 'a,b', ' a , b ', 'a,a', 'a,,b', 'Bad Name', 'A,b', Array.from({ length: 50 }, (_, i) => `v${i}`).join(','), Array.from({ length: 51 }, (_, i) => `v${i}`).join(',')]
    for (const [key, shape] of [['VOICE_LIVE_OPENAI_VOICES', OPENAI_VOICE_RE], ['VOICE_LIVE_GEMINI_VOICES', GEMINI_VOICE_RE]] as const) {
      const def = getSettingDefinition(key)!
      for (const s of samples) expect([key, s, validateSettingValue(def, s).ok]).toEqual([key, s, parseVoiceList(s, shape) !== null])
    }
  })
})
