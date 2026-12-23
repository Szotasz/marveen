// CODEXMODELPICK1214: the Codex model and effort drop-downs on the new agent form and the agent editor. The picker
// code is evaluated OUT OF the shipped web/app.js against a small fake DOM (the repo has no DOM library), so a copy in
// the test cannot keep passing after the shipped code changed. The markup, the wiring and the texts are pinned from
// the shipped files.
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
const HTML = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
const CSS = readFileSync(join(__dirname, '../../web/style.css'), 'utf-8')
const HU = readFileSync(join(__dirname, '../../web/lang/hu.js'), 'utf-8')
const EN = readFileSync(join(__dirname, '../../web/lang/en.js'), 'utf-8')

it('shows the engine-specific model and badge class on agent cards', () => {
  const start = APP.indexOf("const isCodex = agent.engine === 'codex'", APP.indexOf('function renderAgents('))
  const end = APP.indexOf('const chConnected', start)
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  const helper = (name: string) => { const i = APP.indexOf(`function ${name}(`); return APP.slice(i, APP.indexOf('\n}\n', i) + 3) }
  const helpers = helper('codexModelLabel') + helper('withLatestModelSuffix')
  const badge = new Function('agent', 't', helpers + APP.slice(start, end) + 'return [modelLabel, modelClass]')
  const codex = { engine: 'codex', model: 'opus' }
  expect(badge({ ...codex, codexModel: 'gpt-5' })).toEqual(['gpt-5', 'codex'])
  expect(badge(codex, String)).toEqual(['agents.model.codex_default', 'codex'])
  expect(badge({ model: 'opus' })).toEqual(['opus', 'opus'])
  expect(badge({ model: 'inherit' })).toEqual(['inherit', ''])
  for (const lang of [HU, EN]) expect(lang).toContain("'agents.model.codex_default':")
  // the detail view overrides the Claude label the same way
  expect(APP).toContain("if (currentAgent.engine === 'codex') document.getElementById('agentDetailModel').textContent = codexModelLabel(currentAgent)")
})

const PREFIXES = ['agent', 'editAgent'] as const
type Prefix = typeof PREFIXES[number]
const SUFFIXES = ['CodexModel', 'CodexEffort', 'CodexModelPick', 'CodexEffortPick', 'CodexModelLabel', 'CodexEffortLabel', 'CodexValueHint', 'CodexPickSource', 'CodexPickManual']

class FakeEl {
  id: string
  hidden = false
  value = ''
  textContent = ''
  htmlFor = ''
  children: FakeEl[] = []
  attrs: Record<string, string> = {}
  listeners: Record<string, Array<() => void>> = {}
  focused = false
  constructor(id = '') { this.id = id }
  replaceChildren(...c: FakeEl[]) { this.children = c }
  append(...c: FakeEl[]) { this.children.push(...c) }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  addEventListener(type: string, fn: () => void) { (this.listeners[type] ??= []).push(fn) }
  focus() { this.focused = true }
  fire(type: string) { for (const fn of this.listeners[type] ?? []) fn() }
  get options() { return this.children.map((o) => ({ value: o.value, label: o.textContent })) }
}

const START = '// CODEXMODELPICK1214: the Codex model and effort as drop-downs'
const block = (() => {
  const i = APP.indexOf(START)
  const end = APP.indexOf('\n}\n', APP.indexOf('for (const prefix of [\'agent\', \'editAgent\'])', i))
  if (i < 0 || end < 0) throw new Error('the CODEXMODELPICK1214 block is not in web/app.js')
  return APP.slice(i, end + 3)
})()

const TEXTS: Record<string, string> = {
  'agents.engine.codex_default_ph': 'DEFAULT',
  'agents.engine.codex_default_named': 'DEFAULT ({value})',
  'agents.engine.codex_not_listed': '{value} (NOT LISTED)',
  'agents.engine.codex_pick_source_agent': 'FROM AGENT',
  'agents.engine.codex_pick_source_install': 'FROM INSTALL',
  'agents.engine.codex_type_instead': 'TYPE',
  'agents.engine.codex_pick_from_list': 'LIST',
}

