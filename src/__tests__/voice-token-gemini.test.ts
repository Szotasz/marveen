// GROMZOVOICEGEMINI1207: the Gemini Live adapter of the install's voice token issuer. No test here reaches a network:
// the provider is a fake fetch, and every name is invented. The session config is fixed in the token by the install:
// every field the provider gets is asserted here, so a change to it is a reviewed change.
import { describe, expect, it } from 'vitest'
import {
  GEMINI_API, GEMINI_KEY_HEADER, GEMINI_NEW_SESSION_S, VOICE_MAX_CALL_S, VOICE_PROVIDER_ADAPTERS, VoiceTokenError,
  geminiFunctionDeclarations, geminiLiveVoice, geminiSessionSettings, geminiSetupModel, geminiTokenRequest, issueVoiceToken,
  liveVoiceProviders, pickVoiceProvider,
  type GeminiSessionSettings, type VoiceCallContext, type VoiceFetch,
} from '../web/voice-token.js'
import { TEAM_ANSWER_PREFIX, VOICE_CALL_TEMPO_LINE, voiceCallInstructions, voiceCallTools } from '../web/voice-call-script.js'
import { envValueTightens, getSettingDefinition, isOverridesOnly, validateSettingValue } from '../config-registry.js'

const KEY = 'fixture-vault-value-gemini-0123' // not a key shape on purpose (the commit gate scans fixtures too)
const NOW = Date.UTC(2026, 11, 7, 19, 30, 0)
const CALL: VoiceCallContext = { agentName: 'Lucy', team: ['Marveen', 'Lucy'], nowMs: NOW, timeZone: 'Europe/Lisbon' }
// Invented on purpose: no provider model or voice name from the documentation goes into the code or the tests.
const CHOSEN: GeminiSessionSettings = { model: 'fixture-live-model', voice: 'Fixturevoice' }
const GM: Record<string, string> = {
  VOICE_LIVE_GEMINI_VAULT_ID: 'gm-voice',
  VOICE_LIVE_GEMINI_MODEL: CHOSEN.model,
  VOICE_LIVE_GEMINI_VOICE: CHOSEN.voice,
}
const settings = (over: Record<string, string> = {}) => {
  const all: Record<string, string> = { ...GM, ...over }
  return (k: string) => all[k] ?? ''
}
const vault = (entries: Record<string, string> = { 'gm-voice': KEY }) => (id: string) => entries[id] ?? null
const noFetch: VoiceFetch = async () => { throw new Error('no network in this test') }
const code = async (p: Promise<unknown>) => p.then(() => 'resolved', (e) => (e instanceof VoiceTokenError ? e.code : `other:${String(e)}`))
const reply = (status: number, body: unknown): VoiceFetch => async () => ({ status, json: async () => body })
const iso = (s: number) => new Date(NOW + s * 1000).toISOString()

type Call = { url: string; method: string; headers: Record<string, string>; body?: string }
const run = (fetch: VoiceFetch, req: { agent: string; main?: boolean } = { agent: 'lucy' }, over: Record<string, string> = {}) =>
  issueVoiceToken({ ...req, provider: 'gemini' }, { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault(), fetch, call: () => CALL })
type Body = { bidiGenerateContentSetup: { tools: Array<{ functionDeclarations: Array<{ name: string }> }> } }
const declNames = (b: Body) => b.bidiGenerateContentSetup.tools[0].functionDeclarations.map((d) => d.name)

