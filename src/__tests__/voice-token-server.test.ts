import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { MxdDashError, type MxdDashReply } from '../web/mxd-dash.js'
import { VoiceTokenError, type VoiceTokenGrant } from '../web/voice-token.js'
import { serveOneVoiceRequest, startVoiceTokenServer, voicePauseMs, VOICE_BACKOFF_MS, VOICE_BUSY_MS, VOICE_WAIT_TIMEOUT_MS, type VoiceServeDeps } from '../web/voice-token-server.js'

const ID = '0123456789abcdef'
const TOKEN = 'provider-token-value-not-a-key'
const grant = (over: Partial<VoiceTokenGrant> = {}): VoiceTokenGrant => ({ provider: 'elevenlabs', token: TOKEN, expiresInS: 900, connect: { conversation_id: 'conv_1' }, ...over })

function rig(replies: Array<MxdDashReply | Error>, over: Partial<VoiceServeDeps> = {}) {
  const calls: Array<{ request: Record<string, unknown>; timeoutMs: number }> = []
  const issued: Array<{ agent: string; main: boolean; provider?: string; language?: string }> = []
  const recorded: Array<[string, string]> = []
  const deps: VoiceServeDeps = {
    call: async (request, timeoutMs) => {
      calls.push({ request, timeoutMs })
      const next = replies.shift()
      if (next === undefined) throw new Error('no reply scripted')
      if (next instanceof Error) throw next
      return next
    },
    enabled: () => true,
    issue: async (req) => { issued.push(req); return grant() },
    options: async () => { throw new VoiceTokenError('voice_off') },
    optionsV2: async () => { throw new VoiceTokenError('voice_off') },
    save: async () => ({ error: 'write_failed' }),
    mainAgentId: 'marveen',
    record: (agent, provider) => { recorded.push([agent, provider]) },
    ...over,
  }
  return { deps, calls, issued, recorded }
}
const wait = (request: unknown): MxdDashReply => ({ ok: true, request })

describe('serveOneVoiceRequest', () => {
  it('takes a request, mints, hands the grant back once and records the agent and the provider only', async () => {
    const r = rig([wait({ id: ID, agent: 'lucy', provider: null }), { ok: true, sent: true }])
    expect(await serveOneVoiceRequest(r.deps)).toBe('granted')
    expect(r.calls).toEqual([
      { request: { verb: 'voice_request_wait' }, timeoutMs: VOICE_WAIT_TIMEOUT_MS },
      { request: { verb: 'voice_token_put', id: ID, provider: 'elevenlabs', token: TOKEN, connect: { conversation_id: 'conv_1' }, expires_in: 900 }, timeoutMs: 15_000 },
    ])
    expect(r.issued).toEqual([{ agent: 'lucy', main: false }])
    expect(r.recorded).toEqual([['lucy', 'elevenlabs']])
    expect(JSON.stringify(r.recorded)).not.toContain(TOKEN)
  })

  it('`main` needs both: mxd names the agent its main one AND it is this install\'s main agent; a named provider is passed on', async () => {
    const asks = [
      { id: ID, agent: 'marveen', main: true, provider: 'elevenlabs' }, // both
      { id: ID, agent: 'marveen' }, // mxd did not say so
      { id: ID, agent: 'marveen', main: false },
      { id: ID, agent: 'marveen', main: 'true' }, // only the boolean counts
      { id: ID, agent: 'marveen', main: 1 },
      { id: ID, agent: 'lucy', main: true }, // mxd's main agent is not this install's
      { id: ID, agent: 'marveen2', main: true },
    ]
    const r = rig(asks.flatMap((a) => [wait(a), { ok: true }]))
    for (const _ of asks) await serveOneVoiceRequest(r.deps)
    expect(r.issued).toEqual([
      { agent: 'marveen', main: true, provider: 'elevenlabs' },
      { agent: 'marveen', main: false }, { agent: 'marveen', main: false }, { agent: 'marveen', main: false }, { agent: 'marveen', main: false },
      { agent: 'lucy', main: false }, { agent: 'marveen2', main: false },
    ])
  })

  // GROMZOVOICELANG1208: the language the owner picked in the app is passed to the mint, of the closed list only.
  it('passes the request\'s language on, and does not serve one off the list', async () => {
    const r = rig([wait({ id: ID, agent: 'lucy', language: 'hu' }), { ok: true }, wait({ id: ID, agent: 'lucy', language: 'en' }), { ok: true }, wait({ id: ID, agent: 'lucy', language: null }), { ok: true }])
    for (let i = 0; i < 3; i++) expect(await serveOneVoiceRequest(r.deps)).toBe('granted')
    expect(r.issued).toEqual([{ agent: 'lucy', main: false, language: 'hu' }, { agent: 'lucy', main: false, language: 'en' }, { agent: 'lucy', main: false }])
    for (const language of ['de', 'HU', 'hu-HU', '', 7]) {
      const bad = rig([wait({ id: ID, agent: 'lucy', language })])
      expect(await serveOneVoiceRequest(bad.deps), String(language)).toBe('bad_reply')
      expect(bad.issued).toEqual([])
    }
  })

  it('leaves expires_in out when the grant has none', async () => {
    const r = rig([wait({ id: ID, agent: 'lucy' }), { ok: true }], { issue: async () => grant({ expiresInS: undefined }) })
    await serveOneVoiceRequest(r.deps)
    expect(r.calls[1].request).toEqual({ verb: 'voice_token_put', id: ID, provider: 'elevenlabs', token: TOKEN, connect: { conversation_id: 'conv_1' } })
  })

  it('answers a request it cannot serve with the fixed code, and records nothing', async () => {
    const r = rig([wait({ id: ID, agent: 'lucy' }), { ok: true }], { issue: async () => { throw new VoiceTokenError('provider_refused') } })
    expect(await serveOneVoiceRequest(r.deps)).toBe('refused')
    expect(r.calls[1].request).toEqual({ verb: 'voice_token_put', id: ID, error: 'provider_refused' })
    expect(r.recorded).toEqual([])
    // Anything else an issuer throws becomes one fixed code: its message never travels.
    const odd = rig([wait({ id: ID, agent: 'lucy' }), { ok: true }], { issue: async () => { throw new Error(`boom ${TOKEN} https://api.example/x`) } })
    expect(await serveOneVoiceRequest(odd.deps)).toBe('refused')
    expect(odd.calls[1].request).toEqual({ verb: 'voice_token_put', id: ID, error: 'issuer_failed' })
  })

  it('a grant mxd could not deliver is not recorded as given', async () => {
    for (const put of [{ ok: false, error: 'device_unverified' }, { ok: false, error: 'unknown_request' }, new MxdDashError('timeout')]) {
      const r = rig([wait({ id: ID, agent: 'lucy' }), put])
      expect(await serveOneVoiceRequest(r.deps)).toBe('not_delivered')
      expect(r.recorded).toEqual([])
    }
  })

  it('does not ask mxd at all while no provider is live', async () => {
    const r = rig([], { enabled: () => false })
    expect(await serveOneVoiceRequest(r.deps)).toBe('off')
    expect(r.calls).toEqual([])
  })

  it('names what the wait came back with, and mints nothing for it', async () => {
    const cases: Array<[MxdDashReply | Error, string]> = [
      [wait(null), 'idle'],
      [{ ok: true }, 'idle'],
      [{ ok: false, error: 'already_waiting' }, 'busy'],
      [{ ok: false, error: 'unknown_verb' }, 'unsupported'],
      [{ ok: false, error: 'unavailable' }, 'unsupported'],
      [{ ok: false, error: 'forbidden' }, 'bad_reply'],
      [new MxdDashError('not_running'), 'mxd_down'],
      [new MxdDashError('no_access'), 'mxd_down'],
      [new MxdDashError('timeout'), 'bad_reply'],
      [new MxdDashError('malformed'), 'bad_reply'],
      // A request that is not the agreed shape is not served: no mint, no put.
      [wait({ id: 'short', agent: 'lucy' }), 'bad_reply'],
      [wait({ id: ID, agent: 'Lucy' }), 'bad_reply'],
      [wait({ id: ID, agent: 'lucy', provider: 'Eleven Labs' }), 'bad_reply'],
      [wait({ id: ID }), 'bad_reply'],
      [wait('x'), 'bad_reply'],
      [wait([ID]), 'bad_reply'],
    ]
    for (const [reply, round] of cases) {
      const r = rig([reply])
      expect(await serveOneVoiceRequest(r.deps), JSON.stringify(reply)).toBe(round)
      expect(r.issued).toEqual([])
      expect(r.calls).toHaveLength(1)
    }
  })
})

