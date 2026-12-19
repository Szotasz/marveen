import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The colleague page (docs/board-access.md, "Colleague login") orders the cards inside a column by priority, then
// due date (or by the colleague's own drag order), shows the project first with a colour per company prefix, and
// marks a due date that is past or close. The helpers are pure; they are lifted out of web/colleague.js and run here.

const web = (f: string) => readFileSync(join(__dirname, '..', '..', 'web', f), 'utf-8')
const js = web('colleague.js')
const html = web('colleague.html')

function fnSource(name: string): string {
  let start = js.indexOf(`  function ${name}(`)
  if (start < 0) start = js.indexOf(`  async function ${name}(`)
  expect(start, name).toBeGreaterThan(-1)
  const end = js.indexOf('\n  }\n', start)
  return js.slice(start, end + 4)
}
function constSource(name: string): string {
  const start = js.indexOf(`  const ${name} =`)
  expect(start, name).toBeGreaterThan(-1)
  return js.slice(start, js.indexOf('\n', start) + 1)
}

type Card = { id: string; priority?: string; due_date?: number | null; sort_order?: number; status?: string }
const helpers = new Function(
  [
    constSource('PRIORITY_RANK'), fnSource('priorityDueCompare'), fnSource('manualCompare'),
    fnSource('dropSortOrder'), fnSource('dropLeavesBucket'), constSource('PROJECT_HUES'), fnSource('projectHue'),
    fnSource('dueState'),
    'return { priorityDueCompare, manualCompare, dropSortOrder, dropLeavesBucket, projectHue, dueState }',
  ].join('\n'),
)() as {
  priorityDueCompare: (a: Card, b: Card) => number
  manualCompare: (a: Card, b: Card) => number
  dropSortOrder: (mode: string, dragged: Card, prev: Card | null, next: Card | null) => number
  dropLeavesBucket: (mode: string, dragged: Card, prev: Card | null, next: Card | null) => boolean
  projectHue: (p: unknown) => number
  dueState: (due: unknown, status: string, nowMs: number) => string | null
}

const DAY = 86400
const d = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000

describe('colleague board order', () => {
  it('priority first, then the nearest due date (none last), then the manual order', () => {
    const cards: Card[] = [
      { id: 'n-late', priority: 'normal', due_date: d('2026-12-30'), sort_order: 0 },
      { id: 'h-none', priority: 'high', due_date: null, sort_order: 0 },
      { id: 'u', priority: 'urgent', due_date: d('2027-01-10'), sort_order: 9 },
      { id: 'h-soon-2', priority: 'high', due_date: d('2026-12-20'), sort_order: 2 },
      { id: 'h-soon-1', priority: 'high', due_date: d('2026-12-20'), sort_order: 1 },
      { id: 'low', priority: 'low', due_date: d('2026-12-01'), sort_order: 0 },
      { id: 'n-early', priority: 'normal', due_date: d('2026-12-21'), sort_order: 5 },
    ]
    expect([...cards].sort(helpers.priorityDueCompare).map((c) => c.id))
      .toEqual(['u', 'h-soon-1', 'h-soon-2', 'h-none', 'n-early', 'n-late', 'low'])
    expect([...cards].sort(helpers.manualCompare).map((c) => c.sort_order)).toEqual([0, 0, 0, 0, 1, 2, 5, 9].slice(1))
  })

  it('an unknown priority counts as normal', () => {
    expect(helpers.priorityDueCompare({ id: 'a', priority: 'bogus' }, { id: 'b', priority: 'normal' })).toBe(0)
  })

  it('manual: a drop lands between its neighbours, at either end next to the one there, else keeps its own', () => {
    const me: Card = { id: 'me', sort_order: 10 }
    expect(helpers.dropSortOrder('manual', me, { id: 'a', sort_order: 1 }, { id: 'b', sort_order: 3 })).toBe(2)
    expect(helpers.dropSortOrder('manual', me, { id: 'a', sort_order: 4 }, { id: 'b', sort_order: 4 })).toBe(4.5)
    expect(helpers.dropSortOrder('manual', me, { id: 'a', sort_order: 4 }, null)).toBe(5)
    expect(helpers.dropSortOrder('manual', me, null, { id: 'b', sort_order: 4 })).toBe(3)
    expect(helpers.dropSortOrder('manual', me, null, null)).toBe(10)
  })

  it('priority_due: only a neighbour of the same priority + due group counts', () => {
    const due = d('2026-12-20')
    const me: Card = { id: 'me', priority: 'high', due_date: due, sort_order: 10 }
    const same = (id: string, so: number): Card => ({ id, priority: 'high', due_date: due, sort_order: so })
    const urgent: Card = { id: 'u', priority: 'urgent', due_date: due, sort_order: 100 }
    expect(helpers.dropSortOrder('priority_due', me, same('a', 1), same('b', 3))).toBe(2)
    // Between a foreign card and a same-group card: placed next to the same-group one.
    expect(helpers.dropSortOrder('priority_due', me, urgent, same('b', 3))).toBe(2)
    // Between two foreign cards: keeps its own.
    expect(helpers.dropSortOrder('priority_due', me, urgent, { id: 'l', priority: 'low', sort_order: -5 })).toBe(10)
    // Under manual the same foreign neighbour counts.
    expect(helpers.dropSortOrder('manual', me, urgent, same('b', 3))).toBe(51.5)
  })

  it('priority_due: a drop above a more urgent card or below a less urgent one is reported as a jump back', () => {
    const me: Card = { id: 'me', priority: 'normal', due_date: null }
    const urgent: Card = { id: 'u', priority: 'urgent' }
    const low: Card = { id: 'l', priority: 'low' }
    expect(helpers.dropLeavesBucket('priority_due', me, null, urgent)).toBe(true)
    expect(helpers.dropLeavesBucket('priority_due', me, low, null)).toBe(true)
    expect(helpers.dropLeavesBucket('priority_due', me, urgent, low)).toBe(false)
    expect(helpers.dropLeavesBucket('manual', me, null, urgent)).toBe(false)
  })

  it('project colour: by the leading letters of a number, the same for one prefix, neutral for a category', () => {
    const a = helpers.projectHue('ABC2026/P-281')
    expect(a).toBeGreaterThanOrEqual(0)
    expect(a).toBeLessThan(6)
    expect(helpers.projectHue('abc2025/A-1')).toBe(a)
    expect(helpers.projectHue(' ABC2026/K-9 ')).toBe(a)
    expect(helpers.projectHue('BELSŐ')).toBe(-1)
    expect(helpers.projectHue('Fejlesztési keret 2026')).toBe(-1)
    expect(helpers.projectHue('')).toBe(-1)
    expect(helpers.projectHue(null)).toBe(-1)
    // Accented leading letters are letters too.
    expect(helpers.projectHue('ÉPÍT2026/P-1')).toBeGreaterThanOrEqual(0)
  })

  it('due state: past is overdue, today and tomorrow are soon, a done card is never late, none is null', () => {
    const now = Date.UTC(2026, 11, 19, 10, 0, 0)
    const local = new Date(now)
    const today = Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()) / 1000
    expect(helpers.dueState(today - DAY, 'planned', now)).toBe('overdue')
    expect(helpers.dueState(today, 'planned', now)).toBe('soon')
    expect(helpers.dueState(today + DAY, 'planned', now)).toBe('soon')
    expect(helpers.dueState(today + 2 * DAY, 'planned', now)).toBe('normal')
    expect(helpers.dueState(today - DAY, 'done', now)).toBe('normal')
    expect(helpers.dueState(null, 'planned', now)).toBe(null)
    expect(helpers.dueState(0, 'planned', now)).toBe(null)
  })
})

