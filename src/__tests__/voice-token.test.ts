// VOICES2-1204 (step B): the install's token issuer for the app's live voice mode. No test here reaches a network:
// the provider is a fake fetch.
import { describe, expect, it } from 'vitest'
import {
  ELEVENLABS_API, ELEVENLABS_KEY_HEADER, VOICE_PROVIDER_ADAPTERS, VoiceTokenError, elevenLabsVoice, issueVoiceToken,
  jwtSecondsLeft, liveVoiceProviders, pickVoiceProvider, type VoiceFetch, type VoiceProviderAdapter, type VoiceTokenGrant,
} from '../web/voice-token.js'
import { envValueTightens, getSettingDefinition, isOverridesOnly, validateSettingValue } from '../config-registry.js'

const KEY = 'fixture-vault-value-0123456789' // not a key shape on purpose (the commit gate scans fixtures too)
const AGENT = 'agent_0123456789abcdefghij'
const settings = (over: Record<string, string> = {}) => {
  const all: Record<string, string> = { VOICE_LIVE_ELEVENLABS_AGENT_ID: AGENT, VOICE_LIVE_ELEVENLABS_VAULT_ID: 'el-voice', ...over }
  return (k: string) => all[k] ?? ''
}
const vault = (entries: Record<string, string> = { 'el-voice': KEY }) => (id: string) => entries[id] ?? null
const noFetch: VoiceFetch = async () => { throw new Error('no network in this test') }
const code = async (p: Promise<unknown>) => p.then(() => 'resolved', (e) => (e instanceof VoiceTokenError ? e.code : `other:${String(e)}`))

/** A second provider, to test the selection: it answers with whatever grant it is given. */
const fake = (id: string, grant: (key: string) => VoiceTokenGrant, on = true): VoiceProviderAdapter => ({
  id, configured: () => on, secretId: () => `${id}-key`, mint: async ({ key }) => grant(key),
})

describe('which provider a request gets', () => {
  const a = fake('alpha', () => ({ provider: 'alpha', token: 't-a', connect: {} }))
  const b = fake('beta', () => ({ provider: 'beta', token: 't-b', connect: {} }))
  const both = { adapters: [a, b], secret: vault({ 'alpha-key': 'ka', 'beta-key': 'kb' }) }

  it('live = configured AND a key in the vault, in adapter order', () => {
    expect(liveVoiceProviders({ ...both, setting: () => '' })).toEqual(['alpha', 'beta'])
    expect(liveVoiceProviders({ adapters: [a, b], secret: vault({ 'beta-key': 'kb' }), setting: () => '' })).toEqual(['beta'])
    expect(liveVoiceProviders({ adapters: [a, b], secret: vault({ 'alpha-key': '  ', 'beta-key': 'kb' }), setting: () => '' })).toEqual(['beta'])
    expect(liveVoiceProviders({ adapters: [fake('alpha', () => ({ provider: 'alpha', token: 't', connect: {} }), false), b], secret: both.secret, setting: () => '' })).toEqual(['beta'])
  })

  it('the named one when live; the default when live; else the first live one', () => {
    expect(pickVoiceProvider('beta', { ...both, setting: () => '' })).toBe('beta')
    expect(pickVoiceProvider(undefined, { ...both, setting: (k) => (k === 'VOICE_LIVE_PROVIDER' ? 'beta' : '') })).toBe('beta')
    expect(pickVoiceProvider('', { ...both, setting: () => '' })).toBe('alpha')
    expect(pickVoiceProvider(undefined, { ...both, setting: (k) => (k === 'VOICE_LIVE_PROVIDER' ? 'gamma' : '') })).toBe('alpha')
  })

  it('a named provider that is not live is refused, never swapped for another account', () => {
    const onlyBeta = { adapters: [a, b], secret: vault({ 'beta-key': 'kb' }), setting: () => '' }
    expect(() => pickVoiceProvider('alpha', onlyBeta)).toThrowError(new VoiceTokenError('provider_not_enabled'))
    expect(() => pickVoiceProvider('gamma', onlyBeta)).toThrowError(new VoiceTokenError('provider_not_enabled'))
    expect(() => pickVoiceProvider(undefined, { adapters: [a, b], secret: vault({}), setting: () => '' })).toThrowError(new VoiceTokenError('voice_off'))
  })
})

