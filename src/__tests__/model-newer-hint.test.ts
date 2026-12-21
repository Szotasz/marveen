import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// MODELUPGRADEHINT1216: a sub-agent pinned to an older Claude model is told which newer model of the
// same family the dashboard offers: a "↑ <model>" badge on its card, and a row under the model picker
// whose button only SELECTS the newer model (the existing Save button saves). Nothing switches by itself.
// The API part runs the real summary builder on sandboxed agent configs; the UI part runs the shipped
// app.js functions against small fakes.

let SANDBOX = ''
const LAGGING_DEFAULT = 'claude-opus-4-8[1m]'
const NAMES = ['pinned', 'inherits', 'newest', 'provider', 'noconfig', 'codex']

vi.mock('../web/agent-config.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-config.js')>()
  const { resolveAgentModelFromConfig } = await import('../model-profiles.js')
  const dirOf = (name: string) => join(SANDBOX, 'agents', name)
  const configOf = (name: string) => JSON.parse(actual.readFileOr(join(dirOf(name), 'agent-config.json'), '{}'))
  return {
    ...actual,
    agentDir: dirOf,
    listAgentNames: () => NAMES,
    isKnownAgent: (name: string) => NAMES.includes(name),
    // The real resolver on the sandboxed file (agent-config.ts reads its own, unmocked agentDir), on an
    // install whose default lags behind the picker: `inherit` and "no model" then resolve to an OLDER model
    // and must still get no hint, because they follow the install default rather than pin a model.
    resolveAgentModelDetailed: (name: string) => resolveAgentModelFromConfig(
      configOf(name), null, LAGGING_DEFAULT, (raw: string) => (raw === 'inherit' ? LAGGING_DEFAULT : actual.resolveModelId(raw)),
    ),
    readAgentEngineConfigSafe: (name: string) => ({ ...actual.readAgentEngineConfigSafe(name), engine: configOf(name).engine === 'codex' ? 'codex' : 'claude' }),
    readAgentCustomProvider: (name: string) => {
      const id = configOf(name).customProvider
      return typeof id === 'string' && id ? id : null
    },
  }
})
// Counts the synchronous `claude --version` probe: it blocks the event loop for up to its timeout, so the agent
// list (GET /api/agents, every refresh) must never run it.
const probe = vi.hoisted(() => ({ syncCalls: 0 }))
vi.mock('../web/claude-cli-version.js', async (orig) => {
  const actual = await orig<typeof import('../web/claude-cli-version.js')>()
  return { ...actual, measureClaudeCliVersionSync: () => { probe.syncCalls++; return actual.measureClaudeCliVersionSync() } }
})
vi.mock('../web/agent-process.js', async (orig) => {
  const actual = await orig<typeof import('../web/agent-process.js')>()
  return { ...actual, capturePane: () => null, sharedEnvAuthKeysCopiedTo: () => [] }
})
vi.mock('../web/vault.js', async (orig) => {
  const actual = await orig<typeof import('../web/vault.js')>()
  return { ...actual, getSecret: () => null }
})

const { tryHandleAgents } = await import('../web/routes/agents.js')
const { PROJECT_ROOT } = await import('../config.js')
const { resetClaudeCliVersionCache, CLI_VERSION_OVERRIDE_ENV, cachedClaudeCliVersion, measureClaudeCliVersion } = await import('../web/claude-cli-version.js')
const { agentNewerModel } = await import('../web/agent-newer-model.js')
type RouteContext = import('../web/routes/types.js').RouteContext

function writeConfig(name: string, config: Record<string, unknown>) {
  mkdirSync(join(SANDBOX, 'agents', name), { recursive: true })
  writeFileSync(join(SANDBOX, 'agents', name, 'agent-config.json'), JSON.stringify(config))
}

async function get(path: string): Promise<any> {
  let status = 0
  let body = ''
  const res = {
    writeHead(s: number) { status = s; return res },
    setHeader() { return res },
    end(chunk?: string | Buffer) { if (chunk) body = chunk.toString() },
  }
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req: { headers: {} }, res, path: url.pathname, method: 'GET', url } as unknown as RouteContext
  expect(await tryHandleAgents(ctx, join(PROJECT_ROOT, 'web'))).toBe(true)
  expect(status).toBe(200)
  return JSON.parse(body)
}