describe('the wiring', () => {
  it('the dashboard starts the live server once, with its services, and stops it on shutdown (Dani 38092 P8)', () => {
    const web = readFileSync(new URL('../web.ts', import.meta.url), 'utf8')
    expect(web).toContain("import { startLiveVoiceTokenServer } from './web/voice-token-live.js'\n")
    expect(web).toContain('  const voiceTokenServer = servicesOff ? undefined : startLiveVoiceTokenServer()\n')
    expect(web).toContain('    voiceTokenServer?.stop()\n')
    expect(web.split('startLiveVoiceTokenServer(').length - 1).toBe(1)
    const live = readFileSync(new URL('../web/voice-token-live.ts', import.meta.url), 'utf8')
    expect(live).toContain('    mainAgentId: MAIN_AGENT_ID,\n')
    expect(live).toContain('    enabled: () => liveVoiceProviders(base).length > 0,\n')
    expect(live).toContain("recordAction('voice_token_issued', `Live voice token issued for ${agent} (${provider})`, { agent, provider }, agent)")
  })
})

describe('the loop', () => {
  it('pauses after the rounds that would otherwise spin, and not after a served or an idle one', () => {
    expect(voicePauseMs('off')).toBe(VOICE_BACKOFF_MS)
    expect(voicePauseMs('unsupported')).toBe(VOICE_BACKOFF_MS)
    expect(voicePauseMs('mxd_down')).toBe(VOICE_BACKOFF_MS)
    expect(voicePauseMs('busy')).toBe(VOICE_BUSY_MS)
    expect(voicePauseMs('bad_reply')).toBe(VOICE_BUSY_MS)
    for (const r of ['idle', 'granted', 'refused', 'not_delivered'] as const) expect(voicePauseMs(r)).toBe(0)
  })

  it('goes round after round, survives a throwing dependency, and stops when told', async () => {
    const slept: number[] = []
    let rounds = 0
    let server: { stop: () => void } | null = null
    const r = rig([], {
      enabled: () => {
        rounds++
        if (rounds === 2) throw new Error('settings unreadable')
        if (rounds === 4) server?.stop()
        return false
      },
    })
    await new Promise<void>((done) => {
      server = startVoiceTokenServer(r.deps, async (ms) => { slept.push(ms); if (rounds >= 4) done() })
      // The loop's last round stops it before its sleep: release the test on the next turn too.
      setTimeout(done, 200)
    })
    expect(rounds).toBe(4)
    expect(slept).toEqual([VOICE_BACKOFF_MS, VOICE_BUSY_MS, VOICE_BACKOFF_MS])
    expect(r.calls).toEqual([])
  })
})
