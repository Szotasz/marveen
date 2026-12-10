// OPSERVERTEXTEN1208 (Samu 92212): the server gives a code, the page translates it from web/lang. Here: the health
// block titles and row labels by their stable keys, and the refused main restart by its error code. The Hungarian
// view stays byte for byte what the server sent before; the English view shows no Hungarian title, label or refusal.
// The health row VALUES are still the server's Hungarian text (system-status.ts); they are a separate step.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { OPERATOR_HEALTH_ROWS, OPERATOR_HEALTH_UNAVAILABLE, OPERATOR_MAIN_RESTART_BLOCKED, projectSystemStatus } from '../web/routes/operator.js'

const LANG = (() => {
  const ctx: { window: { _i18n?: Record<string, Record<string, string>> } } = { window: {} }
  for (const l of ['hu', 'en']) vm.runInNewContext(readFileSync(new URL(`../../web/lang/${l}.js`, import.meta.url), 'utf-8'), ctx)
  return ctx.window._i18n!
})()
const HU = LANG.hu!
const EN = LANG.en!
const HUNGARIAN = /[áéíóöőúüűÁÉÍÓÖŐÚÜŰ]|\b(nincs|fut|óra|bejövő|kimenő)\b/

// The page's own lookup (web/operator.js t): the chosen language, then English, then the key itself.
const tFor = (lang: 'hu' | 'en') => (k: string, p: Record<string, unknown> = {}) =>
  String(LANG[lang]![k] ?? EN[k] ?? k).replace(/\{(\w+)\}/g, (_: string, x: string) => (p[x] != null ? String(p[x]) : `{${x}}`))

const OP = readFileSync(new URL('../../web/operator.js', import.meta.url), 'utf-8')
const slice = (from: string, to: string) => {
  const a = OP.indexOf(from)
  const b = OP.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error(`not found: ${from}`)
  return OP.slice(a, b)
}

type Node = { tag: string; text?: string; children: Node[]; className?: string; append: (...n: Node[]) => void; replaceChildren: () => void }
const node = (tag: string): Node => {
  const n: Node = { tag, children: [], append: (...c: Node[]) => { n.children.push(...c) }, replaceChildren: () => { n.children = [] } }
  return n
}

/** Runs the shipped renderHealth with the shipped tOr and el against a fake DOM; returns the headings and dt/dd text. */
function renderHealth(lang: 'hu' | 'en', health: unknown): string[] {
  const root = node('div')
  const document = { createElement: (tag: string) => node(tag) }
  const src = `${slice('  function tOr(key, fallback) {', '  function applyI18n() {')}
${slice('  function el(tag, text, cls) {', '  function show(id, on)')}
${slice('  function fmtSpan(seconds) {', '  function kv(target, pairs)')}
${slice('  // OPSERVERTEXTEN1208 part 2: a row', '  function renderHealth(health) {')}
${slice('  function renderHealth(health) {', '\n  }\n') }
  }
  return renderHealth`
  const fn = new Function('t', '$', 'document', src)(tFor(lang), () => root, document) as (h: unknown) => void
  fn(health)
  const out: string[] = []
  const walk = (n: Node) => {
    if (n.text !== undefined) out.push(`${n.tag}:${n.text}`)
    for (const c of n.children) walk(c)
  }
  // el() sets textContent; map it onto text for the walk
  const fix = (n: Node) => { const tc = (n as unknown as { textContent?: string }).textContent; if (tc !== undefined) n.text = tc; n.children.forEach(fix) }
  fix(root)
  walk(root)
  return out
}

/** Runs the shipped agentAction; returns the last line it showed. */
async function agentAction(lang: 'hu' | 'en', reply: { ok: boolean; status: number; data: unknown }) {
  const shown: Array<[string, string | undefined]> = []
  const fn = new Function('msg', 'api', 'refresh', 'setTimeout', 't', `${slice('  async function agentAction(name, path, label) {', '\n  function renderAgents(')}\nreturn agentAction`)(
    (_id: string, text: string, cls?: string) => { shown.push([text, cls]) },
    async () => reply, () => {}, () => 0, tFor(lang),
  ) as (n: string, p: string, l: string) => Promise<void>
  await fn('marveen', '/api/operator/agents/marveen/restart', 'Restart')
  return shown.at(-1)
}