let cliBefore: string | undefined
beforeEach(() => {
  SANDBOX = mkdtempSync(join(tmpdir(), 'newer-model-'))
  cliBefore = process.env[CLI_VERSION_OVERRIDE_ENV]
  process.env[CLI_VERSION_OVERRIDE_ENV] = '9.9.9'
  resetClaudeCliVersionCache()
  probe.syncCalls = 0
  writeConfig('pinned', { model: 'claude-sonnet-4-6' })
  writeConfig('inherits', { model: 'inherit' })
  writeConfig('newest', { model: 'claude-sonnet-5-6' })
  // A custom provider (e.g. an AI router) may serve a Claude-looking id; its list is not ours.
  writeConfig('provider', { model: 'claude-sonnet-4-6', customProvider: 'router' })
  writeConfig('noconfig', {})
  // A Codex agent keeps a Claude `model` in its config, but has no Claude model picker and never runs it.
  writeConfig('codex', { model: 'claude-sonnet-4-6', engine: 'codex' })
})
afterEach(() => {
  rmSync(SANDBOX, { recursive: true, force: true })
  if (cliBefore === undefined) delete process.env[CLI_VERSION_OVERRIDE_ENV]
  else process.env[CLI_VERSION_OVERRIDE_ENV] = cliBefore
  resetClaudeCliVersionCache()
})