function load(responses: Record<string, unknown>, currentAgent: { name: string } | null = null) {
  const els: Record<string, FakeEl> = {}
  for (const p of PREFIXES) for (const s of SUFFIXES) els[p + s] = new FakeEl(p + s)
  const document = {
    getElementById: (id: string) => els[id] ?? null,
    createElement: () => new FakeEl(),
  }
  const t = (k: string, params: Record<string, string> = {}) => (TEXTS[k] ?? k).replace(/\{(\w+)\}/g, (_, x) => params[x])
  const fetched: string[] = []
  const fetch = async (url: string) => {
    fetched.push(url)
    const body = responses[url]
    return { ok: body !== undefined, json: async () => body }
  }
  const api = new Function('document', 't', 'fetch', 'currentAgent',
    `${block}\nreturn { codexModelLists, codexPickManual, renderCodexPicker, loadCodexModels, codexEffortsFor }`,
  )(document, t, fetch, currentAgent)
  return { els, api, fetched }
}

const LIST = {
  source: 'install', fetchedAt: null,
  models: [
    { slug: 'gpt-a', name: 'GPT A', defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] },
    { slug: 'gpt-b', name: 'gpt-b', defaultEffort: null, efforts: ['minimal', 'low'] },
  ],
}

describe('the picker logic (shipped web/app.js)', () => {
  it.each(PREFIXES)('%s: a list shows the drop-downs, hides the text fields and says where the list comes from', async (p: Prefix) => {
    const { els, api, fetched } = load({ '/api/codex/models': LIST, '/api/codex/models?agent=kodi': { ...LIST, source: 'agent' } }, { name: 'kodi' })
    await api.loadCodexModels(p, p === 'editAgent' ? 'kodi' : undefined)
    expect(fetched).toEqual([p === 'editAgent' ? '/api/codex/models?agent=kodi' : '/api/codex/models'])
    for (const s of ['CodexModel', 'CodexEffort', 'CodexValueHint']) expect(els[p + s].hidden, s).toBe(true)
    for (const s of ['CodexModelPick', 'CodexEffortPick', 'CodexPickSource', 'CodexPickManual']) expect(els[p + s].hidden, s).toBe(false)
    expect(els[p + 'CodexModelLabel'].htmlFor).toBe(p + 'CodexModelPick')
    expect(els[p + 'CodexEffortLabel'].htmlFor).toBe(p + 'CodexEffortPick')
    expect(els[p + 'CodexPickSource'].textContent).toBe(p === 'editAgent' ? 'FROM AGENT' : 'FROM INSTALL')
    expect(els[p + 'CodexModelPick'].options).toEqual([
      { value: '', label: 'DEFAULT' }, { value: 'gpt-a', label: 'GPT A (gpt-a)' }, { value: 'gpt-b', label: 'gpt-b' },
    ])
  })

  it('the effort list follows the model, with the model\'s default named', async () => {
    const { els, api } = load({ '/api/codex/models': LIST })
    els.agentCodexModel.value = 'gpt-a'
    await api.loadCodexModels('agent')
    expect(els.agentCodexModelPick.value).toBe('gpt-a')
    expect(els.agentCodexEffortPick.options).toEqual([
      { value: '', label: 'DEFAULT (medium)' }, { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' }, { value: 'high', label: 'high' },
    ])
    els.agentCodexModelPick.value = 'gpt-b'
    els.agentCodexModelPick.fire('change')
    expect(els.agentCodexModel.value).toBe('gpt-b')
    expect(els.agentCodexEffortPick.options.map((o) => o.value)).toEqual(['', 'minimal', 'low'])
  })

  it('Codex\'s default model offers every effort the list names', async () => {
    const { els, api } = load({ '/api/codex/models': LIST })
    await api.loadCodexModels('agent')
    expect(els.agentCodexEffortPick.options.map((o) => o.value)).toEqual(['', 'low', 'medium', 'high', 'minimal'])
  })

  it('a model change keeps an effort the new model offers and drops one it does not', async () => {
    const { els, api } = load({ '/api/codex/models': LIST })
    els.agentCodexModel.value = 'gpt-a'
    els.agentCodexEffort.value = 'low'
    await api.loadCodexModels('agent')
    els.agentCodexModelPick.value = 'gpt-b'
    els.agentCodexModelPick.fire('change')
    expect(els.agentCodexEffort.value).toBe('low')
    els.agentCodexEffortPick.value = 'minimal'
    els.agentCodexEffortPick.fire('change')
    expect(els.agentCodexEffort.value).toBe('minimal')
    els.agentCodexModelPick.value = 'gpt-a'
    els.agentCodexModelPick.fire('change')
    expect(els.agentCodexEffort.value).toBe('')
    expect(els.agentCodexEffortPick.value).toBe('')
  })

  it('a saved value the list does not name stays, selected and marked (the gazda\'s gpt-6.3-astra case)', async () => {
    const { els, api } = load({ '/api/codex/models?agent=kodi': { ...LIST, source: 'agent' } }, { name: 'kodi' })
    els.editAgentCodexModel.value = 'gpt-6.3-astra'
    els.editAgentCodexEffort.value = 'ultra'
    await api.loadCodexModels('editAgent', 'kodi')
    expect(els.editAgentCodexModelPick.value).toBe('gpt-6.3-astra')
    expect(els.editAgentCodexModelPick.options.at(-1)).toEqual({ value: 'gpt-6.3-astra', label: 'gpt-6.3-astra (NOT LISTED)' })
    expect(els.editAgentCodexEffortPick.value).toBe('ultra')
    expect(els.editAgentCodexEffortPick.options.at(-1)).toEqual({ value: 'ultra', label: 'ultra (NOT LISTED)' })
    expect(els.editAgentCodexModel.value).toBe('gpt-6.3-astra')
  })

  it.each([
    ['an empty list', { models: [], source: 'none', fetchedAt: null }],
    ['a refused call', undefined],
  ])('%s keeps the text fields, as before', async (_label, body) => {
    const { els, api } = load(body === undefined ? {} : { '/api/codex/models': body })
    await api.loadCodexModels('agent')
    for (const s of ['CodexModel', 'CodexEffort', 'CodexValueHint']) expect(els['agent' + s].hidden, s).toBe(false)
    for (const s of ['CodexModelPick', 'CodexEffortPick', 'CodexPickSource', 'CodexPickManual']) expect(els['agent' + s].hidden, s).toBe(true)
    expect(els.agentCodexModelLabel.htmlFor).toBe('agentCodexModel')
  })

  it('"type a value instead" goes back to the text fields and back again, keeping the value', async () => {
    const { els, api } = load({ '/api/codex/models': LIST })
    await api.loadCodexModels('agent')
    els.agentCodexPickManual.fire('click')
    expect(els.agentCodexModel.hidden).toBe(false)
    expect(els.agentCodexModelPick.hidden).toBe(true)
    expect(els.agentCodexPickManual.textContent).toBe('LIST')
    expect(els.agentCodexModel.focused).toBe(true)
    els.agentCodexModel.value = 'my-own-model'
    els.agentCodexPickManual.fire('click')
    expect(els.agentCodexModelPick.hidden).toBe(false)
    expect(els.agentCodexModelPick.value).toBe('my-own-model')
    expect(els.agentCodexPickManual.textContent).toBe('TYPE')
  })

  it('the editor ignores an answer for an agent it no longer shows', async () => {
    const current = { name: 'kodi' }
    const { els, api } = load({ '/api/codex/models?agent=kodi': LIST }, current)
    const pending = api.loadCodexModels('editAgent', 'kodi')
    current.name = 'other'
    await pending
    expect(els.editAgentCodexModelPick.hidden).toBe(true)
  })
})

describe('the shipped markup, wiring and texts', () => {
  it.each(PREFIXES)('%s form carries every picker element once', (p) => {
    for (const s of SUFFIXES) expect(HTML.split(`id="${p}${s}"`).length - 1, p + s).toBe(1)
  })

  it('the notes hide despite their inline display (the [hidden] rule is !important)', () => {
    expect(CSS).toMatch(/\.codex-pick-note\[hidden\], \.codex-pick-manual\[hidden\] \{ display: none !important; \}/)
    for (const p of PREFIXES) {
      expect(HTML).toMatch(new RegExp(`id="${p}CodexValueHint" class="codex-pick-note"`))
      expect(HTML).toMatch(new RegExp(`id="${p}CodexPickSource" class="codex-pick-note"`))
    }
  })

  it('the wizard loads the dashboard\'s list when Codex is chosen, the editor the agent\'s own', () => {
    expect(APP).toMatch(/if \(codex && codexModelLists\.agent === undefined\) loadCodexModels\('agent'\)/)
    expect(APP).toMatch(/if \(currentAgent\.engine === 'codex'\) loadCodexModels\('editAgent', currentAgent\.name\)/)
    expect(APP).toMatch(/codexModelLists\.agent = undefined/)
  })

  it('every new text is in Hungarian and English', () => {
    for (const key of Object.keys(TEXTS)) {
      expect(HU, key).toContain(`'${key}':`)
      expect(EN, key).toContain(`'${key}':`)
    }
  })

  it('the install-list text says it may differ for an agent signed in with another account', () => {
    expect(HU).toMatch(/'agents\.engine\.codex_pick_source_install': '[^']*más fiókkal belépett ügynöknél eltérhet/)
    expect(EN).toMatch(/'agents\.engine\.codex_pick_source_install': '[^']*another account may see a different list/)
  })
})