const ALL_ROWS = Object.entries(OPERATOR_HEALTH_ROWS).flatMap(([title, b]) => Object.entries(b.rows).map(([label, key]) => ({ title, block: b.key, label, key })))

describe('health keys', () => {
  it('every block and every row has its own key, and the set is the one the operator saw before', () => {
    const blocks = Object.values(OPERATOR_HEALTH_ROWS).map(b => b.key)
    expect(new Set(blocks).size).toBe(blocks.length)
    expect(new Set(ALL_ROWS.map(r => r.key)).size).toBe(ALL_ROWS.length)
    expect(ALL_ROWS).toHaveLength(17)
    for (const k of [...blocks, ...ALL_ROWS.map(r => r.key)]) expect(k).toMatch(/^[a-z][a-z0-9_]*$/)
  })

  it('hu.js gives back the server\'s Hungarian title and label byte for byte, en.js has no Hungarian', () => {
    for (const [title, b] of Object.entries(OPERATOR_HEALTH_ROWS)) {
      expect(HU[`operator.health.block.${b.key}`], b.key).toBe(title)
      expect(EN[`operator.health.block.${b.key}`], b.key).toBeTruthy()
      expect(EN[`operator.health.block.${b.key}`], b.key).not.toMatch(HUNGARIAN)
    }
    for (const r of ALL_ROWS) {
      expect(HU[`operator.health.row.${r.key}`], r.key).toBe(r.label)
      expect(EN[`operator.health.row.${r.key}`], r.key).toBeTruthy()
      expect(EN[`operator.health.row.${r.key}`], r.key).not.toMatch(HUNGARIAN)
    }
  })

  it('the projection carries the key beside the Hungarian title and label, and still drops an unlisted row', () => {
    const out = projectSystemStatus({
      generatedAt: 0,
      blocks: [
        { title: 'MARVEEN', rows: [{ label: 'Verzió', value: '1.0', source: 's' }, { label: 'Fő session', value: null, source: 's', error: 'boom' }] },
        { title: 'CSATORNA', rows: [{ label: 'Párosítás', value: '@bot · 123', source: 's' }, { label: 'Forgalom', value: 'x', source: 's' }] },
        { title: 'TITOK', rows: [{ label: 'Verzió', value: 'y', source: 's' }] },
      ],
    })
    // Part 2 (Dani 92470): no value and no error text; a thrown collector is the fixed code collect_failed.
    expect(out).toEqual([
      { key: 'marveen', title: 'MARVEEN', rows: [{ key: 'version', label: 'Verzió' }, { key: 'main_session', label: 'Fő session', fact: { code: 'collect_failed' } }] },
      { key: 'channel', title: 'CSATORNA', rows: [{ key: 'traffic', label: 'Forgalom' }] },
    ])
  })

  it('a label that is an Object prototype name is not a listed row', () => {
    const out = projectSystemStatus({ generatedAt: 0, blocks: [{ title: 'MARVEEN', rows: [{ label: 'constructor', value: 'x', source: 's' }, { label: 'toString', value: 'y', source: 's' }] }] })
    expect(out).toEqual([])
  })
})