describe('the Gemini Live adapter', () => {
  it('asks the auth token endpoint with the key in its header only, and returns the token with the call ceiling', async () => {
    const calls: Call[] = []
    const grant = await run(async (url, init) => {
      calls.push({ url, ...init })
      return { status: 200, json: async () => ({ name: 'auth_tokens/fixture', newSessionExpireTime: iso(60), expireTime: iso(7200) }) }
    })
    expect(grant).toEqual({ provider: 'gemini', token: 'auth_tokens/fixture', expiresInS: 60, connect: { max_call_s: String(VOICE_MAX_CALL_S), model: 'models/fixture-live-model' } })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`${GEMINI_API}/v1beta/auth_tokens`)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers).toEqual({ [GEMINI_KEY_HEADER]: KEY, 'Content-Type': 'application/json' })
    expect(GEMINI_KEY_HEADER).toBe('x-goog-api-key')
    expect(calls[0].url).not.toContain(KEY)
    expect(calls[0].body).not.toContain(KEY)
    // The mint adds the call's language (no request language, no DASHBOARD_LANG: Hungarian, the setting's default).
    expect(JSON.parse(calls[0].body!)).toEqual(geminiTokenRequest(false, { ...CALL, language: 'hu' }, CHOSEN))
  })

  // GROMZOVOICELANG1208: the owner's Hungarian came back transcribed as English and the answer was English: the
  // voice's language and the input transcription's are the call's, the one the owner picked in the app first.
  it('sets the voice and the input transcription to the call\'s language: the app\'s pick, else the install\'s', async () => {
    const body = async (req: { language?: string }, over: Record<string, string> = {}) => {
      let sent = ''
      await issueVoiceToken({ agent: 'lucy', provider: 'gemini', ...req }, {
        adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault(), call: () => CALL,
        fetch: async (_url, init) => { sent = init.body ?? ''; return { status: 200, json: async () => ({ name: 'auth_tokens/fixture', newSessionExpireTime: iso(60), expireTime: iso(7200) }) } },
      })
      const setup = JSON.parse(sent).bidiGenerateContentSetup
      return { code: setup.generationConfig.speechConfig.languageCode, hints: setup.inputAudioTranscription.languageCodes, text: setup.systemInstruction.parts[0].text as string }
    }
    expect(await body({ language: 'hu' }, { DASHBOARD_LANG: 'en' })).toMatchObject({ code: 'hu-HU', hints: ['hu-HU'] })
    expect(await body({ language: 'en' }, { DASHBOARD_LANG: 'hu' })).toMatchObject({ code: 'en-US', hints: ['en-US'] })
    expect(await body({}, { DASHBOARD_LANG: 'en' })).toMatchObject({ code: 'en-US', hints: ['en-US'] })
    expect(await body({}, { DASHBOARD_LANG: 'hu' })).toMatchObject({ code: 'hu-HU', hints: ['hu-HU'] })
    expect(await body({})).toMatchObject({ code: 'hu-HU', hints: ['hu-HU'] })
    // A value off the list never reaches the provider: the install's language stands.
    expect(await body({ language: 'de' }, { DASHBOARD_LANG: 'en' })).toMatchObject({ code: 'en-US', hints: ['en-US'] })
    const hu = await body({ language: 'hu' })
    expect(hu.text).toContain('Speak Hungarian by default, from your first word. Switch to another language only when the owner clearly speaks it.')
    expect((await body({ language: 'en' })).text).toContain('Speak English by default')
    // The voice itself stays the owner's choice next to the language.
    expect(geminiTokenRequest(false, { ...CALL, language: 'hu' }, CHOSEN).bidiGenerateContentSetup).toMatchObject({
      generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Fixturevoice' } }, languageCode: 'hu-HU' } },
      inputAudioTranscription: { languageCodes: ['hu-HU'] },
    })
  })

  it('fixes the whole session in the token: the owner\'s model and voice, the shared instructions and tools, transcription, resumption', () => {
    expect(geminiTokenRequest(false, CALL, CHOSEN)).toEqual({
      uses: 1,
      expireTime: iso(7200),
      newSessionExpireTime: iso(60),
      bidiGenerateContentSetup: {
        model: 'models/fixture-live-model',
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Fixturevoice' } } },
        },
        systemInstruction: { parts: [{ text: voiceCallInstructions(CALL) }] },
        tools: [{ functionDeclarations: geminiFunctionDeclarations(false) }],
        realtimeInputConfig: { automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_LOW' } },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        sessionResumption: {},
        contextWindowCompression: { slidingWindow: {} },
      },
    })
    // No field mask: the setup comes entirely from the token, the app's own setup is ignored.
    expect(Object.keys(geminiTokenRequest(true, CALL, CHOSEN))).not.toContain('fieldMask')
    expect(GEMINI_NEW_SESSION_S).toBe(60)
    expect(VOICE_MAX_CALL_S).toBe(7200)
    // Nothing that would make the model speak on its own.
    expect(JSON.stringify(geminiTokenRequest(true, CALL, CHOSEN))).not.toMatch(/proactiv/i)
    // The shared text, the team's-answer frame in it: the same words the OpenAI session gets.
    expect(voiceCallInstructions(CALL)).toContain(`A message that starts with ${TEAM_ANSWER_PREFIX.trim()} is the team's answer`)
  })

  it('GROMZOVOICETEMPO1209: the pace is asked for in the instructions the token locks, beside "keep answers short"', () => {
    // Gemini Live has no speaking-rate field: the speech config stays the voice and the language only.
    const setup = geminiTokenRequest(true, CALL, CHOSEN).bidiGenerateContentSetup as Record<string, any>
    for (const key of Object.keys(setup.generationConfig.speechConfig)) expect(['voiceConfig', 'languageCode']).toContain(key)
    const text: string = setup.systemInstruction.parts[0].text
    expect(VOICE_CALL_TEMPO_LINE).toBe('Speak at a brisk, natural conversational pace, never slow or drawn out.')
    expect(text).toContain(`Keep answers short, as in a spoken conversation.\n- ${VOICE_CALL_TEMPO_LINE}\n`)
    expect(text.split(VOICE_CALL_TEMPO_LINE).length).toBe(2)
  })

  it('the tools are the shared list, the decision tool only for the main agent\'s voice mode', async () => {
    for (const main of [false, true]) {
      expect(geminiFunctionDeclarations(main)).toEqual(voiceCallTools(main).map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })))
    }
    expect(geminiFunctionDeclarations(false).map((d) => d.name)).toEqual(['team_task', 'skip_turn', 'end_call'])
    expect(geminiFunctionDeclarations(true).map((d) => d.name)).toEqual(['team_task', 'propose_decision', 'skip_turn', 'end_call'])
    const bodies: Body[] = []
    const fetch: VoiceFetch = async (_url, init) => { bodies.push(JSON.parse(init.body!)); return { status: 200, json: async () => ({ name: 't1' }) } }
    await run(fetch, { agent: 'lucy' })
    await run(fetch, { agent: 'marveen', main: true })
    expect(declNames(bodies[0])).not.toContain('propose_decision')
    expect(declNames(bodies[1])).toContain('propose_decision')
  })

  it('every failure is a fixed code', async () => {
    expect(await code(run(reply(403, { error: { message: `bad key ${KEY}` } })))).toBe('provider_refused')
    expect(await code(run(reply(200, { name: '' })))).toBe('provider_bad_reply')
    expect(await code(run(reply(200, { expireTime: iso(60) })))).toBe('provider_bad_reply')
    expect(await code(run(reply(200, null)))).toBe('provider_bad_reply')
    expect(await code(run(async () => ({ status: 200, json: async () => { throw new Error('not json') } })))).toBe('provider_bad_reply')
    expect(await code(run(async () => { throw new Error(`getaddrinfo ${KEY}`) }))).toBe('provider_unreachable')
    // A provider that echoes the key as the token is refused by the issuer.
    expect(await code(run(reply(200, { name: KEY })))).toBe('provider_bad_reply')
  })

  it('leaves the expiry out when the reply has no start window still ahead', async () => {
    expect((await run(reply(200, { name: 't1' }))).expiresInS).toBeUndefined()
    expect((await run(reply(200, { name: 't1', newSessionExpireTime: iso(0) }))).expiresInS).toBeUndefined()
    expect((await run(reply(200, { name: 't1', newSessionExpireTime: 'soon' }))).expiresInS).toBeUndefined()
    expect((await run(reply(200, { name: 't1', newSessionExpireTime: 1e12 }))).expiresInS).toBeUndefined()
  })

  it('is live only with a vault id, a model, a voice and a key; named, it is never swapped for another provider', async () => {
    const live = (over: Record<string, string>, entries?: Record<string, string>) =>
      liveVoiceProviders({ adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(over), secret: vault(entries) })
    expect(live({})).toEqual(['gemini'])
    expect(live({ VOICE_LIVE_GEMINI_VAULT_ID: '' })).toEqual([])
    expect(live({ VOICE_LIVE_GEMINI_VAULT_ID: '../x' }, { '../x': KEY })).toEqual([])
    expect(live({ VOICE_LIVE_GEMINI_MODEL: '' })).toEqual([])
    expect(live({ VOICE_LIVE_GEMINI_VOICE: '' })).toEqual([])
    expect(live({ VOICE_LIVE_GEMINI_MODEL: 'models/fixture-live-model' })).toEqual([])
    expect(live({}, {})).toEqual([])
    expect(await code(run(noFetch, { agent: 'lucy' }, { VOICE_LIVE_GEMINI_MODEL: '' }))).toBe('voice_off')
    const el = { VOICE_LIVE_ELEVENLABS_AGENT_ID: 'agent_0123456789abcdefghij', VOICE_LIVE_ELEVENLABS_VAULT_ID: 'el-voice', VOICE_LIVE_GEMINI_VAULT_ID: '' }
    const deps = { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings(el), secret: vault({ 'el-voice': KEY }) }
    expect(() => pickVoiceProvider('gemini', deps)).toThrowError(new VoiceTokenError('provider_not_enabled'))
    // ElevenLabs and Gemini live, none named: the adapter order keeps ElevenLabs the default.
    const both = { adapters: VOICE_PROVIDER_ADAPTERS, setting: settings({ ...el, VOICE_LIVE_GEMINI_VAULT_ID: 'gm-voice' }), secret: vault({ 'el-voice': 'k1', 'gm-voice': 'k2' }) }
    expect(pickVoiceProvider(undefined, both)).toBe('elevenlabs')
    expect(VOICE_PROVIDER_ADAPTERS.map((a) => a.id)).toEqual(['elevenlabs', 'openai', 'gemini'])
    expect(geminiLiveVoice.id).toBe('gemini')
  })

  it('the session settings: model and voice required and shaped', () => {
    expect(geminiSessionSettings(settings())).toEqual(CHOSEN)
    expect(geminiSessionSettings(settings({ VOICE_LIVE_GEMINI_VOICE: '  Fixturevoice ' }))).toEqual(CHOSEN)
    for (const bad of [{ VOICE_LIVE_GEMINI_MODEL: '' }, { VOICE_LIVE_GEMINI_VOICE: '' }, { VOICE_LIVE_GEMINI_VOICE: '1voice' },
      { VOICE_LIVE_GEMINI_MODEL: 'Bad Model' }, { VOICE_LIVE_GEMINI_MODEL: 'm'.repeat(65) }] as Array<Record<string, string>>) {
      expect(geminiSessionSettings(settings(bad))).toBeNull()
    }
  })
})