describe('issueVoiceToken', () => {
  const deps = (adapter: VoiceProviderAdapter, key = 'the-vault-key-0123456789') =>
    ({ adapters: [adapter], setting: () => '', secret: vault({ [`${adapter.id}-key`]: key }), fetch: noFetch })

  it('hands the adapter the vault key and returns its grant', async () => {
    let seen = ''
    const ad = fake('alpha', (key) => { seen = key; return { provider: 'alpha', token: 'tok', expiresInS: 600, connect: { room: 'r1' } } })
    await expect(issueVoiceToken({ agent: 'lucy' }, deps(ad))).resolves.toEqual({ provider: 'alpha', token: 'tok', expiresInS: 600, connect: { room: 'r1' } })
    expect(seen).toBe('the-vault-key-0123456789')
  })

  it('refuses a grant that carries the vault key, whole or inside another value', async () => {
    const k = 'the-vault-key-0123456789'
    const grants: VoiceTokenGrant[] = [
      { provider: 'alpha', token: k, connect: {} },
      { provider: 'alpha', token: `Bearer ${k}`, connect: {} },
      { provider: 'alpha', token: 'tok', connect: { url: `wss://x/?key=${k}` } },
      { provider: 'alpha', token: 'tok', connect: { [k]: 'v' } },
    ]
    for (const g of grants) {
      expect(await code(issueVoiceToken({ agent: 'lucy' }, deps(fake('alpha', () => g), k)))).toBe('provider_bad_reply')
    }
  })

  it('refuses a grant of another shape', async () => {
    for (const g of [
      { provider: 'beta', token: 'tok', connect: {} },
      { provider: 'alpha', token: '', connect: {} },
      { provider: 'alpha', token: 'tok', expiresInS: 0, connect: {} },
      { provider: 'alpha', token: 'tok', expiresInS: 1.5, connect: {} },
      { provider: 'alpha', token: 'tok', connect: { n: 1 as unknown as string } },
      { provider: 'alpha', token: 'tok', connect: [] as unknown as Record<string, string> },
    ]) {
      expect(await code(issueVoiceToken({ agent: 'lucy' }, deps(fake('alpha', () => g as VoiceTokenGrant))))).toBe('provider_bad_reply')
    }
  })

  it('an adapter error leaves as a fixed code, never with its own text', async () => {
    const throwing: VoiceProviderAdapter = { id: 'alpha', configured: () => true, secretId: () => 'alpha-key',
      mint: async ({ key }) => { throw new Error(`connect ECONNREFUSED https://x/?k=${key}`) } }
    const err = await issueVoiceToken({ agent: 'lucy' }, deps(throwing)).catch((e) => e)
    expect(err).toBeInstanceOf(VoiceTokenError)
    expect(err.code).toBe('provider_unreachable')
    expect(String(err.message)).toBe('voice token: provider_unreachable')
    const own: VoiceProviderAdapter = { ...throwing, mint: async () => { throw new VoiceTokenError('provider_refused') } }
    expect(await code(issueVoiceToken({ agent: 'lucy' }, deps(own)))).toBe('provider_refused')
  })
})