describe('the page draws the health titles and labels by key', () => {
  const health = [
    { key: 'scheduler', title: 'ÜTEMEZŐ (24 óra)', rows: [{ key: 'runs', label: 'Körök', value: '3 ok' }] },
    { key: 'system', title: 'RENDSZER', rows: [{ key: 'storage', label: 'Tárhely', value: null, error: 'EACCES' }] },
  ]

  it('Hungarian: the same text the server sent', () => {
    expect(renderHealth('hu', health)).toEqual(['h3:ÜTEMEZŐ (24 óra)', 'dt:Körök', 'dd:3 ok', 'h3:RENDSZER', 'dt:Tárhely', 'dd:hiba: EACCES'])
  })

  it('English: no Hungarian title or label', () => {
    const out = renderHealth('en', health)
    expect(out).toEqual(['h3:SCHEDULER (24 hours)', 'dt:Runs', 'dd:3 ok', 'h3:SYSTEM', 'dt:Storage', 'dd:error: EACCES'])
    for (const line of out) expect(line).not.toMatch(HUNGARIAN)
  })

  it('an older server without keys, or a key the page does not know, shows the server\'s text', () => {
    expect(renderHealth('en', [{ title: 'RENDSZER', rows: [{ label: 'Tárhely', value: 'v' }] }])).toEqual(['h3:RENDSZER', 'dt:Tárhely', 'dd:v'])
    expect(renderHealth('en', [{ key: 'brand_new', title: 'ÚJ', rows: [{ key: 'brand_new_row', label: 'Új sor', value: 'v' }] }])).toEqual(['h3:ÚJ', 'dt:Új sor', 'dd:v'])
  })

  it('a failed health read shows its code\'s text, never the raw message', () => {
    const failed = { code: OPERATOR_HEALTH_UNAVAILABLE, error: 'SQLITE_BUSY: adatbázis zárolva' }
    expect(renderHealth('en', failed)).toEqual(['p:Cannot be measured: the system status cannot be read'])
    expect(renderHealth('hu', failed)).toEqual(['p:Nem mérhető: a rendszerállapot nem olvasható'])
  })

  it('an unknown code shows the page\'s own line, never a raw code or text; an older server without one, its text', () => {
    expect(renderHealth('en', { code: 'brand_new_code', error: 'db locked' })).toEqual(['p:Cannot be measured: unknown error'])
    expect(renderHealth('en', { error: 'db locked' })).toEqual(['p:Cannot be measured: db locked'])
    expect(renderHealth('en', null)).toEqual(['p:Cannot be measured: unknown error'])
  })

  it('part 2: a row without a fact the page can write shows the page\'s fixed line; with one, the fact\'s line', () => {
    const rows = [
      { key: 'auth', label: 'Auth' },
      { key: 'auth', label: 'Auth', fact: { code: 'brand_new_code' } },
      { key: 'auth', label: 'Auth', fact: { code: 'auth', params: { mode: 'api_key_env' } } },
      { key: 'version', label: 'Verzió', fact: { code: 'collect_failed' } },
    ]
    expect(renderHealth('hu', [{ key: 'marveen', title: 'MARVEEN', rows }])).toEqual([
      'h3:MARVEEN',
      'dt:Auth', 'dd:ebben a nézetben nem jeleníthető meg',
      'dt:Auth', 'dd:ebben a nézetben nem jeleníthető meg',
      'dt:Auth', 'dd:API kulcs (env)',
      'dt:Verzió', 'dd:nem mérhető (a mérés hibát adott, a részlet a szerver naplójában)',
    ])
    expect(renderHealth('en', [{ key: 'marveen', title: 'MARVEEN', rows: [{ key: 'auth', label: 'Auth' }] }]))
      .toEqual(['h3:MARVEEN', 'dt:Auth', 'dd:cannot be shown in this view'])
  })
})

describe('the refused main restart by its code', () => {
  it('hu.js holds the server\'s Hungarian text byte for byte, so the Hungarian view does not change', () => {
    expect(HU['operator.agents.restart_blocked']).toBe(OPERATOR_MAIN_RESTART_BLOCKED)
  })

  it('English: the English line, not the server\'s Hungarian message', async () => {
    const [text, cls] = (await agentAction('en', { ok: false, status: 409, data: { error: 'restart-blocked', reason: 'busy', message: OPERATOR_MAIN_RESTART_BLOCKED } }))!
    expect(cls).toBe('err')
    expect(text).toBe(EN['operator.agents.restart_blocked'])
    expect(text).not.toMatch(HUNGARIAN)
  })

  it('the page reads the code, not the message: a changed message does not reach the screen', async () => {
    expect(await agentAction('hu', { ok: false, status: 409, data: { error: 'restart-blocked', reason: 'busy', message: 'MÁS SZÖVEG' } }))
      .toEqual([OPERATOR_MAIN_RESTART_BLOCKED, 'err'])
  })

  it('a 409 with another code keeps the generic failure line', async () => {
    expect(await agentAction('en', { ok: false, status: 409, data: { error: 'Agent is not running' } }))
      .toEqual(['Restart failed (marveen): Agent is not running', 'err'])
  })
})
