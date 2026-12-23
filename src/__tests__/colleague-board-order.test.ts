import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The colleague page (docs/board-access.md, "Colleague login") orders the cards inside a column by the board's own
// drag order (or by priority, then due date), shows the project first with a colour per company prefix, and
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
    fnSource('dropPlan'), fnSource('dropLeavesBucket'), constSource('PROJECT_HUES'), fnSource('projectHue'),
    fnSource('dueState'),
    'return { priorityDueCompare, manualCompare, dropPlan, dropLeavesBucket, projectHue, dueState }',
  ].join('\n'),
)() as {
  priorityDueCompare: (a: Card, b: Card) => number
  manualCompare: (a: Card, b: Card) => number
  dropPlan: (mode: string, dragged: Card, column: Card[], at: number) => { sort_order: number; shifts: Array<{ id: string; sort_order: number }> }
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

  // The place a drop really gives: the plan's values written to the cards, the column sorted again. Equal values
  // keep the order they came in, as on the page (a stable sort of the server's list).
  function dropped(mode: string, column: Card[], dragged: Card, at: number): string[] {
    const rest = column.filter((c) => c.id !== dragged.id)
    const plan = helpers.dropPlan(mode, dragged, rest, at)
    const now = new Map(plan.shifts.map((s) => [s.id, s.sort_order]))
    now.set(dragged.id, plan.sort_order)
    const all = column.some((c) => c.id === dragged.id) ? column : [...column, dragged]
    return all.map((c) => ({ ...c, sort_order: now.get(c.id) ?? c.sort_order }))
      .sort(mode === 'manual' ? helpers.manualCompare : helpers.priorityDueCompare).map((c) => c.id)
  }
  function expected(column: Card[], dragged: Card, at: number): string[] {
    const ids = column.filter((c) => c.id !== dragged.id).map((c) => c.id)
    ids.splice(at, 0, dragged.id)
    return ids
  }

  it('manual: every drop, from every place to every place, leaves the card where it was dropped', () => {
    const columns: number[][] = [
      [0, 0, 0, 0], [1, 2, 3, 4], [0, 0, 1, 1], [1, 1, 1, 2], [-1, 0, 0, 0, 5], [0, 0.5, 0.5, 0.5, 0.75], [3, 3], [0, 0, 0, 0, 0, 0, 0],
      [1, 1 + Number.EPSILON, 2],
    ]
    for (const values of columns) {
      const column = values.map((v, i): Card => ({ id: 'abcdefg'[i]!, sort_order: v }))
      for (const card of column) {
        for (let at = 0; at < column.length; at++) {
          expect(dropped('manual', column, card, at), `${values} ${card.id} to ${at}`).toEqual(expected(column, card, at))
        }
      }
      const incoming: Card = { id: 'new', sort_order: 7 }
      for (let at = 0; at <= column.length; at++) {
        expect(dropped('manual', column, incoming, at), `${values} new to ${at}`).toEqual(expected(column, incoming, at))
      }
    }
  })

  it('manual: only equal neighbours move apart, the shorter side of them, and never past another card', () => {
    const me: Card = { id: 'me', sort_order: 10 }
    const col = (...v: number[]): Card[] => v.map((s, i) => ({ id: `c${i}`, sort_order: s }))
    expect(helpers.dropPlan('manual', me, col(1, 3), 1)).toEqual({ sort_order: 2, shifts: [] })
    expect(helpers.dropPlan('manual', me, col(4), 1)).toEqual({ sort_order: 5, shifts: [] })
    expect(helpers.dropPlan('manual', me, col(4), 0)).toEqual({ sort_order: 3, shifts: [] })
    expect(helpers.dropPlan('manual', me, [], 0)).toEqual({ sort_order: 10, shifts: [] })
    // -1 | 0, me, 0, 0, 0 : one card on the left moves, and stays above -1.
    const left = helpers.dropPlan('manual', me, col(-1, 0, 0, 0, 0), 2)
    expect(left.shifts.map((s) => s.id)).toEqual(['c1'])
    expect(left.shifts[0]!.sort_order).toBeGreaterThan(-1)
    expect(left.sort_order).toBeGreaterThan(left.shifts[0]!.sort_order)
    expect(left.sort_order).toBeLessThan(0)
    // 0, 0, 0, me, 0 | 1 : one card on the right moves, and stays below 1.
    const right = helpers.dropPlan('manual', me, col(0, 0, 0, 0, 1), 3)
    expect(right.shifts.map((s) => s.id)).toEqual(['c3'])
    expect(right.sort_order).toBeGreaterThan(0)
    expect(right.shifts[0]!.sort_order).toBeGreaterThan(right.sort_order)
    expect(right.shifts[0]!.sort_order).toBeLessThan(1)
  })

  it('priority_due: only a neighbour of the same priority + due group counts', () => {
    const due = d('2026-12-20')
    const me: Card = { id: 'me', priority: 'high', due_date: due, sort_order: 10 }
    const same = (id: string, so: number): Card => ({ id, priority: 'high', due_date: due, sort_order: so })
    const urgent: Card = { id: 'u', priority: 'urgent', due_date: due, sort_order: 100 }
    const low: Card = { id: 'l', priority: 'low', sort_order: -5 }
    expect(helpers.dropPlan('priority_due', me, [same('a', 1), same('b', 3)], 1).sort_order).toBe(2)
    // Between a foreign card and a same-group card: placed next to the same-group one.
    expect(helpers.dropPlan('priority_due', me, [urgent, same('b', 3)], 1).sort_order).toBe(2)
    // Between two foreign cards: keeps its own.
    expect(helpers.dropPlan('priority_due', me, [urgent, low], 1)).toEqual({ sort_order: 10, shifts: [] })
    // Under manual the same foreign neighbour counts.
    expect(helpers.dropPlan('manual', me, [same('b', 3), urgent], 1).sort_order).toBe(51.5)
    // Equal values inside the group: the drop holds, and a card of another group never moves.
    const zero = (id: string, priority: string): Card => ({ id, priority, due_date: due, sort_order: 0 })
    const column = [zero('u', 'urgent'), zero('a', 'high'), zero('b', 'high'), zero('c', 'high'), zero('n', 'normal')]
    for (const at of [1, 2, 3, 4]) {
      expect(dropped('priority_due', column, me, at)).toEqual(expected(column, me, at))
      for (const s of helpers.dropPlan('priority_due', me, column, at).shifts) expect(['a', 'b', 'c']).toContain(s.id)
    }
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
    expect(fnSource('sortedIn')).toContain("sortMode === 'priority_due' ? priorityDueCompare : manualCompare")
  })

  it('the sort choice is stored per browser; anything but priority_due is the own order, the default', () => {
    expect(js).toContain("const SORT_KEY = 'marveen.colleague.sort'")
    expect(js).toContain("let sortMode = 'manual'")
    expect(js).toContain("if (localStorage.getItem(SORT_KEY) === 'priority_due') sortMode = 'priority_due'")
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

  it('the new-task form leaves project and due date optional unless the owner asks for both', () => {
    expect(html).toContain('id="cb-new-project"')
    expect(html).toContain('id="cb-new-due"')
    expect(html).not.toMatch(/id="cb-new-project"[^>]*required/)
    expect(html).not.toMatch(/id="cb-new-due"[^>]*required/)
    expect(html).toContain('<datalist id="cb-new-projects"></datalist>')
    expect(fnSource('enter')).toContain("$('cb-new-project').required = $('cb-new-due').required = data.require_project_due === true")
    expect(js).toContain("if (me && me.require_project_due && (!project || !due)) { msg('cb-new-msg', t('colleague.new.required'), 'err'); return }")
    expect(js).toContain('if (project) body.project = project')
    expect(js).toContain('if (due) body.due_date = due')
  })

  it('move() sends the place of a drop, and the shifts only when there are any', () => {
    const body = fnSource('move')
    expect(body).toContain('if (place && Number.isFinite(place.sort_order)) {')
    expect(body).toContain('if (place.shifts.length) body.shifts = place.shifts')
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
