// DBSIZE1111 step 2: the Token Monitor details row shows the card from taskCards (read-time attribution), not
// the stored task_title. One card -> its title; overlapping cards -> all of them plus a tooltip that says the
// call does not tell which one; none -> no label. The real render code is sliced out of web/app.js and run in a
// vm with a fake document.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const APP_JS = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')
const a = APP_JS.indexOf('let tuDetailData = []')
const b = APP_JS.indexOf('function renderTuDetails(data)', a)
if (a < 0 || b < 0) throw new Error('render markers not found in web/app.js')
const SLICE = APP_JS.slice(a, b)

// Pull a top-level `function name(...) { ... }` out of web/app.js by brace matching, so the real shipped code runs.
function extractFn(name: string): string {
  const m = new RegExp(`(?:async )?function ${name}\\s*\\([^)]*\\)\\s*\\{`).exec(APP_JS)
  if (!m) throw new Error(`function ${name} not found in web/app.js`)
  let depth = 0
  for (let j = APP_JS.indexOf('{', m.index); j < APP_JS.length; j++) {
    if (APP_JS[j] === '{') depth++
    else if (APP_JS[j] === '}' && --depth === 0) return APP_JS.slice(m.index, j + 1)
  }
  throw new Error(`function ${name} has no closing brace`)
}

// #3576: the real display-name helpers, with a renamed main agent (routing id "nova", BOT_NAME "Nova").
const MAIN_ID = 'nova'
const DISPLAY = `function mainAgentId() { return ${JSON.stringify(MAIN_ID)} }\n${extractFn('mainAgentDisplayName')}\n${extractFn('chatDisplayName')}`
const WINDOW = { _marveen: { name: 'Nova' } }

const escapeHtml = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function render(rows: unknown[], colorCalls: string[] = [], win: unknown = WINDOW): string {
  const tbody = { innerHTML: '' }
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => (id === 'tuDetailsTbody' ? tbody : id === 'tuDetailsCount' ? { textContent: '' } : null) },
    window: win,
    t: (k: string, p?: Record<string, unknown>) => `${k}${p ? JSON.stringify(p) : ''}`,
    escapeHtml,
    tuFormatLocalDate: () => 'T',
    tuGetColor: (agent: string) => { colorCalls.push(agent); return '#000' },
    tuFormatTokens: (n: number) => String(n),
    ROWS: rows,
  }
  vm.createContext(ctx)
  vm.runInContext(`${DISPLAY}\n${SLICE}\ntuDetailData = ROWS; renderTuDetailsTable()`, ctx)
  return tbody.innerHTML
}

const base = { timestamp: 1, agent: 'samu', input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }

describe('Token Monitor details: the card label (DBSIZE1111)', () => {
  it('one card: its title, no overlap tooltip', () => {
    const html = render([{ ...base, taskCards: [{ id: 'c1', title: 'Fix the router' }], taskTitle: 'Fix the router' }])
    expect(html).toContain('[Fix the router]')
    expect(html).not.toContain('tokenUsage.cards_overlap')
  })

  it('overlapping cards: all titles and the tooltip that says none was picked', () => {
    const html = render([{ ...base, taskCards: [{ id: 'c1', title: 'First' }, { id: 'c2', title: 'Second' }], taskTitle: null }])
    expect(html).toContain('[First / Second]')
    expect(html).toContain('tokenUsage.cards_overlap')
    expect(html).toContain('&quot;n&quot;:2')
  })

  it('no card: no label, and a stale stored task_title is not shown', () => {
    const html = render([{ ...base, taskCards: [], taskTitle: null, task_title: 'stale' }])
    expect(html).not.toContain('[')
    expect(html).not.toContain('stale')
  })

  it('a card title is escaped', () => {
    const html = render([{ ...base, taskCards: [{ id: 'c1', title: '<b>x</b>' }] }])
    expect(html).toContain('[&lt;b&gt;x&lt;/b&gt;]')
    expect(html).not.toContain('<b>x</b>')
  })
})

