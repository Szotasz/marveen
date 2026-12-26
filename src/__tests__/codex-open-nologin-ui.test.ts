// CODEXOPENNOLOGIN1214 (Marveen 98604, the follow-up of #3548): without the owner's session the server refuses an open
// Codex agent (403 owner_session_required naming codexSandbox), so the wizard presets Closed there and Open with the
// session, and the refusal is said in the page's language, in the wizard and in the editor. Owner decision B (98394)
// stays: a new open agent is created without a confirmation. The logic is evaluated OUT OF the shipped web/app.js
// against a small fake DOM; the wiring and the texts are pinned from the shipped files.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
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

type Agent = { name: string, engine: string, codexSandbox?: string, running?: boolean, pending?: string[] }

function load(agent: Agent | null, answer: { status: number, body: Record<string, unknown> } = { status: 200, body: { ok: true } }) {
  const radios: Record<string, FakeEl[]> = {
    agent: [new FakeEl('full-access'), new FakeEl('relay')],
    editAgent: [new FakeEl('full-access'), new FakeEl('relay')],
  }
  const els: Record<string, FakeEl> = {
    agentCodexLimits: new FakeEl(), editAgentCodexLimits: new FakeEl(),
    editAgentCodexSandboxRunning: new FakeEl(), saveCodexSandboxBtn: new FakeEl(),
    editAgentCodexWebSearch: new FakeEl(), editAgentCodexWebSearchRow: new FakeEl(),
  }
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    querySelectorAll: (sel: string) => {
      const m = sel.match(/^input\[name="(agent|editAgent)CodexSandbox"\]$/)
      if (!m) throw new Error(`unexpected selector ${sel}`)
      return radios[m[1]]
    },
  }
  const calls = { fetches: [] as Array<{ url: string, init: any }>, toasts: [] as unknown[][] }
  const t = (k: string) => `T(${k})`
  const fetch = async (url: string, init: any) => {
    calls.fetches.push({ url, init })
    return { ok: answer.status < 400, status: answer.status, json: async () => answer.body }
  }
  const api = new Function('document', 't', 'fetch', 'confirmDialog', 'showToast', 'loadAgents', 'currentAgent',
    `${block}\nreturn { codexSandboxPicked, setCodexSandboxPicked, codexOpenAllowed, presetWizardCodexSandbox, codexOpenRefusal, saveCodexSandbox }`,
  )(document, t, fetch, async () => true, (...a: unknown[]) => { calls.toasts.push(a) }, () => {}, agent)
  const pick = (prefix: 'agent' | 'editAgent', value: string) => { for (const r of radios[prefix]) r.checked = r.value === value }
  return { api, els, calls, pick }
}

const NEEDS_LOGIN = 'T(agents.engine.sandbox_open_needs_login)'
// The two refusal bodies the server sends (routes/agents.ts): the create's, and the editor PUT's through refuseOwner,
// which on an install with no login yet also carries setup_required and its own error text.
const createRefusal = { code: 'owner_session_required', fields: ['codexSandbox'], error: "codexSandbox 'full-access' needs the dashboard login (an owner session). ..." }
const putRefusal = { code: 'owner_session_required', fields: ['codexSandbox'], setup_required: true, error: 'This needs the dashboard login ...' }

describe('the session: Open only with the owner\'s session, as the server decides (mayActAsOwner)', () => {
  it('a browser login, or the owner\'s session cookie beside the token or a full key, allows Open; anything else does not', () => {
    const { api } = load(null)
    expect(api.codexOpenAllowed({ method: 'session', owner_session: true })).toBe(true)
    expect(api.codexOpenAllowed({ method: 'session' })).toBe(true)
    expect(api.codexOpenAllowed({ method: 'token', owner_session: true })).toBe(true)
    expect(api.codexOpenAllowed({ method: 'device', owner_session: true })).toBe(true)
    // the first-run token: no login exists yet, the token may create an agent but not an open one
    expect(api.codexOpenAllowed({ method: 'token', owner_session: false, setup_required: true })).toBe(false)
    expect(api.codexOpenAllowed({ method: 'token', owner_session: false })).toBe(false)
    // an operator key or an agent token gets no owner_session field at all
    expect(api.codexOpenAllowed({ method: 'device' })).toBe(false)
    expect(api.codexOpenAllowed(null)).toBe(false)
  })

  it('the wizard presets Open with the session and Closed without it, with the matching box', () => {
    const withSession = load(null)
    withSession.api.presetWizardCodexSandbox({ method: 'session' })
    expect(withSession.api.codexSandboxPicked('agent')).toBe('full-access')
    expect(withSession.els.agentCodexLimits.textContent).toBe('T(agents.engineBoundary.dialog_full_access)')
    const without = load(null)
    without.api.presetWizardCodexSandbox({ method: 'token', owner_session: false, setup_required: true })
    expect(without.api.codexSandboxPicked('agent')).toBe('relay')
    expect(without.els.agentCodexLimits.textContent).toBe('T(agents.engine.codex_limits_relay)')
    const unread = load(null)
    unread.api.presetWizardCodexSandbox(null)
    expect(unread.api.codexSandboxPicked('agent')).toBe('relay')
  })
})

