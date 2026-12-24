// CODEXOPEN1214: a Codex agent's access, Open (full-access) or Closed (relay), on the new agent form and the editor.
// Owner decision 12-14 (Marveen 98394, Samu 98395): a new agent is Open by default and is created WITHOUT a
// confirmation; in the editor, turning a Closed agent Open asks first, Open to Closed does not. The code is evaluated
// OUT OF the shipped web/app.js against a small fake DOM, so a copy in the test cannot keep passing after the shipped
// code changed; the markup, the wiring and the texts are pinned from the shipped files.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HTML = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')

class FakeEl {
  hidden = false
  disabled = false
  checked = false
  value = ''
  textContent = ''
  attrs: Record<string, string> = {}
  listeners: Record<string, Array<() => unknown>> = {}
  constructor(value = '') { this.value = value }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  addEventListener(type: string, fn: () => unknown) { (this.listeners[type] ??= []).push(fn) }
  async fire(type: string) { for (const fn of this.listeners[type] ?? []) await fn() }
}

const limitsKey = APP.match(/function codexLimitsKey\(agent\) \{[\s\S]*?\n\}/)
const START = '// CODEXOPEN1214 (owner decision 12-14'
const END = "document.getElementById('saveCodexSandboxBtn').addEventListener('click', saveCodexSandbox)\n"
const block = (() => {
  const i = APP.indexOf(START)
  const j = APP.indexOf(END, i)
  if (!limitsKey || i < 0 || j < 0) throw new Error('the CODEXOPEN1214 block or codexLimitsKey is not in web/app.js')
  return limitsKey[0] + '\n' + APP.slice(i, j + END.length)
})()

type Agent = { name: string, engine: string, codexSandbox?: string, codexWebSearch?: boolean, codexWebSearchAvailable?: boolean, running?: boolean, pending?: string[] }

function load(agent: Agent | null, opts: { confirm?: boolean, status?: number, body?: Record<string, unknown> } = {}) {
  const radios: Record<string, FakeEl[]> = {
    agent: [new FakeEl('full-access'), new FakeEl('relay')],
    editAgent: [new FakeEl('full-access'), new FakeEl('relay')],
  }
  const els: Record<string, FakeEl> = {
    agentCodexLimits: new FakeEl(), editAgentCodexLimits: new FakeEl(),
    editAgentCodexSandboxRunning: new FakeEl(), saveCodexSandboxBtn: new FakeEl(), editAgentCodexClosedNote: new FakeEl(),
    editAgentCodexWebSearch: new FakeEl(), editAgentCodexWebSearchRow: new FakeEl(), editAgentCodexWebSearchMacOnly: new FakeEl(),
  }
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    querySelectorAll: (sel: string) => {
      const m = sel.match(/^input\[name="(agent|editAgent)CodexSandbox"\]$/)
      if (!m) throw new Error(`unexpected selector ${sel}`)
      return radios[m[1]]
    },
  }
  const calls = { confirms: [] as Array<Record<string, unknown>>, fetches: [] as Array<{ url: string, init: any }>, toasts: [] as unknown[][], loads: 0 }
  const t = (k: string, v?: Record<string, string>) => `T(${k}${v ? ' ' + JSON.stringify(v) : ''})`
  const confirmDialog = async (o: Record<string, unknown>) => { calls.confirms.push(o); return opts.confirm ?? true }
  const fetch = async (url: string, init: any) => {
    calls.fetches.push({ url, init })
    const status = opts.status ?? 200
    return { ok: status < 400, status, json: async () => (status < 400 ? { ok: true } : opts.body ?? { error: 'Stop the agent first' }) }
  }
  const showToast = (...a: unknown[]) => { calls.toasts.push(a) }
  const loadAgents = () => { calls.loads++ }
  const api = new Function('document', 't', 'fetch', 'confirmDialog', 'showToast', 'loadAgents', 'currentAgent',
    `${block}\nreturn { codexSandboxPicked, setCodexSandboxPicked, renderCodexSandboxInfo, renderEditCodexSandbox, saveCodexSandbox }`,
  )(document, t, fetch, confirmDialog, showToast, loadAgents, agent)
  const pick = (prefix: 'agent' | 'editAgent', value: string) => {
    for (const r of radios[prefix]) r.checked = r.value === value
    return Promise.all(radios[prefix].map((r) => r.fire('change')))
  }
  return { api, els, radios, calls, pick }
}

