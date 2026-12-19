// HOSTINGERAUTOSTART1208: a new agent starts at the end of its creation; a failed start is a warning, not a failed
// create (like the catalog install). Two flows end in a start, both through the /start route's own start:
//   - the dashboard wizard, after step 3 saved the owner's texts (a failed save leaves the agent stopped);
//   - the approved create (agent-create-approval.ts; its cases are in agent-create-approval-v2.test.ts).
// The bare POST /api/agents does not start (no new parameter; an API caller calls /start next).
// The wizard's real handler runs here against the real t() and both language files, with fetch as a recorder.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'

const h = vi.hoisted(() => ({
  starts: [] as Array<[string, unknown]>,
  desired: [] as string[],
  answer: { ok: true } as { ok: boolean; error?: string },
}))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  startAgentProcess: async (name: string, opts: unknown) => { h.starts.push([name, opts]); return h.answer },
}))
vi.mock('../web/agent-desired-state.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-desired-state.js')>()),
  addDesiredAgent: (name: string) => { h.desired.push(name) },
}))

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const HU_SRC = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
const EN_SRC = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')
const AGENTS_SRC = readFileSync(new URL('../web/routes/agents.ts', import.meta.url), 'utf-8')
const CREATE_SRC = readFileSync(new URL('../web/agent-create.ts', import.meta.url), 'utf-8')

const I18N = (() => {
  const window: { _i18n?: Record<string, Record<string, string>> } = {}
  new Function('window', `${HU_SRC}\n${EN_SRC}`)(window)
  return window._i18n!
})()
const T_SRC = (() => {
  const i = APP.indexOf('window.t = function t(')
  const end = APP.indexOf('\n  }\n', i)
  return APP.slice(APP.indexOf('function t(', i), end + 4)
})()
function makeT(lang: 'hu' | 'en') {
  const window = { _lang: lang, _i18n: I18N, _brandTokens: { brand: 'Marveen', bot: 'Marveen', agentId: 'marveen' } }
  return new Function('window', 'localStorage', `return ${T_SRC}`)(window, { getItem: () => null }) as (k: string, p?: Record<string, unknown>) => string
}
function arrowAfter(anchor: string): string {
  const i = APP.indexOf(anchor)
  if (i < 0) return ''
  const start = APP.indexOf('async () => {', i)
  let depth = 0
  for (let j = APP.indexOf('{', start); j < APP.length; j++) {
    if (APP[j] === '{') depth++
    else if (APP[j] === '}' && --depth === 0) return APP.slice(start, j + 1)
  }
  return ''
}
const WIZARD_CREATE = arrowAfter("document.getElementById('wizardCreateBtn').addEventListener('click', ")
// CODEXAGENTUX1214: the wizard maps a Codex start error to the owner's words with this app.js function
const ENGINE_START_TEXT = (() => {
  const i = APP.indexOf('function engineStartErrorText(')
  return i < 0 ? '' : APP.slice(i, APP.indexOf('\n}\n', i) + 2)
})()

type Reply = { ok: boolean; data?: Record<string, unknown> } | Error
async function wizardCreate(lang: 'hu' | 'en', put: Reply, start: Reply, current: { name: string; engine?: string; connected?: boolean } | null = { name: 'anna', engine: 'claude' }) {
  const calls: string[] = []
  const toasts: Array<[string, unknown]> = []
  const after: string[] = []
  const part = { hidden: false }
  const btn = { disabled: false, querySelector: () => part }
  const field = { value: '' }
  // CREATEOVERVIEW1219: the "no channel" notice on the Overview tab; only the create shows it.
  const notice = { set hidden(v: boolean) { if (!v) after.push('no-channel-notice') } }
  const reply = (r: Reply) => {
    if (r instanceof Error) throw r
    return { ok: r.ok, json: async () => r.data ?? {} }
  }
  const handler = new Function(
    'wizardCreatedName', 'wizardTextsLoaded', 'agentName', 'document', 'fetch', 't', 'showToast', 'closeModal', 'agentWizardOverlay',
    'loadAgents', 'openAgentDetail', 'switchAgentTab', 'currentAgent', 'showCodexLoginStep', 'engineStartErrorText', 'agentOwnChannelConnected', `return ${WIZARD_CREATE}`,
  )(
    'anna', true, field, { getElementById: (id: string) => (id === 'wizardCreateBtn' ? btn : id === 'agentNoChannelNotice' ? notice : field) },
    async (url: string, init: { method: string }) => {
      calls.push(`${init.method} ${url}`)
      return reply(init.method === 'PUT' ? put : start)
    },
    makeT(lang), (m: string, o: unknown) => { toasts.push([m, o]) }, () => { after.push('close') }, {},
    async () => { after.push('list') }, async () => { after.push('detail') }, (tab: string) => { after.push(`tab ${tab}`) },
    current, () => { after.push('codex-login') }, new Function('t', `return ${ENGINE_START_TEXT}`)(makeT(lang)),
    (a: { connected?: boolean }) => !!a.connected,
  ) as () => Promise<void>
  await handler()
  return { calls, toasts, after }
}