describe('the refusal of Open, in the page\'s language', () => {
  it('the create\'s and the editor\'s 403 for Open give the sentence; anything else gives null', () => {
    const { api } = load(null)
    expect(api.codexOpenRefusal(403, createRefusal, 'full-access')).toBe(NEEDS_LOGIN)
    expect(api.codexOpenRefusal(403, putRefusal, 'full-access')).toBe(NEEDS_LOGIN)
    expect(api.codexOpenRefusal(403, { ...putRefusal, fields: ['codexSandbox', 'codexModel'] }, 'full-access')).toBe(NEEDS_LOGIN)
    // Closed refused for want of the owner (the editor PUT needs it for every field): not the Open sentence
    expect(api.codexOpenRefusal(403, putRefusal, 'relay')).toBeNull()
    expect(api.codexOpenRefusal(403, { ...createRefusal, fields: ['description'] }, 'full-access')).toBeNull()
    expect(api.codexOpenRefusal(403, { ...createRefusal, fields: undefined }, 'full-access')).toBeNull()
    expect(api.codexOpenRefusal(403, { ...createRefusal, code: 'forbidden' }, 'full-access')).toBeNull()
    expect(api.codexOpenRefusal(409, createRefusal, 'full-access')).toBeNull()
    expect(api.codexOpenRefusal(403, null, 'full-access')).toBeNull()
  })

  it('the editor: a refused Open save shows the sentence and keeps the stored access', async () => {
    const agent = { name: 'kodi', engine: 'codex', codexSandbox: 'relay', running: false }
    const { api, calls, pick } = load(agent, { status: 403, body: putRefusal })
    pick('editAgent', 'full-access')
    await api.saveCodexSandbox()
    expect(calls.fetches).toHaveLength(1)
    expect(calls.toasts).toEqual([[NEEDS_LOGIN, { kind: 'error', duration: 6000 }]])
    expect(agent.codexSandbox).toBe('relay')
  })

  it('the editor: a refused Closed save keeps the server\'s own text', async () => {
    const agent = { name: 'kodi', engine: 'codex', codexSandbox: 'full-access', running: false }
    const { api, calls, pick } = load(agent, { status: 403, body: putRefusal })
    pick('editAgent', 'relay')
    await api.saveCodexSandbox()
    expect(calls.toasts).toEqual([[putRefusal.error, { kind: 'error', duration: 6000 }]])
    expect(agent.codexSandbox).toBe('full-access')
  })

  it('the sentence is Marveen\'s, letter for letter, in Hungarian and English', () => {
    expect(HU).toContain("  'agents.engine.sandbox_open_needs_login': 'A Nyitott módhoz dashboard-belépés kell. Válaszd a Zártat, vagy előbb lépj be.',\n")
    expect(EN).toContain("  'agents.engine.sandbox_open_needs_login': 'Open mode needs a dashboard login. Choose Closed, or sign in first.',\n")
  })
})

describe('the wiring in web/app.js', () => {
  const between = (src: string, a: string, b: string) => {
    const i = src.indexOf(a)
    const j = src.indexOf(b, i + a.length)
    if (i < 0 || j < 0) throw new Error(`not found: ${a}`)
    return src.slice(i, j)
  }

  it('the owner check keeps the status it read, and the wizard opens with the preset from it, after the reset', () => {
    const check = between(APP, 'async function canActAsOwnerNow() {', '\n}\n')
    expect(check).toContain('wizardAuthStatus = null\n')
    expect(check).toContain('    wizardAuthStatus = s\n')
    const open = between(APP, 'addBtn.addEventListener(\'click\', async () => {', '\n})\n')
    const reset = open.indexOf('resetWizard()')
    const preset = open.indexOf('presetWizardCodexSandbox(wizardAuthStatus)')
    const modal = open.indexOf('openModal(agentWizardOverlay)')
    expect(reset).toBeGreaterThan(0)
    expect(preset).toBeGreaterThan(reset)
    expect(modal).toBeGreaterThan(preset)
  })

  it('the create: a refused Open gives the sentence as it is, and the wizard goes back to step 1 with its fields', () => {
    const next = between(APP, "document.getElementById('wizardNextBtn').addEventListener('click', async () => {", '\n})\n')
    expect(next).toContain('const openRefused = codex ? codexOpenRefusal(res.status, err, engineFields.codexSandbox) : null')
    expect(next).toContain('if (openRefused) throw Object.assign(new Error(openRefused), { plainToast: true })')
    const onError = next.slice(next.lastIndexOf('  } catch (err) {'))
    expect(onError).toContain("showToast(err.plainToast ? err.message : `${t('common.error')}: ${err.message}`, 'error')")
    expect(onError).toContain('wizardStep = 1')
    // the fields stay: nothing in the error path resets or closes the wizard
    expect(onError).not.toContain('resetWizard(')
    expect(onError).not.toContain('closeModal(')
  })

  it('owner decision B is unchanged: Open is the reset\'s default and the create asks no confirmation', () => {
    const reset = between(APP, 'function resetWizard() {', '\n}\n')
    expect(reset).toContain("setCodexSandboxPicked('agent', 'full-access') // CODEXOPEN1214: Open by default")
    const next = between(APP, "document.getElementById('wizardNextBtn').addEventListener('click', async () => {", '\n})\n')
    expect(next).not.toContain('confirmDialog(')
    expect(next).toContain("codexSandbox: codexSandboxPicked('agent') || 'full-access'")
  })
})