describe('the Gemini settings', () => {
  it('are owner-gated, overrides-only, not secret, empty by default, and validated', () => {
    const cases: Array<[string, string, string]> = [
      ['VOICE_LIVE_GEMINI_VAULT_ID', 'gm-voice', '../x'],
      ['VOICE_LIVE_GEMINI_MODEL', 'fixture-live-model', 'models/x'],
      ['VOICE_LIVE_GEMINI_VOICE', 'Fixturevoice', 'bad voice'],
    ]
    for (const [key, good, bad] of cases) {
      const def = getSettingDefinition(key)
      expect(def, key).toBeDefined()
      expect(def!.ownerGated, key).toBe(true)
      expect(isOverridesOnly(def!), key).toBe(true)
      expect(def!.envStillApplies, key).toBeUndefined()
      expect(envValueTightens(def!, 'anything'), key).toBe(false)
      expect(def!.secret, key).toBe(false)
      expect(def!.default, key).toBe('')
      expect(validateSettingValue(def!, '').ok, key).toBe(true)
      expect(validateSettingValue(def!, good).ok, key).toBe(true)
      expect(validateSettingValue(def!, bad).ok, key).toBe(false)
    }
  })
})

// Samu 38829 (decision B): the grant names the model the token's setup locks, so the app's first message can name it
// without a model name of its own. One source: the two values can never differ.
describe('the Gemini grant names the locked model', () => {
  it('connect.model is always the model of the setup sent in the token', async () => {
    for (const model of ['fixture-live-model', 'other.fixture-2']) {
      const bodies: Array<{ bidiGenerateContentSetup: { model: string } }> = []
      const fetch: VoiceFetch = async (_url, init) => { bodies.push(JSON.parse(init.body!)); return { status: 200, json: async () => ({ name: 't1' }) } }
      const grant = await run(fetch, { agent: 'lucy' }, { VOICE_LIVE_GEMINI_MODEL: model })
      expect(grant.connect.model).toBe(`models/${model}`)
      expect(grant.connect.model).toBe(bodies[0].bidiGenerateContentSetup.model)
      expect(geminiSetupModel({ ...CHOSEN, model })).toBe(grant.connect.model)
    }
  })
})