const NO_AUTH = 'no-claude-auth: this install has no Claude subscription login. Switch the agent to the Hostinger AI Router (agent settings, Model), add a Claude login, or give the agent its own auth.'

describe('the wizard starts the new agent after step 3', () => {
  it('the handler was found', () => { expect(WIZARD_CREATE).not.toBe('') })

  it('saves the texts first, then starts the agent through /start; created toast, then the Overview with the no-channel notice', async () => {
    const r = await wizardCreate('hu', { ok: true }, { ok: true })
    expect(r.calls).toEqual(['PUT /api/agents/anna', 'POST /api/agents/anna/start'])
    expect(r.toasts).toEqual([['Ügynök létrehozva.', 'success']])
    expect(r.after).toEqual(['close', 'list', 'detail', 'no-channel-notice'])
  })

  it('a failed save of the texts: no start, and the toast says the agent was not started', async () => {
    const r = await wizardCreate('en', { ok: false, data: { error: 'Disk full' } }, { ok: true })
    expect(r.calls).toEqual(['PUT /api/agents/anna'])
    expect(r.toasts).toEqual([['Error: The texts could not be saved (Disk full), so the agent was not started.', 'error']])
    expect(r.after).toEqual([])
  })

  it.each([
    ['hu', 'Az ügynök létrejött, de nem indult el. Agent dir broken'],
    ['en', 'The agent was created, but it did not start. Agent dir broken'],
  ] as const)('a failed start is a warning with the reason, and the wizard still finishes (%s)', async (lang, want) => {
    const r = await wizardCreate(lang, { ok: true }, { ok: false, data: { error: 'Agent dir broken' } })
    expect(r.calls).toEqual(['PUT /api/agents/anna', 'POST /api/agents/anna/start'])
    expect(r.toasts).toEqual([[want, { kind: 'warn', duration: 12000 }]])
    expect(r.after).toEqual(['close', 'list', 'detail', 'no-channel-notice'])
  })

  it.each([
    ['hu', 'Az ügynök létrejött, de nem indult el. Ezen a telepítésen nincs Claude-előfizetéses bejelentkezés, ezért egy Claude-modellen futó ügynök nem tud belépni, és nem indul el.'],
    ['en', 'The agent was created, but it did not start. This install has no Claude subscription login, so an agent on a Claude model cannot sign in and will not start.'],
  ] as const)('the Hostinger router install with no Claude login says it in the owner\'s words (%s)', async (lang, want) => {
    const r = await wizardCreate(lang, { ok: true }, { ok: false, data: { error: NO_AUTH } })
    expect(r.toasts).toEqual([[want, { kind: 'warn', duration: 12000 }]])
  })

  it('a start answer lost on the network is a warning too, not an error', async () => {
    const r = await wizardCreate('en', { ok: true }, new Error('net down'))
    expect(r.toasts).toEqual([['The agent was created, but it did not start. net down', { kind: 'warn', duration: 12000 }]])
    expect(r.after).toEqual(['close', 'list', 'detail', 'no-channel-notice'])
  })

  it('an agent already running (the monitor was quicker) counts as started', async () => {
    const r = await wizardCreate('en', { ok: true }, { ok: false, data: { error: 'Agent is already running' } })
    expect(r.toasts).toEqual([['Agent created.', 'success']])
  })

  it('a Codex agent lands on its Codex login, with no channel notice; its missing login is said in the owner\'s words', async () => {
    expect(ENGINE_START_TEXT).not.toBe('')
    const missing = 'The Codex agent has no login yet: its Codex home /x/agents/anna/.codex-home holds no auth.json. It does not start until the Codex login is done for this agent.'
    const r = await wizardCreate('hu', { ok: true }, { ok: false, data: { error: missing } }, { name: 'anna', engine: 'codex' })
    expect(r.toasts).toEqual([['Az ügynök létrejött, de nem indult el. ' + I18N.hu['agents.engineStart.login_missing'], { kind: 'warn', duration: 12000 }]])
    expect(r.after).toEqual(['close', 'list', 'detail', 'codex-login'])
    const claude = await wizardCreate('hu', { ok: true }, { ok: true }, { name: 'anna', engine: 'claude' })
    expect(claude.after).toEqual(['close', 'list', 'detail', 'no-channel-notice'])
  })

  it('an agent that already has a channel gets no notice; nor does another agent, or none, when the detail did not open', async () => {
    for (const current of [{ name: 'anna', engine: 'claude', connected: true }, { name: 'bela', engine: 'claude' }, { name: 'bela', engine: 'codex' }, null]) {
      const r = await wizardCreate('hu', { ok: true }, { ok: true }, current)
      expect(r.after, JSON.stringify(current)).toEqual(['close', 'list', 'detail'])
    }
  })

  it('a start error with no text falls back to "unknown"', async () => {
    const r = await wizardCreate('hu', { ok: true }, { ok: false, data: {} })
    expect(r.toasts).toEqual([['Az ügynök létrejött, de nem indult el. Ismeretlen', { kind: 'warn', duration: 12000 }]])
  })

  it('the two new texts are in both language files, with no dash', () => {
    for (const k of ['agents.wizard.created_not_started', 'agents.wizard.not_started_save_failed']) {
      for (const l of ['hu', 'en']) {
        expect(I18N[l][k], `${l} ${k}`).toBeTruthy()
        expect(I18N[l][k]).not.toMatch(/[\u2013\u2014]/)
      }
    }
  })
})