describe('newerModel in the agent API', () => {
  it('a sub-agent pinned to an older Claude model gets the newer one', async () => {
    const rows = await get('/api/agents') as Array<Record<string, any>>
    const byName = Object.fromEntries(rows.map(r => [r.name, r.newerModel]))
    expect(byName.pinned).toEqual({ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', cliTooOld: false })
  })

  it('no hint for an inherited model, the newest model, a custom provider, a Codex agent, or no model at all', async () => {
    const rows = await get('/api/agents') as Array<Record<string, any>>
    const byName = Object.fromEntries(rows.map(r => [r.name, r.newerModel]))
    expect(byName.inherits).toBeNull()
    expect(byName.newest).toBeNull()
    expect(byName.provider).toBeNull()
    expect(byName.noconfig).toBeNull()
    expect(byName.codex).toBeNull()
    // null, not a missing key: a client can tell "nothing newer" from an old server.
    for (const r of rows) expect(Object.prototype.hasOwnProperty.call(r, 'newerModel')).toBe(true)
  })

  it('never for the main agent, even pinned to an older model (its model follows the install)', async () => {
    const { agentNewerModel } = await import('../web/agent-newer-model.js')
    const { MAIN_AGENT_ID } = await import('../config.js')
    writeConfig(MAIN_AGENT_ID, { model: 'claude-sonnet-4-6' })
    expect(agentNewerModel(MAIN_AGENT_ID)).toBeNull()
    expect(agentNewerModel('pinned')?.id).toBe('claude-sonnet-5-6')
  })

  it('the detail carries it too', async () => {
    const detail = await get('/api/agents/pinned')
    expect(detail.newerModel?.id).toBe('claude-sonnet-5-6')
  })

  it('says when the installed CLI is too old for the newer model', async () => {
    process.env[CLI_VERSION_OVERRIDE_ENV] = '2.1.110'
    resetClaudeCliVersionCache()
    const detail = await get('/api/agents/pinned')
    expect(detail.newerModel).toEqual({ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', cliTooOld: true })
  })
})

describe('the CLI version on the agent list', () => {
  let pathBefore: string | undefined
  let BIN = ''
  beforeEach(() => {
    pathBefore = process.env.PATH
    BIN = mkdtempSync(join(tmpdir(), 'fake-claude-'))
  })
  afterEach(() => {
    process.env.PATH = pathBefore
    rmSync(BIN, { recursive: true, force: true })
  })
  // A `claude` on PATH that prints the given version: what the real probes run.
  function fakeClaude(version: string) {
    writeFileSync(join(BIN, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 })
    process.env.PATH = `${BIN}:${pathBefore}`
  }

  it('the list and the detail never run the synchronous CLI probe', async () => {
    await get('/api/agents')
    await get('/api/agents/pinned')
    expect(probe.syncCalls).toBe(0)
  })

  it('not measured yet: the hint fails open (no "CLI too old"), without a probe', async () => {
    delete process.env[CLI_VERSION_OVERRIDE_ENV]
    fakeClaude('2.1.110')
    const detail = await get('/api/agents/pinned')
    expect(detail.newerModel).toEqual({ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', cliTooOld: false })
    expect(probe.syncCalls).toBe(0)
  })

  it('once measured (the picker measures the same cache), a too-old CLI is said on the list', async () => {
    delete process.env[CLI_VERSION_OVERRIDE_ENV]
    fakeClaude('2.1.110')
    await measureClaudeCliVersion()
    const detail = await get('/api/agents/pinned')
    expect(detail.newerModel).toEqual({ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', cliTooOld: true })
    expect(probe.syncCalls).toBe(0)
  })

  it('a read with no measurement starts one in the background, for the next read', async () => {
    delete process.env[CLI_VERSION_OVERRIDE_ENV]
    fakeClaude('2.1.110')
    expect(cachedClaudeCliVersion()).toBeNull()
    await vi.waitFor(() => expect(cachedClaudeCliVersion()).toBe('2.1.110'))
  })

  it('the start-up notice may still measure (once, off any request): it passes its own reader', () => {
    expect(agentNewerModel('pinned', () => '2.1.110')).toEqual({ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', cliTooOld: true })
    const notify = readFileSync(new URL('../web/model-upgrade-notify.ts', import.meta.url), 'utf-8')
    expect(notify).toMatch(/agentNewerModel\(name, \(\) => measureClaudeCliVersionSync\(\)\.version\)/)
  })
})

// ---- the dashboard side --------------------------------------------------------------------------

const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const HU_SRC = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
const EN_SRC = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')
const INDEX = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf-8')

function fn(name: string): string {
  const i = APP.indexOf(`\nfunction ${name}(`)
  if (i < 0) return ''
  return APP.slice(i + 1, APP.indexOf('\n}\n', i) + 2)
}
const UI_SRC = ['agentNewerModelBadge', 'renderNewerModelRow'].map(fn).join('\n')
const escapeHtml = (s: unknown) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const t = (k: string, p: Record<string, string> = {}) => `${k}|${Object.values(p).join('|')}`

type El = { tag: string; textContent: string; hidden: boolean; children: El[]; listeners: Record<string, Array<() => void>>; appendChild: (c: El) => El; addEventListener: (e: string, f: () => void) => void; type?: string; className?: string }
function el(tag: string): El {
  const e: El = {
    tag, textContent: '', hidden: false, children: [], listeners: {},
    appendChild(c) { e.children.push(c); return c },
    addEventListener(ev, f) { (e.listeners[ev] ||= []).push(f) },
  }
  return e
}

function ui() {
  const row = el('div')
  row.hidden = true
  const changes: string[] = []
  const select = { value: 'claude-sonnet-4-6', dispatchEvent: (ev: { type: string }) => { changes.push(ev.type); return true } }
  const toasts: unknown[][] = []
  const fetchCalls: unknown[] = []
  // textContent = '' clears children, as in the DOM
  Object.defineProperty(row, 'textContent', { get: () => '', set: () => { row.children.length = 0 } })
  const document = {
    getElementById: (id: string) => (id === 'editAgentNewerModel' ? row : id === 'editAgentModel' ? select : null),
    createElement: (tag: string) => el(tag),
  }
  class FakeEvent { type: string; constructor(type: string) { this.type = type } }
  const api = new Function('document', 'escapeHtml', 't', 'showToast', 'fetch', 'Event',
    `${UI_SRC}\nreturn { agentNewerModelBadge, renderNewerModelRow }`,
  )(document, escapeHtml, t, (...a: unknown[]) => { toasts.push(a) }, (...a: unknown[]) => { fetchCalls.push(a) }, FakeEvent) as {
    agentNewerModelBadge: (a: unknown) => string
    renderNewerModelRow: (a: unknown) => void
  }
  return { api, row, select, changes, toasts, fetchCalls }
}

const SONNET55 = { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', cliTooOld: false }

describe('the card badge', () => {
  it('the functions were found', () => {
    expect(UI_SRC).toContain('function agentNewerModelBadge(')
    expect(UI_SRC).toContain('function renderNewerModelRow(')
  })

  it('nothing when there is no newer model', () => {
    expect(ui().api.agentNewerModelBadge({ newerModel: null })).toBe('')
  })

  it('a newer badge with the label', () => {
    const html = ui().api.agentNewerModelBadge({ newerModel: SONNET55 })
    expect(html).toContain('class="agent-model-badge newer"')
    expect(html).toContain('agents.model.newer_badge|Sonnet 5.5')
    expect(html).toContain('title="agents.model.newer_title|Sonnet 5.5"')
  })

  it('says the CLI is too old in its tooltip', () => {
    const html = ui().api.agentNewerModelBadge({ newerModel: { ...SONNET55, cliTooOld: true } })
    expect(html).toContain('agents.model.newer_title_cli|Sonnet 5.5')
  })

  it('escapes the label', () => {
    const html = ui().api.agentNewerModelBadge({ newerModel: { ...SONNET55, label: '<b>' } })
    expect(html).toContain('&lt;b&gt;')
    expect(html).not.toContain('<b>')
  })

  it('the card renders it right after the model badge', () => {
    expect(APP).toMatch(/\$\{escapeHtml\(modelLabel\)\}<\/span>`\}\s*\$\{agentNewerModelBadge\(agent\)\}/)
  })
})

describe('the settings row', () => {
  it('hidden when there is no newer model', () => {
    const u = ui()
    u.row.hidden = false
    u.api.renderNewerModelRow({ model: 'claude-sonnet-5-5', newerModel: null })
    expect(u.row.hidden).toBe(true)
  })

  it('the button selects the newer model and asks for a Save, without saving anything', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6', newerModel: SONNET55 })
    expect(u.row.hidden).toBe(false)
    expect(u.row.children[0].textContent).toBe('agents.model.newer_row|Sonnet 5.5')
    const btn = u.row.children.find(c => c.tag === 'button')!
    expect(btn.textContent).toBe('agents.model.newer_switch|')
    btn.listeners.click.forEach(f => f())
    expect(u.select.value).toBe('claude-sonnet-5-5')
    expect(u.changes).toEqual(['change'])
    expect(u.toasts.length).toBe(1)
    expect(u.toasts[0][0]).toBe('agents.model.newer_switch_hint|')
    expect(u.fetchCalls).toEqual([])
  })

  it('says when the newer Opus is the 1M version and the current one is not', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-opus-5', newerModel: { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M)', cliTooOld: false } })
    expect(u.row.children[0].textContent).toBe('agents.model.newer_row_1m|Opus 5.5 (1M)')
    const v = ui()
    v.api.renderNewerModelRow({ model: 'claude-opus-4-8[1m]', newerModel: { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M)', cliTooOld: false } })
    expect(v.row.children[0].textContent).toBe('agents.model.newer_row|Opus 5.5 (1M)')
  })

  it('warns when the newer model drops the 1M context the current one has', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6[1m]', newerModel: SONNET55 })
    expect(u.row.children[0].textContent).toBe('agents.model.newer_row_no1m|Sonnet 5.5')
  })

  it('with a too old CLI it says so, and offers no button', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6', newerModel: { ...SONNET55, cliTooOld: true } })
    expect(u.row.hidden).toBe(false)
    expect(u.row.children[0].textContent).toBe('agents.model.newer_title_cli|Sonnet 5.5')
    expect(u.row.children.some(c => c.tag === 'button')).toBe(false)
  })

  it('a second render does not stack a second button', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6', newerModel: SONNET55 })
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6', newerModel: SONNET55 })
    expect(u.row.children.filter(c => c.tag === 'button').length).toBe(1)
  })

  it('the settings fill renders it, and the row sits under the model picker', () => {
    expect(APP).toContain('renderNewerModelRow(currentAgent)')
    expect(INDEX).toMatch(/<div id="editAgentNewerModel" class="model-newer-row" hidden><\/div>/)
    expect(INDEX.indexOf('id="editAgentNewerModel"')).toBeGreaterThan(INDEX.indexOf('id="editAgentModelGroup"'))
  })
})

describe('the row never shows another agent\'s hint', () => {
  // Both open paths draw the row synchronously, right after their applyMarveenReadonlyMode call (currentAgent is
  // set by then): the main agent never shows it, and a sub-agent never shows the previous agent's row while its
  // model lists are still loading.
  it('the main agent\'s settings clear the row, the sub-agent\'s draw their own at once', () => {
    expect(APP).toMatch(/\n  applyMarveenReadonlyMode\(true\)\n  renderNewerModelRow\(null\)\n/)
    expect(APP).toMatch(/\n  applyMarveenReadonlyMode\(false\)\n  renderNewerModelRow\(currentAgent\)\n/)
  })

  it('clearing hides a row a sub-agent left behind, button included', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6', newerModel: SONNET55 })
    expect(u.row.hidden).toBe(false)
    u.api.renderNewerModelRow(null)
    expect(u.row.hidden).toBe(true)
    expect(u.row.children).toHaveLength(0)
  })

  it('a sub-agent with nothing newer hides the previous agent\'s row', () => {
    const u = ui()
    u.api.renderNewerModelRow({ model: 'claude-sonnet-4-6', newerModel: SONNET55 })
    u.api.renderNewerModelRow({ model: 'claude-sonnet-5-5', newerModel: null })
    expect(u.row.hidden).toBe(true)
    expect(u.row.children).toHaveLength(0)
  })

  it('after saving the newer model the row goes away', () => {
    const start = APP.indexOf("document.getElementById('saveModelBtn').addEventListener('click'")
    const handler = APP.slice(start, APP.indexOf('\n})\n', start))
    expect(handler).toMatch(/currentAgent\.model = newModel[\s\S]*currentAgent\.newerModel = null[\s\S]*renderNewerModelRow\(currentAgent\)/)
  })
})

describe('the texts', () => {
  const KEYS = ['newer_badge', 'newer_title', 'newer_title_cli', 'newer_row', 'newer_row_1m', 'newer_row_no1m', 'newer_switch', 'newer_switch_hint']
  it.each(KEYS)('agents.model.%s is in both languages', (k) => {
    expect(HU_SRC).toContain(`'agents.model.${k}':`)
    expect(EN_SRC).toContain(`'agents.model.${k}':`)
  })
})