describe('the new agent form: Open by default, no confirmation', () => {
  it('Open shows the full-access text under the choice, Closed the sandboxed text', async () => {
    const { api, els, pick } = load(null)
    api.setCodexSandboxPicked('agent', 'full-access')
    api.renderCodexSandboxInfo('agent')
    expect(api.codexSandboxPicked('agent')).toBe('full-access')
    expect(els.agentCodexLimits.textContent).toBe('T(agents.engineBoundary.dialog_full_access)')
    expect(els.agentCodexLimits.hidden).toBe(false)
    await pick('agent', 'relay')
    expect(els.agentCodexLimits.textContent).toBe('T(agents.engine.codex_limits_relay)')
  })

  it('the wizard opens on Open, and the create POST carries the picked access with no confirmation on the way', () => {
    const reset = APP.match(/function resetWizard\(\) \{[\s\S]*?\n\}/)![0]
    expect(reset).toContain("setCodexSandboxPicked('agent', 'full-access')")
    expect(reset).toContain("renderCodexSandboxInfo('agent')")
    const next = APP.slice(APP.indexOf("document.getElementById('wizardNextBtn').addEventListener('click'"))
    const handler = next.slice(0, next.indexOf('\n})\n'))
    expect(handler).toContain("codexSandbox: codexSandboxPicked('agent') || 'full-access'")
    expect(handler).not.toMatch(/confirmDialog|confirmEngineBoundary/)
    expect(HTML).toMatch(/name="agentCodexSandbox" value="full-access" checked>/)
    expect(HTML).toMatch(/name="agentCodexSandbox" value="relay">/)
  })
})