// #3576: a renamed main agent (BOT_NAME) showed its internal routing id in four Token Monitor spots. Only the
// visible text goes through chatDisplayName(); every value (option value, data-agent, colour key) stays the raw id.
describe('Token Monitor shows the renamed main agent by its display name (#3576)', () => {
  it('details table: the agent column shows the display name, the colour key stays the raw id', () => {
    const colors: string[] = []
    const html = render([{ ...base, agent: MAIN_ID, taskCards: [] }, { ...base, agent: 'samu', taskCards: [] }], colors)
    expect(html).toContain('font-weight:600">Nova</span>')
    expect(html).not.toContain('>nova<')
    expect(html).toContain('font-weight:600">samu</span>')
    expect(colors).toContain(MAIN_ID)
    expect(colors).not.toContain('Nova')
  })

  it('agent filter: the option text is the display name, the option value stays the raw id', async () => {
    const options: Array<{ value: string; textContent: string }> = []
    const select = { options, value: '', appendChild: (o: { value: string; textContent: string }) => { options.push(o) } }
    const summary = [{ agent: MAIN_ID, totalInput: 2 }, { agent: 'samu', totalInput: 1 }]
    const ctx: Record<string, unknown> = {
      window: WINDOW,
      URLSearchParams,
      document: {
        getElementById: (id: string) => (id === 'tuAgent' ? select : null),
        createElement: () => ({ value: '', textContent: '' }),
      },
      tuGetTimeRange: () => ({ from: '', to: '' }),
      tuSelectedAgent: '',
      tuCodexGen: 0,
      tuAssignColors: () => {},
      renderTuSummary: () => {},
      fetch: async (url: string) => (url.startsWith('/api/token-usage/summary')
        ? { ok: true, json: async () => summary }
        : { ok: false, json: async () => null }),
    }
    vm.createContext(ctx)
    await vm.runInContext(`${DISPLAY}\n${extractFn('loadTokenUsage')}\nloadTokenUsage()`, ctx)
    expect(options).toEqual([{ value: MAIN_ID, textContent: 'Nova' }, { value: 'samu', textContent: 'samu' }])
  })

  it('summary card: the label is the display name, data-agent and the colour key stay the raw id', () => {
    const el = { innerHTML: '', querySelectorAll: () => [] }
    const colors: string[] = []
    const ctx: Record<string, unknown> = {
      window: WINDOW,
      document: { getElementById: (id: string) => (id === 'tuSummaryCards' ? el : null) },
      t: (k: string) => k,
      escapeHtml,
      tuSelectedAgent: '',
      tuCalcCostUSD: () => 0,
      tuFormatTokens: (n: number) => String(n),
      tuFormatCostUSD: () => '$0',
      tuGetColor: (agent: string) => { colors.push(agent); return '#000' },
      ROWS: [{ agent: MAIN_ID, totalInput: 1, totalCalls: 1 }, { agent: 'samu', totalInput: 1, totalCalls: 1 }],
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\n${extractFn('renderTuSummary')}\nrenderTuSummary(ROWS)`, ctx)
    expect(el.innerHTML).toContain('<div class="overview-stat-label">Nova</div>')
    expect(el.innerHTML).not.toContain('<div class="overview-stat-label">nova</div>')
    expect(el.innerHTML).toContain('<div class="overview-stat-label">samu</div>')
    expect(el.innerHTML).toContain(`data-agent="${MAIN_ID}"`)
    expect(colors).toContain(MAIN_ID)
    expect(colors).not.toContain('Nova')
  })

  it('timeline legend: the drawn and measured text is the display name, the swatch colour key stays the raw id', () => {
    const s = APP_JS.indexOf('// Legend: single dynamic row with wrapping')
    const loopStart = APP_JS.indexOf('  for (const agent of agents) {', s)
    const loopEnd = APP_JS.indexOf('const legendHits = []', loopStart)
    if (s < 0 || loopStart < 0 || loopEnd < 0) throw new Error('legend markers not found in web/app.js')
    const LOOP = APP_JS.slice(loopStart, loopEnd)
    const drawn: string[] = []
    const measured: string[] = []
    const colors: string[] = []
    const ctx: Record<string, unknown> = {
      window: WINDOW,
      ctx: {
        fillStyle: '',
        measureText: (txt: string) => { measured.push(txt); return { width: txt.length } },
        fillRect: () => {},
        fillText: (txt: string) => { drawn.push(txt) },
      },
      tuGetColor: (agent: string) => { colors.push(agent); return '#000' },
      textPrimary: '#fff',
      agents: [MAIN_ID, 'samu'],
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\nlet legendX = 0, legendY = 0\nfunction legWrap() {}\n${LOOP}`, ctx)
    expect(drawn).toEqual(['Nova', 'samu'])
    expect(measured).toEqual(['Nova', 'samu'])
    expect(colors).toEqual([MAIN_ID, 'samu'])
  })

  // Not in the issue's list of four, same class: the timeline hover tooltip and the MCP tool grid's agent chips.
  it('timeline hover tooltip: each segment reads the display name, the swatch colour key stays the raw id', () => {
    const loopStart = APP_JS.indexOf('      for (const seg of hit.segments) {')
    const loopEnd = APP_JS.indexOf('      if (hit.segments.length > 1)', loopStart)
    if (loopStart < 0 || loopEnd < 0) throw new Error('tooltip markers not found in web/app.js')
    const colors: string[] = []
    const ctx: Record<string, unknown> = {
      window: WINDOW,
      escapeHtml,
      tuFormatTokens: (n: number) => String(n),
      tuGetColor: (agent: string) => { colors.push(agent); return '#000' },
      hit: { segments: [{ agent: MAIN_ID, val: 3 }, { agent: 'samu', val: 2 }] },
      OUT: { html: '' },
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\nlet html = '', total = 0\n${APP_JS.slice(loopStart, loopEnd)}\nOUT.html = html`, ctx)
    const html = (ctx.OUT as { html: string }).html
    expect(html).toContain('</span> Nova: 3</div>')
    expect(html).not.toContain('</span> nova:')
    expect(html).toContain('</span> samu: 2</div>')
    expect(colors).toEqual([MAIN_ID, 'samu'])
  })

  it('MCP tool grid: an agent chip reads the display name, its colour key stays the raw id', () => {
    const el = { innerHTML: '' }
    const colors: string[] = []
    const ctx: Record<string, unknown> = {
      window: WINDOW,
      document: { getElementById: (id: string) => (id === 'tuToolStatsContent' ? el : id === 'tuToolAgentBreakdown' ? { checked: true } : null) },
      t: (k: string) => k,
      escapeHtml,
      tuToolStatsData: null,
      tuMcpGroupKey: (n: string) => n,
      tuMcpServerFromTool: () => null,
      tuCalcCostUSD: () => 0,
      tuFormatCostUSD: () => '$0',
      tuGetColor: (agent: string) => { colors.push(agent); return '#000' },
      ROWS: [{ tool_name: 'Bash', count: 2, agents: `${MAIN_ID}, samu` }],
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\n${extractFn('renderTuToolStats')}\nrenderTuToolStats(ROWS)`, ctx)
    expect(el.innerHTML).toContain('white-space:nowrap">Nova</span>')
    expect(el.innerHTML).not.toContain('white-space:nowrap">nova</span>')
    expect(el.innerHTML).toContain('white-space:nowrap">samu</span>')
    expect(colors).toEqual([MAIN_ID, 'samu'])
  })
})