describe('the ElevenLabs adapter', () => {
  const run = (fetch: VoiceFetch, over: Record<string, string> = {}) =>
    issueVoiceToken({ agent: 'lucy' }, { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault(), fetch })

  it('asks the token endpoint for the configured agent with the key in the header, and returns the token', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = []
    const grant = await run(async (url, init) => { calls.push({ url, ...init }); return { status: 200, json: async () => ({ token: 'jwt.abc', conversation_id: 'conv_1' }) } })
    expect(grant).toEqual({ provider: 'elevenlabs', token: 'jwt.abc', connect: { conversation_id: 'conv_1' } })
    expect(calls).toEqual([{ url: `${ELEVENLABS_API}/v1/convai/conversation/token?agent_id=${AGENT}`, method: 'GET', headers: { [ELEVENLABS_KEY_HEADER]: KEY } }])
    // The key travels in the header only: never in the URL, never in a body.
    expect(calls[0].url).not.toContain(KEY)
    expect(calls[0].body).toBeUndefined()
  })

  it('reads the expiry from the token\'s own exp, and leaves it out when there is none to read', async () => {
    const jwt = (claims: unknown) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
    const now = 1_796_400_000_000
    expect(jwtSecondsLeft(jwt({ exp: now / 1000 + 900 }), now)).toBe(900)
    expect(jwtSecondsLeft(jwt({ exp: now / 1000 + 900.9 }), now + 400)).toBe(900)
    for (const t of [jwt({ exp: now / 1000 }), jwt({ exp: now / 1000 - 5 }), jwt({ exp: '900' }), jwt({}), jwt(null), 'h.not-base64-json.s', 'two.parts', 'opaque-token', '']) {
      expect(jwtSecondsLeft(t, now), t).toBeUndefined()
    }
    const soon = jwt({ sub: 'x', exp: Math.floor(Date.now() / 1000) + 900 })
    const grant = await run(async () => ({ status: 200, json: async () => ({ token: soon, conversation_id: 'conv_1' }) }))
    expect(grant.token).toBe(soon)
    expect(grant.expiresInS).toBeGreaterThan(890)
    expect(grant.expiresInS).toBeLessThanOrEqual(900)
  })

  it('only the main agent\'s voice mode gets the provider agent that has the decision tool', async () => {
    const MAIN = 'agent_mainmainmain01'
    const asked: string[] = []
    const fetch: VoiceFetch = async (url) => { asked.push(new URL(url).searchParams.get('agent_id') ?? ''); return { status: 200, json: async () => ({ token: 'tok', conversation_id: 'conv_1' }) } }
    const go = (req: { agent: string; main?: boolean }, over: Record<string, string>) =>
      issueVoiceToken(req, { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault(), fetch })
    const both = { VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID: MAIN }
    await go({ agent: 'marveen', main: true }, both)
    await go({ agent: 'lucy', main: false }, both)
    await go({ agent: 'lucy' }, both)
    // A client that names the main agent's slug does not decide `main`: only the caller's flag does.
    await go({ agent: 'marveen' }, both)
    // No main agent set: the main agent gets the shared one too.
    await go({ agent: 'marveen', main: true }, {})
    expect(asked).toEqual([MAIN, AGENT, AGENT, AGENT, AGENT])
    // A malformed main id is refused for the main agent, and never reaches the URL.
    expect(await code(go({ agent: 'marveen', main: true }, { VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID: 'agent_x&evil=1' }))).toBe('provider_not_enabled')
    expect(asked).toHaveLength(5)
  })

  it('every failure is a fixed code', async () => {
    expect(await code(run(async () => ({ status: 401, json: async () => ({ detail: `bad key ${KEY}` }) })))).toBe('provider_refused')
    expect(await code(run(async () => ({ status: 200, json: async () => ({ token: '', conversation_id: 'c' }) })))).toBe('provider_bad_reply')
    expect(await code(run(async () => ({ status: 200, json: async () => ({ token: 't' }) })))).toBe('provider_bad_reply')
    expect(await code(run(async () => ({ status: 200, json: async () => null })))).toBe('provider_bad_reply')
    expect(await code(run(async () => ({ status: 200, json: async () => { throw new Error('not json') } })))).toBe('provider_bad_reply')
    expect(await code(run(async () => { throw new Error(`getaddrinfo ${KEY}`) }))).toBe('provider_unreachable')
    // A provider that echoes the key as the token is refused by the issuer.
    expect(await code(run(async () => ({ status: 200, json: async () => ({ token: KEY, conversation_id: 'c' }) })))).toBe('provider_bad_reply')
  })

  it('is not live without an agent id, a vault id or a key', async () => {
    const live = (over: Record<string, string>, entries?: Record<string, string>) =>
      liveVoiceProviders({ adapters: [elevenLabsVoice], setting: settings(over), secret: vault(entries) })
    expect(live({})).toEqual(['elevenlabs'])
    expect(live({ VOICE_LIVE_ELEVENLABS_AGENT_ID: '' })).toEqual([])
    expect(live({ VOICE_LIVE_ELEVENLABS_AGENT_ID: 'agent_x&evil=1' })).toEqual([])
    expect(live({ VOICE_LIVE_ELEVENLABS_VAULT_ID: '' })).toEqual([])
    expect(live({}, {})).toEqual([])
    expect(await code(run(noFetch, { VOICE_LIVE_ELEVENLABS_AGENT_ID: '' }))).toBe('voice_off')
  })
})

describe('the settings', () => {
  it('are owner-gated, overrides-only (a .env line never sets them), not secret, and validated', () => {
    for (const key of ['VOICE_LIVE_PROVIDER', 'VOICE_LIVE_ELEVENLABS_AGENT_ID', 'VOICE_LIVE_ELEVENLABS_MAIN_AGENT_ID', 'VOICE_LIVE_ELEVENLABS_VAULT_ID']) {
      const def = getSettingDefinition(key)
      expect(def, key).toBeDefined()
      expect(def!.ownerGated, key).toBe(true)
      // Dani 38092 K1: the .env is a file a process can write without the owner check.
      expect(isOverridesOnly(def!), key).toBe(true)
      expect(def!.envStillApplies, key).toBeUndefined()
      expect(envValueTightens(def!, 'anything'), key).toBe(false)
      expect(def!.secret, key).toBe(false)
      expect(validateSettingValue(def!, '').ok, key).toBe(true)
    }
    const ok = (key: string, v: string) => validateSettingValue(getSettingDefinition(key)!, v).ok
    expect(ok('VOICE_LIVE_PROVIDER', 'elevenlabs')).toBe(true)
    expect(ok('VOICE_LIVE_PROVIDER', 'Eleven Labs')).toBe(false)
    expect(ok('VOICE_LIVE_ELEVENLABS_AGENT_ID', AGENT)).toBe(true)
    expect(ok('VOICE_LIVE_ELEVENLABS_AGENT_ID', 'agent_x&evil=1')).toBe(false)
    expect(ok('VOICE_LIVE_ELEVENLABS_VAULT_ID', 'el-voice')).toBe(true)
    expect(ok('VOICE_LIVE_ELEVENLABS_VAULT_ID', '../x')).toBe(false)
  })
})