describe('the editor', () => {
  it('a running agent: the choice and Save are locked and the stop line shows', () => {
    const { api, els, radios } = load({ name: 'kodi', engine: 'codex', codexSandbox: 'relay', running: true })
    api.setCodexSandboxPicked('editAgent', 'relay')
    api.renderEditCodexSandbox()
    expect(radios.editAgent.every((r) => r.disabled)).toBe(true)
    expect(els.editAgentCodexSandboxRunning.hidden).toBe(false)
    expect(els.saveCodexSandboxBtn.disabled).toBe(true)
  })

  it('a stopped agent: Save is enabled only when the choice differs from the stored access', async () => {
    const { api, els, radios, pick } = load({ name: 'kodi', engine: 'codex', codexSandbox: 'relay', running: false })
    api.setCodexSandboxPicked('editAgent', 'relay')
    api.renderEditCodexSandbox()
    expect(radios.editAgent.some((r) => r.disabled)).toBe(false)
    expect(els.editAgentCodexSandboxRunning.hidden).toBe(true)
    expect(els.saveCodexSandboxBtn.disabled).toBe(true)
    await pick('editAgent', 'full-access')
    expect(els.saveCodexSandboxBtn.disabled).toBe(false)
    expect(els.editAgentCodexLimits.textContent).toBe('T(agents.engineBoundary.dialog_full_access)')
  })

  it('Closed to Open asks first, with the full-access text; Cancel sends nothing', async () => {
    const agent = { name: 'kodi', engine: 'codex', codexSandbox: 'relay', running: false }
    const { api, calls, pick } = load(agent, { confirm: false })
    await pick('editAgent', 'full-access')
    await api.saveCodexSandbox()
    expect(calls.confirms).toHaveLength(1)
    expect(calls.confirms[0]).toMatchObject({ message: 'T(agents.engineBoundary.dialog_full_access)', danger: true })
    expect(calls.fetches).toHaveLength(0)
    expect(agent.codexSandbox).toBe('relay')
  })

  it('Closed to Open, confirmed: one PUT of codexSandbox, the editor shows the new access', async () => {
    const agent: Agent = { name: 'kodi', engine: 'codex', codexSandbox: 'relay', running: false }
    const { api, calls, els, pick } = load(agent)
    await pick('editAgent', 'full-access')
    await api.saveCodexSandbox()
    expect(calls.fetches).toEqual([{ url: '/api/agents/kodi', init: { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"codexSandbox":"full-access"}' } }])
    expect(agent.codexSandbox).toBe('full-access')
    expect(els.saveCodexSandboxBtn.disabled).toBe(true)
    expect(calls.loads).toBe(1)
  })

  it('Open to Closed: no confirmation, one PUT', async () => {
    const agent: Agent = { name: 'kodi', engine: 'codex', codexSandbox: 'full-access', running: false }
    const { api, calls, pick } = load(agent)
    await pick('editAgent', 'relay')
    await api.saveCodexSandbox()
    expect(calls.confirms).toHaveLength(0)
    expect(JSON.parse(calls.fetches[0].init.body)).toEqual({ codexSandbox: 'relay' })
    expect(agent.codexSandbox).toBe('relay')
  })

  it('the note about Open mode shows only while a stored Open is being changed to Closed', async () => {
    const shown = async (stored: string | undefined, picked: string) => {
      const { els, pick } = load({ name: 'kodi', engine: 'codex', codexSandbox: stored, running: false })
      await pick('editAgent', picked)
      return !els.editAgentCodexClosedNote.hidden
    }
    expect(await shown('full-access', 'relay')).toBe(true)
    expect(await shown('full-access', 'full-access')).toBe(false)
    expect(await shown('relay', 'relay')).toBe(false)
    expect(await shown('relay', 'full-access')).toBe(false)
    expect(await shown(undefined, 'relay')).toBe(false)

    const { api, els, pick } = load({ name: 'kodi', engine: 'codex', codexSandbox: 'full-access', running: false })
    await pick('editAgent', 'relay')
    await api.saveCodexSandbox()
    expect(els.editAgentCodexClosedNote.hidden).toBe(true)
    expect(HTML).toMatch(/<div class="info-box" id="editAgentCodexClosedNote" role="note" hidden data-i18n="agents\.engine\.sandbox_closed_note">/)
  })

  it('a stored full access that still waits for approval can be confirmed from here, and the wait mark goes', async () => {
    const agent: Agent = { name: 'kodi', engine: 'codex', codexSandbox: 'full-access', running: false, pending: ['codexSandbox'] }
    const { api, calls, els } = load(agent)
    api.setCodexSandboxPicked('editAgent', 'full-access')
    api.renderEditCodexSandbox()
    expect(els.saveCodexSandboxBtn.disabled).toBe(false)
    await api.saveCodexSandbox()
    expect(calls.confirms).toHaveLength(1)
    expect(agent.pending).toEqual([])
  })

  it('a refused save keeps the stored access and says why', async () => {
    const agent: Agent = { name: 'kodi', engine: 'codex', codexSandbox: 'full-access', running: false }
    const { api, calls, pick } = load(agent, { status: 409 })
    await pick('editAgent', 'relay')
    await api.saveCodexSandbox()
    expect(agent.codexSandbox).toBe('full-access')
    expect(calls.toasts[0][0]).toBe('Stop the agent first')
  })

  it('a running agent never saves, even if Save were clicked', async () => {
    const agent: Agent = { name: 'kodi', engine: 'codex', codexSandbox: 'relay', running: true }
    const { api, calls, pick } = load(agent)
    await pick('editAgent', 'full-access')
    await api.saveCodexSandbox()
    expect(calls.confirms).toHaveLength(0)
    expect(calls.fetches).toHaveLength(0)
  })

  it('the editor opens on the stored access (Closed when none is stored) and follows the run state', () => {
    const open = APP.match(/async function openAgentDetail\(agentName\) \{[\s\S]*?\n\}/)![0]
    expect(open).toContain("setCodexSandboxPicked('editAgent', currentAgent.codexSandbox === 'full-access' ? 'full-access' : 'relay')")
    expect(open).toContain('renderEditCodexSandbox()')
    expect(APP.split("if (currentAgent.engine === 'codex') renderEditCodexSandbox()").length - 1).toBe(2)
    expect(HTML).not.toMatch(/name="editAgentCodexSandbox" value="[a-z-]+" checked/)
  })
})

// CODEXWEBSEARCH1224: the web search switch, in the editor of a Closed agent only.
describe('the web search switch', () => {
  const closed = (extra: Partial<Agent> = {}): Agent => ({ name: 'kodi', engine: 'codex', codexSandbox: 'relay', codexWebSearchAvailable: true, running: false, ...extra })
  const open = (agent: Agent, opts?: { confirm?: boolean, status?: number, body?: Record<string, unknown> }) => {
    const ui = load(agent, opts)
    ui.api.setCodexSandboxPicked('editAgent', agent.codexSandbox)
    ui.els.editAgentCodexWebSearch.checked = agent.codexWebSearch === true
    ui.api.renderEditCodexSandbox()
    const tick = async (on: boolean) => { ui.els.editAgentCodexWebSearch.checked = on; await ui.els.editAgentCodexWebSearch.fire('change') }
    return { ...ui, tick }
  }

  it('shows under Closed only, locked while the agent runs', async () => {
    const { els, pick } = open(closed())
    expect(els.editAgentCodexWebSearchRow.hidden).toBe(false)
    expect(els.editAgentCodexWebSearch.disabled).toBe(false)
    await pick('editAgent', 'full-access')
    expect(els.editAgentCodexWebSearchRow.hidden).toBe(true)
    expect(open(closed({ running: true })).els.editAgentCodexWebSearch.disabled).toBe(true)
  })

  it('where the server does not take it, it is locked with the reason under it; one stored on can be turned off', async () => {
    expect(open(closed()).els.editAgentCodexWebSearchMacOnly.hidden).toBe(true)
    const { els } = open(closed({ codexWebSearchAvailable: false }))
    expect(els.editAgentCodexWebSearchRow.hidden).toBe(false)
    expect(els.editAgentCodexWebSearch.disabled).toBe(true)
    expect(els.editAgentCodexWebSearchMacOnly.hidden).toBe(false)

    const agent = closed({ codexWebSearch: true, codexWebSearchAvailable: false })
    const on = open(agent)
    expect(on.els.editAgentCodexWebSearch.disabled).toBe(false)
    expect(on.els.editAgentCodexWebSearchMacOnly.hidden).toBe(false)
    await on.tick(false)
    await on.api.saveCodexSandbox()
    expect(JSON.parse(on.calls.fetches[0].init.body)).toEqual({ codexSandbox: 'relay', codexWebSearch: false })
    expect(agent.codexWebSearch).toBeUndefined()
    expect(on.els.editAgentCodexWebSearch.disabled).toBe(true)
  })

  it('turning it on asks first; Cancel sends nothing, OK sends one PUT, and the box text follows', async () => {
    const no = open(closed(), { confirm: false })
    await no.tick(true)
    await no.api.saveCodexSandbox()
    expect(no.calls.confirms).toHaveLength(1)
    expect(no.calls.fetches).toHaveLength(0)

    const agent = closed()
    const { api, els, calls, tick } = open(agent)
    expect(els.saveCodexSandboxBtn.disabled).toBe(true)
    await tick(true)
    expect(els.saveCodexSandboxBtn.disabled).toBe(false)
    expect(els.editAgentCodexLimits.textContent).toBe('T(agents.engine.codex_limits_relay_search)')
    await api.saveCodexSandbox()
    expect(calls.confirms).toEqual([expect.objectContaining({ message: 'T(agents.engine.web_search_confirm)', danger: true })])
    expect(calls.fetches.map((f) => JSON.parse(f.init.body))).toEqual([{ codexSandbox: 'relay', codexWebSearch: true }])
    expect(agent.codexWebSearch).toBe(true)
    expect(els.saveCodexSandboxBtn.disabled).toBe(true)
  })

  it('turning it off does not ask', async () => {
    const agent = closed({ codexWebSearch: true })
    const { api, calls, tick } = open(agent)
    await tick(false)
    await api.saveCodexSandbox()
    expect(calls.confirms).toHaveLength(0)
    expect(JSON.parse(calls.fetches[0].init.body)).toEqual({ codexSandbox: 'relay', codexWebSearch: false })
    expect(agent.codexWebSearch).toBeUndefined()
  })

  it.each([
    ['no login', 403, { code: 'owner_session_required', fields: ['codexWebSearch'], error: 'x' }, 'T(agents.engine.web_search_needs_login)'],
    ['an older Codex', 409, { code: 'codex_too_old', needed: '0.177.4', version: '0.170.0', error: 'x' }, 'T(agents.engine.web_search_codex_old {"needed":"0.177.4","version":"0.170.0"})'],
    ['an unreadable Codex', 409, { code: 'codex_too_old', needed: '0.177.4', version: null, error: 'x' }, 'T(agents.engine.web_search_codex_unknown {"needed":"0.177.4"})'],
    ['not macOS', 409, { code: 'web_search_macos_only', error: 'x' }, 'T(agents.engine.web_search_macos_only)'],
    ['any other refusal', 409, { error: 'Stop the agent first' }, 'Stop the agent first'],
  ])('a refusal is said in the page language and stores nothing: %s', async (_label, status, body, text) => {
    const agent = closed()
    const { api, calls, tick } = open(agent, { status, body })
    await tick(true)
    await api.saveCodexSandbox()
    expect(calls.toasts.map((a) => a[0])).toEqual([text])
    expect(agent.codexWebSearch).toBeUndefined()
  })

  it('Closed with search to Open sends the access alone, and the switch is off afterwards', async () => {
    const agent = closed({ codexWebSearch: true })
    const { api, calls, els, pick } = open(agent)
    await pick('editAgent', 'full-access')
    await api.saveCodexSandbox()
    expect(JSON.parse(calls.fetches[0].init.body)).toEqual({ codexSandbox: 'full-access' })
    expect(agent.codexWebSearch).toBeUndefined()
    expect(els.editAgentCodexWebSearch.checked).toBe(false)
  })

  it('the markup starts hidden and unticked, and the new agent form has no switch', () => {
    expect(HTML).toMatch(/id="editAgentCodexWebSearchRow"[^>]* hidden>/)
    expect(HTML).toMatch(/<input type="checkbox" id="editAgentCodexWebSearch">/)
    expect(HTML).toMatch(/<small id="editAgentCodexWebSearchMacOnly" class="codex-pick-note" role="note" hidden [^>]*data-i18n="agents\.engine\.web_search_macos_only">/)
    expect(HTML).not.toContain('id="agentCodexWebSearch"')
  })
})

describe('the texts', () => {
  const KEYS = ['sandbox_label', 'sandbox_open', 'sandbox_closed', 'sandbox_closed_note', 'sandbox_running', 'sandbox_open_confirm_title', 'sandbox_open_confirm_ok',
    'web_search_label', 'web_search_confirm_title', 'web_search_confirm', 'codex_limits_relay_search',
    'web_search_needs_login', 'web_search_macos_only', 'web_search_codex_old', 'web_search_codex_unknown']
  it('every new text is in Hungarian and English', () => {
    for (const k of KEYS) {
      expect(HU, k).toContain(`'agents.engine.${k}':`)
      expect(EN, k).toContain(`'agents.engine.${k}':`)
    }
  })

  it('the full-access text says what an open agent can read (Dani\'s measurement, Samu 98393), in Marveen\'s copy (98584)', () => {
    expect(HU).toMatch(/'agents\.engineBoundary\.dialog_full_access': 'Nyitott mód: [^\n]* Élőben is kereshet a weben, és ezt ebben a módban innen nem tudod kikapcsolni\. El tudja olvasni a Marveen saját kulcsát és a beállításfájlt is, a benne lévő API-kulcsokkal együtt\. Ha egy ügynöknek erre nincs szüksége, állítsd Zártra\.',/)
    expect(EN).toMatch(/'agents\.engineBoundary\.dialog_full_access': 'Open mode: [^\n]* It can also search the web live, and in this mode you cannot turn that off from here\. It can also read Marveen\\'s own key and the settings file, with the API keys in it\. If an agent does not need this, set it to Closed\.',/)
  })
})