// ISSUE3576FOLLOW1217 (Samu 102503, review 6396581582): the display name is the owner's BOT_NAME, so a name with "<"
// must come out escaped on the four HTML outputs; and the kanban card's token box tooltip reads the display name too.
describe('a display name with "<" (#3576 follow-up)', () => {
  const EVIL = { _marveen: { name: '<img src=x onerror=alert(1)>' } }
  const SAFE = '&lt;img src=x onerror=alert(1)&gt;'
  const RAW = '<img'

  it('details table: escaped', () => {
    const html = render([{ ...base, agent: MAIN_ID, taskCards: [] }], [], EVIL)
    expect(html).toContain(`font-weight:600">${SAFE}</span>`)
    expect(html).not.toContain(RAW)
  })
  it('summary card: escaped', () => {
    const el = { innerHTML: '', querySelectorAll: () => [] }
    const ctx: Record<string, unknown> = {
      window: EVIL,
      document: { getElementById: (id: string) => (id === 'tuSummaryCards' ? el : null) },
      t: (k: string) => k, escapeHtml, tuSelectedAgent: '', tuCalcCostUSD: () => 0,
      tuFormatTokens: (n: number) => String(n), tuFormatCostUSD: () => '$0', tuGetColor: () => '#000',
      ROWS: [{ agent: MAIN_ID, totalInput: 1, totalCalls: 1 }],
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\n${extractFn('renderTuSummary')}\nrenderTuSummary(ROWS)`, ctx)
    expect(el.innerHTML).toContain(`<div class="overview-stat-label">${SAFE}</div>`)
    expect(el.innerHTML).not.toContain(RAW)
  })
  it('timeline hover tooltip: escaped', () => {
    const loopStart = APP_JS.indexOf('      for (const seg of hit.segments) {')
    const loopEnd = APP_JS.indexOf('      if (hit.segments.length > 1)', loopStart)
    if (loopStart < 0 || loopEnd < 0) throw new Error('tooltip markers not found in web/app.js')
    const ctx: Record<string, unknown> = {
      window: EVIL, escapeHtml, tuFormatTokens: (n: number) => String(n), tuGetColor: () => '#000',
      hit: { segments: [{ agent: MAIN_ID, val: 3 }] }, OUT: { html: '' },
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\nlet html = '', total = 0\n${APP_JS.slice(loopStart, loopEnd)}\nOUT.html = html`, ctx)
    const html = (ctx.OUT as { html: string }).html
    expect(html).toContain(`</span> ${SAFE}: 3</div>`)
    expect(html).not.toContain(RAW)
  })
  it('MCP tool grid chip: escaped', () => {
    const el = { innerHTML: '' }
    const ctx: Record<string, unknown> = {
      window: EVIL,
      document: { getElementById: (id: string) => (id === 'tuToolStatsContent' ? el : id === 'tuToolAgentBreakdown' ? { checked: true } : null) },
      t: (k: string) => k, escapeHtml, tuToolStatsData: null, tuMcpGroupKey: (n: string) => n, tuMcpServerFromTool: () => null,
      tuCalcCostUSD: () => 0, tuFormatCostUSD: () => '$0', tuGetColor: () => '#000',
      ROWS: [{ tool_name: 'Bash', count: 2, agents: MAIN_ID }],
    }
    vm.createContext(ctx)
    vm.runInContext(`${DISPLAY}\n${extractFn('renderTuToolStats')}\nrenderTuToolStats(ROWS)`, ctx)
    expect(el.innerHTML).toContain(`white-space:nowrap">${SAFE}</span>`)
    expect(el.innerHTML).not.toContain(RAW)
  })

  it('kanban card token box: the tooltip reads the display name; the API call keeps the card id', async () => {
    const run = async (agent: string) => {
      const box = { hidden: true, title: '' }
      const body = { textContent: '', appendChild: () => {} }
      const urls: string[] = []
      const ctx: Record<string, unknown> = {
        window: WINDOW,
        document: { getElementById: (id: string) => (id === 'cardDetailTokens' ? box : id === 'cardDetailTokensBody' ? body : null), createElement: () => ({ textContent: '' }) },
        t: (k: string, p?: Record<string, unknown>) => `${k}${p ? JSON.stringify(p) : ''}`,
        fetch: async (url: string) => { urls.push(url); return { ok: true, json: async () => ({ agent, totalCalls: 0, windows: [{ from: 1, to: 2 }], overlappingCards: 0 }) } },
      }
      vm.createContext(ctx)
      await vm.runInContext(`${DISPLAY}\n${extractFn('formatTokenCount')}\n${extractFn('renderCardTokensSection')}\nrenderCardTokensSection({ id: 'c1' })`, ctx)
      return { box, urls }
    }
    const main = await run(MAIN_ID)
    expect(main.box.hidden).toBe(false)
    expect(main.box.title).toBe('kanban.tokens.tooltip{"agent":"Nova"}')
    expect(main.urls).toEqual(['/api/kanban/c1/tokens'])
    expect((await run('samu')).box.title).toBe('kanban.tokens.tooltip{"agent":"samu"}')
  })
})