describe('one start path: the /start route and the approved create share startAgentAndKeepUp', () => {
  beforeEach(() => { h.starts.length = 0; h.desired.length = 0; h.answer = { ok: true } })

  it('a start that ran records the intent to keep the agent up', async () => {
    const { startAgentAndKeepUp } = await import('../web/routes/agents.js')
    expect(await startAgentAndKeepUp('anna', { fresh: true })).toEqual({ ok: true })
    expect(h.starts).toEqual([['anna', { fresh: true }]])
    expect(h.desired).toEqual(['anna'])
  })

  it('an agent already running is recorded too; a failed start is not', async () => {
    const { startAgentAndKeepUp } = await import('../web/routes/agents.js')
    h.answer = { ok: false, error: 'Agent is already running' }
    await startAgentAndKeepUp('anna')
    h.answer = { ok: false, error: NO_AUTH }
    expect(await startAgentAndKeepUp('bela')).toEqual({ ok: false, error: NO_AUTH })
    expect(h.desired).toEqual(['anna'])
  })

  it('never starts the main agent, whoever calls it', async () => {
    const { startAgentAndKeepUp } = await import('../web/routes/agents.js')
    const { MAIN_AGENT_ID } = await import('../config.js')
    expect(await startAgentAndKeepUp(MAIN_AGENT_ID)).toEqual({ ok: false, error: 'Main agent lifecycle is service-managed' })
    expect(h.starts).toEqual([])
    expect(h.desired).toEqual([])
  })

  it('the /start route starts through it, and the route body has no start of its own', () => {
    const i = AGENTS_SRC.indexOf("const startMatch = path.match(/^\\/api\\/agents\\/([^/]+)\\/start$/)")
    expect(i).toBeGreaterThan(-1)
    const route = AGENTS_SRC.slice(i, AGENTS_SRC.indexOf('const stopMatch', i))
    expect(route).toContain('await startAgentAndKeepUp(name, { fresh: startFresh })')
    expect(route).not.toContain('startAgentProcess(')
    expect(route).not.toContain('addDesiredAgent(')
  })

  it('the bare create (POST /api/agents, createAgentFromSpec) does not start the agent', () => {
    expect(CREATE_SRC).not.toMatch(/startAgentProcess\(|startAgentAndKeepUp\(|addDesiredAgent\(/)
  })
})