describe('colleague board page wiring', () => {
  it('both views sort each status through sortedIn', () => {
    expect(fnSource('renderList')).toContain('sortedIn(cards, s)')
    expect(fnSource('renderColumns')).toContain('sortedIn(cards, s)')
    expect(fnSource('sortedIn')).toContain("sortMode === 'manual' ? manualCompare : priorityDueCompare")
  })

  it('the sort choice is stored per browser; anything but manual is the priority + due default', () => {
    expect(js).toContain("const SORT_KEY = 'marveen.colleague.sort'")
    expect(js).toContain("let sortMode = 'priority_due'")
    expect(js).toContain("if (localStorage.getItem(SORT_KEY) === 'manual') sortMode = 'manual'")
    expect(html).toContain('id="cb-sort"')
    expect(html).toContain('<option value="priority_due"')
    expect(html).toContain('<option value="manual"')
  })

  it('the card shows the project badge before the title, and the due date with its state', () => {
    const body = fnSource('renderCard')
    expect(body.indexOf('`cb-proj')).toBeGreaterThan(-1)
    expect(body.indexOf('`cb-proj')).toBeLessThan(body.indexOf("'cb-task-title'"))
    expect(body).toContain('dueState(c.due_date, c.status, Date.now())')
    expect(body).toContain("'colleague.card.no_due'")
    expect(html).toContain('.cb-due.overdue')
    expect(html).toContain('.cb-due.soon')
    for (let i = 0; i < 6; i++) expect(html).toContain(`.cb-proj-${i} {`)
  })

  it('the new-task form requires a project and a due date, and sends both', () => {
    expect(html).toMatch(/id="cb-new-project"[^>]*required/)
    expect(html).toMatch(/id="cb-new-due"[^>]*required/)
    expect(html).toContain('<datalist id="cb-new-projects"></datalist>')
    expect(js).toContain("if (!project || !due) { msg('cb-new-msg', t('colleague.new.required'), 'err'); return }")
    expect(js).toContain('body.project = project')
    expect(js).toContain('body.due_date = due')
  })

  it('move() sends sort_order only when it is a finite number', () => {
    const body = fnSource('move')
    expect(body).toContain("if (typeof sortOrder === 'number' && Number.isFinite(sortOrder)) body.sort_order = sortOrder")
  })

  it('every new text key exists in both languages', () => {
    const hu = web('lang/hu.js'), en = web('lang/en.js')
    for (const k of ['colleague.new.project', 'colleague.new.project_hint', 'colleague.new.required', 'colleague.sort.label',
      'colleague.sort.priority_due', 'colleague.sort.manual', 'colleague.sort.jump_back', 'colleague.card.overdue',
      'colleague.card.no_due', 'colleague.card.project']) {
      expect(hu, k).toContain(`'${k}':`)
      expect(en, k).toContain(`'${k}':`)
    }
  })
})
