// Kanban toolbar search and sort. The browser code has no module boundary, so
// the real functions are sliced out of web/app.js and run in a vm.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const APP_JS = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')
const INDEX_HTML = readFileSync(join(ROOT, 'web', 'index.html'), 'utf-8')
const LANG = {
  en: readFileSync(join(ROOT, 'web', 'lang', 'en.js'), 'utf-8'),
  hu: readFileSync(join(ROOT, 'web', 'lang', 'hu.js'), 'utf-8'),
}

function slice(src: string, startMarker: string, endMarker: string): string {
  const a = src.indexOf(startMarker)
  const b = src.indexOf(endMarker, a)
  if (a < 0 || b < 0) throw new Error(`marker not found: ${startMarker}`)
  return src.slice(a, b)
}

type Card = Record<string, unknown>

function setup() {
  const hint = { textContent: 'stale' }
  const ctx: Record<string, unknown> = {
    document: { getElementById: (id: string) => (id === 'kanbanSearchHint' ? hint : null) },
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }
  vm.createContext(ctx)
  vm.runInContext(
    'let kanbanCards = []; let kanbanHiddenColumns = new Set();\n' +
      slice(APP_JS, 'let kanbanSearchQuery', '// Which swimlane keys') +
      slice(APP_JS, 'function kanbanCardMatchesSearch(card)', '// Project + assignee + label filters') +
      slice(APP_JS, 'function renderKanbanSearchHint()', 'function renderKanban()') +
      slice(APP_JS, '// sort_order to send for a drop', 'function getDragAfterElement') +
      `globalThis.api = {
        setQuery: (q) => { kanbanSearchQuery = q },
        setSort: (s) => { kanbanSortBy = s },
        setCards: (c) => { kanbanCards = c },
        hide: (s) => kanbanHiddenColumns.add(s),
        matches: kanbanCardMatchesSearch,
        sorter: kanbanCardSorter,
        hint: renderKanbanSearchHint,
        sorts: KANBAN_SORTS,
        getSort: () => kanbanSortBy,
        allowsDrag: kanbanSortAllowsDrag,
        priorityDue: kanbanPriorityDueCompare,
        dueState: kanbanDueState,
        dueLabel: kanbanDueLabel,
        dueDay: kanbanDueDay,
        dropSortOrder: kanbanDropSortOrder,
        dropLeavesBucket: kanbanDropLeavesBucket,
        storedSort: kanbanStoredSort,
      }`,
    ctx,
  )
  const api = ctx.api as {
    setQuery: (q: string) => void
    setSort: (s: string) => void
    setCards: (c: Card[]) => void
    hide: (s: string) => void
    matches: (c: Card) => boolean
    sorter: () => (a: Card, b: Card) => number
    hint: () => void
    sorts: string[]
    getSort: () => string
    allowsDrag: () => boolean
    priorityDue: (a: Card, b: Card) => number
    dueState: (dueSec: unknown, status: string, nowMs?: number) => string | null
    dueLabel: (dueSec: number) => string
    dueDay: (dueSec: number) => string
    dropSortOrder: (prevId: string | undefined, nextId: string | undefined, fallback: number, cardId: string) => number
    dropLeavesBucket: (prevId: string | undefined, nextId: string | undefined, cardId: string) => boolean
    storedSort: (stored: string | null) => string | null
  }
  return { api, hint }
}

describe('kanbanCardMatchesSearch', () => {
  const { api } = setup()
  const c = (seq: number | null, title: string): Card => ({ seq, title })

  it('an empty or blank query matches everything', () => {
    api.setQuery('')
    expect(api.matches(c(1, 'x'))).toBe(true)
    api.setQuery('   ')
    expect(api.matches(c(1, 'x'))).toBe(true)
  })

  it('a number, with or without #, matches the card number exactly', () => {
    for (const q of ['295', '#295', ' #295 ']) {
      api.setQuery(q)
      expect(api.matches(c(295, 'whatever'))).toBe(true)
      expect(api.matches(c(29, 'whatever'))).toBe(false)
      expect(api.matches(c(1295, 'whatever'))).toBe(false)
    }
  })

  it('a number does not fall back to the title, and a card without seq never matches it', () => {
    api.setQuery('42')
    expect(api.matches(c(7, 'Answer 42'))).toBe(false)
    expect(api.matches(c(null, '42'))).toBe(false)
  })

  it('text is a case-insensitive substring of the title', () => {
    api.setQuery('BACKUP')
    expect(api.matches(c(1, 'Weekly backup check'))).toBe(true)
    expect(api.matches(c(2, 'Inbox'))).toBe(false)
    expect(api.matches({ seq: 3 })).toBe(false)
  })
})

describe('kanbanCardSorter', () => {
  const { api } = setup()
  const cards: Card[] = [
    { id: 'a', seq: 5, sort_order: 2, created_at: 300, updated_at: 900 },
    { id: 'b', seq: 1, sort_order: 3, created_at: 100, updated_at: 500 },
    { id: 'c', seq: 9, sort_order: 1, created_at: 200, updated_at: 700 },
  ]
  const order = (sort: string, list = cards) => {
    api.setSort(sort)
    return list.slice().sort(api.sorter()).map((x) => x.id)
  }

  it('manual keeps the drag order (sort_order)', () => {
    expect(order('manual')).toEqual(['c', 'a', 'b'])
  })
  it('sorts by card number both ways', () => {
    expect(order('seq_asc')).toEqual(['b', 'a', 'c'])
    expect(order('seq_desc')).toEqual(['c', 'a', 'b'])
  })
  it('sorts by created and updated time', () => {
    expect(order('created_asc')).toEqual(['b', 'c', 'a'])
    expect(order('created_desc')).toEqual(['a', 'c', 'b'])
    expect(order('updated_desc')).toEqual(['a', 'c', 'b'])
  })
  it('a missing number or timestamp sorts last in both directions', () => {
    const withGap: Card[] = [...cards, { id: 'z', seq: null, sort_order: 0, created_at: null, updated_at: undefined }]
    for (const s of ['seq_asc', 'seq_desc', 'created_asc', 'created_desc', 'updated_desc']) {
      expect(order(s, withGap).at(-1)).toBe('z')
    }
  })
  it('equal timestamps fall back to the card number', () => {
    const tie: Card[] = [{ id: 'p', seq: 8, created_at: 50 }, { id: 'q', seq: 2, created_at: 50 }]
    expect(order('created_asc', tie)).toEqual(['q', 'p'])
    expect(order('created_desc', tie)).toEqual(['p', 'q'])
  })
  it('every non-manual sort the dropdown offers is a known sort, and vice versa', () => {
    const offered = [...INDEX_HTML.matchAll(/<select id="kanbanSortBy"[\s\S]*?<\/select>/g)][0][0]
    const values = [...offered.matchAll(/<option value="([^"]+)"/g)].map((m) => m[1])
    expect(values[0]).toBe('manual')
    expect(values.slice(1)).toEqual([...api.sorts])
  })
  it('the default is manual (drag order), and the dropdown preselects nothing else', () => {
    expect(setup().api.getSort()).toBe('manual')
    const select = [...INDEX_HTML.matchAll(/<select id="kanbanSortBy"[\s\S]*?<\/select>/g)][0][0]
    expect(select).not.toContain(' selected')
  })
  it('priority_due goes through kanbanPriorityDueCompare', () => {
    api.setSort('priority_due')
    expect(api.sorter()).toBe(api.priorityDue)
  })
})

describe('kanbanPriorityDueCompare', () => {
  const { api } = setup()
  const order = (list: Card[]) => list.slice().sort(api.priorityDue).map((x) => x.id)
  const DAY = 86400

  it('orders by priority urgent > high > normal > low', () => {
    expect(order([
      { id: 'l', priority: 'low', sort_order: 0 },
      { id: 'n', priority: 'normal', sort_order: 1 },
      { id: 'u', priority: 'urgent', sort_order: 2 },
      { id: 'h', priority: 'high', sort_order: 3 },
    ])).toEqual(['u', 'h', 'n', 'l'])
  })
  it('a missing or unknown priority counts as normal', () => {
    expect(order([
      { id: 'low', priority: 'low' },
      { id: 'none', sort_order: 1 },
      { id: 'high', priority: 'high' },
      { id: 'odd', priority: 'whatever', sort_order: 2 },
      { id: 'n', priority: 'normal', sort_order: 0 },
    ])).toEqual(['high', 'n', 'none', 'odd', 'low'])
  })
  it('inside one priority the nearest due date comes first, undated cards after the dated ones', () => {
    expect(order([
      { id: 'nodue', priority: 'high', sort_order: 0 },
      { id: 'later', priority: 'high', due_date: 1_800_000_000 + 5 * DAY, sort_order: 1 },
      { id: 'soon', priority: 'high', due_date: 1_800_000_000, sort_order: 2 },
      { id: 'nulldue', priority: 'high', due_date: null, sort_order: -1 },
    ])).toEqual(['soon', 'later', 'nulldue', 'nodue'])
  })
  it('priority beats due date: an undated urgent card is above a dated normal one', () => {
    expect(order([
      { id: 'normal-dated', priority: 'normal', due_date: 1_800_000_000 },
      { id: 'urgent-undated', priority: 'urgent' },
    ])).toEqual(['urgent-undated', 'normal-dated'])
  })
  it('same priority and due date fall back to sort_order (the drag order)', () => {
    expect(order([
      { id: 'b', priority: 'normal', due_date: 1_800_000_000, sort_order: 2.5 },
      { id: 'a', priority: 'normal', due_date: 1_800_000_000, sort_order: 1 },
      { id: 'c', priority: 'normal', sort_order: 9 },
      { id: 'd', priority: 'normal', sort_order: 3 },
    ])).toEqual(['a', 'b', 'd', 'c'])
  })
  it('a non-numeric due_date is treated as no due date, not as NaN', () => {
    expect(order([
      { id: 'bad', priority: 'normal', due_date: 'garbage', sort_order: 0 },
      { id: 'ok', priority: 'normal', due_date: 1_800_000_000, sort_order: 1 },
    ])).toEqual(['ok', 'bad'])
  })
})

describe('kanbanDueState / kanbanDueLabel', () => {
  const { api } = setup()
  // Due dates are stored as UTC midnight of the picked day (epoch seconds).
  const day = (iso: string) => Date.parse(iso + 'T00:00:00Z') / 1000
  // "now" at local noon, so the local calendar day is unambiguous in any TZ.
  const now = new Date(2026, 11, 5, 12, 0, 0).getTime()

  it('formats the picked day as month.day.', () => {
    expect(api.dueLabel(day('2026-12-15'))).toBe('12.15.')
    expect(api.dueLabel(day('2027-01-03'))).toBe('01.03.')
  })
  it('before today is overdue, today and tomorrow are soon, later is normal', () => {
    expect(api.dueState(day('2026-12-04'), 'planned', now)).toBe('overdue')
    expect(api.dueState(day('2026-12-05'), 'planned', now)).toBe('soon')
    expect(api.dueState(day('2026-12-06'), 'in_progress', now)).toBe('soon')
    expect(api.dueState(day('2026-12-07'), 'planned', now)).toBe('normal')
  })
  it('a done card is never overdue or soon', () => {
    expect(api.dueState(day('2026-11-01'), 'done', now)).toBe('normal')
    expect(api.dueState(day('2026-12-05'), 'done', now)).toBe('normal')
  })
  it('no due date gives null', () => {
    expect(api.dueState(null, 'planned', now)).toBeNull()
    expect(api.dueState(undefined, 'planned', now)).toBeNull()
    expect(api.dueState(0, 'planned', now)).toBeNull()
  })
})

describe('kanbanDueDay with an offset-stored due date', () => {
  const { api } = setup()
  const pad = (x: number) => String(x).padStart(2, '0')
  const localDay = (ms: number) => {
    const d = new Date(ms)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }

  it('a UTC-midnight value keeps its UTC day (the date-picker path)', () => {
    expect(api.dueDay(Date.parse('2026-12-15T00:00:00Z') / 1000)).toBe('2026-12-15')
  })
  it('a non-midnight instant uses the local calendar day, not the UTC one', () => {
    // "2026-12-15T00:00:00+01:00" is stored as 2026-12-14T23:00Z.
    const ms = Date.parse('2026-12-15T00:00:00+01:00')
    expect(api.dueDay(ms / 1000)).toBe(localDay(ms))
    // In a UTC+1 viewer this is the 15th, which the old UTC-day code showed as the 14th.
    if (new Date(ms).getTimezoneOffset() === -60) expect(api.dueDay(ms / 1000)).toBe('2026-12-15')
  })
})

describe('kanbanDropSortOrder (priority_due)', () => {
  const { api } = setup()
  const cards: Card[] = [
    { id: 'A', priority: 'high', due_date: null, sort_order: 5 },
    { id: 'B', priority: 'high', due_date: null, sort_order: 10 },
    { id: 'C', priority: 'normal', due_date: null, sort_order: 1 },
    { id: 'D', priority: 'high', due_date: null, sort_order: 10 },
    { id: 'E', priority: 'low', due_date: null, sort_order: 3 },
  ]

  it('ignores a neighbour from another bucket, so the drop is not a no-op', () => {
    api.setSort('priority_due'); api.setCards(cards)
    // A dropped between B (same bucket) and C (normal): goes after B, not to 5.5.
    expect(api.dropSortOrder('B', 'C', 99, 'A')).toBe(11)
  })
  it('averages two same-bucket neighbours', () => {
    api.setSort('priority_due'); api.setCards([...cards.slice(0, 3), { id: 'F', priority: 'high', due_date: null, sort_order: 20 }])
    expect(api.dropSortOrder('B', 'F', 99, 'A')).toBe(15)
  })
  it('equal same-bucket neighbours still move the card (just after them)', () => {
    api.setSort('priority_due'); api.setCards(cards)
    expect(api.dropSortOrder('B', 'D', 99, 'A')).toBe(10.5)
  })
  it('between two foreign cards the card keeps its own sort_order', () => {
    api.setSort('priority_due'); api.setCards(cards)
    expect(api.dropSortOrder('C', 'E', 99, 'A')).toBe(5)
  })
  it('manual sort keeps the historical DOM index', () => {
    api.setSort('manual'); api.setCards(cards)
    expect(api.dropSortOrder('B', 'C', 7, 'A')).toBe(7)
  })
})

describe('renderKanbanSearchHint', () => {
  it('is empty without a query', () => {
    const { api, hint } = setup()
    api.setQuery('')
    api.hint()
    expect(hint.textContent).toBe('')
  })
  it('says how many matched, and how many of those sit in hidden columns', () => {
    const { api, hint } = setup()
    api.setCards([
      { seq: 1, title: 'fix login', status: 'planned' },
      { seq: 2, title: 'fix logout', status: 'done' },
      { seq: 3, title: 'other', status: 'planned' },
    ])
    api.setQuery('fix')
    api.hint()
    expect(hint.textContent).toBe('kanban.filter.search_hits {"n":2}')
    api.hide('done')
    api.hint()
    expect(hint.textContent).toBe('kanban.filter.search_some_hidden {"n":2,"h":1}')
    api.hide('planned')
    api.hint()
    expect(hint.textContent).toBe('kanban.filter.search_all_hidden {"n":2}')
    api.setQuery('#77')
    api.hint()
    expect(hint.textContent).toBe('kanban.filter.search_none')
  })
  it('does not count an ongoing card as hidden: it stays visible in the strip', () => {
    const { api, hint } = setup()
    api.setCards([
      { seq: 1, title: 'weekly check', status: 'in_progress', labels: [{ name: 'Folyamatos' }] },
      { seq: 2, title: 'weekly report', status: 'in_progress' },
    ])
    api.hide('in_progress')
    api.setQuery('weekly check')
    api.hint()
    expect(hint.textContent).toBe('kanban.filter.search_hits {"n":1}')
    api.setQuery('weekly')
    api.hint()
    expect(hint.textContent).toBe('kanban.filter.search_some_hidden {"n":2,"h":1}')
  })
})

describe('kanbanStoredSort (the remembered choice, legacy key)', () => {
  const { api } = setup()
  it('a stored manual stays manual: an update never re-sorts an existing board', () => {
    expect(api.storedSort('manual')).toBe('manual')
  })
  it('priority_due and the other sorts are restored once picked', () => {
    for (const s of ['priority_due', 'seq_asc', 'seq_desc', 'created_asc', 'created_desc', 'updated_desc']) {
      expect(api.storedSort(s)).toBe(s)
    }
  })
  it('nothing or garbage stored keeps the default', () => {
    expect(api.storedSort(null)).toBeNull()
    expect(api.storedSort('bogus')).toBeNull()
    expect(api.storedSort('')).toBeNull()
  })
  it('the board reads and writes the same, pre-existing key (no .v2 key that would drop a stored manual)', () => {
    expect(APP_JS).toContain("kanbanStoredSort(localStorage.getItem('marveen.kanbanSortBy'))")
    expect(APP_JS).toContain("localStorage.setItem('marveen.kanbanSortBy', kanbanSortBy)")
    expect(APP_JS).not.toContain('marveen.kanbanSortBy.v2')
  })
})

describe('kanbanDropLeavesBucket (priority_due)', () => {
  const { api } = setup()
  const cards: Card[] = [
    { id: 'U', priority: 'urgent', due_date: null, sort_order: 1 },
    { id: 'H1', priority: 'high', due_date: null, sort_order: 1 },
    { id: 'H2', priority: 'high', due_date: null, sort_order: 2 },
    { id: 'L', priority: 'low', due_date: null, sort_order: 1 },
  ]
  it('a drop inside the own group does not leave it', () => {
    api.setSort('priority_due'); api.setCards(cards)
    expect(api.dropLeavesBucket('H2', undefined, 'H1')).toBe(false)
    expect(api.dropLeavesBucket('U', 'H2', 'H1')).toBe(false)
  })
  it('dropped below a lower group or above a higher one: it leaves (and snaps back)', () => {
    api.setSort('priority_due'); api.setCards(cards)
    expect(api.dropLeavesBucket('L', undefined, 'H1')).toBe(true)
    expect(api.dropLeavesBucket(undefined, 'U', 'H1')).toBe(true)
  })
  it('never under manual sort', () => {
    api.setSort('manual'); api.setCards(cards)
    expect(api.dropLeavesBucket('L', undefined, 'H1')).toBe(false)
  })
})

describe('wiring', () => {
  it('the search narrows the same base filter the board and the chip counts use', () => {
    const fn = slice(APP_JS, 'function kanbanCardMatchesBaseFilters(card) {', '\n}\n')
    expect(fn).toContain('if (!kanbanCardMatchesSearch(card)) return false')
  })
  it('every column sort goes through the sorter, flat board and swimlanes alike', () => {
    expect(APP_JS).not.toContain('.sort((a, b) => a.sort_order - b.sort_order)')
    const board = slice(APP_JS, 'function renderKanban()', '\nfunction kanbanSwimlaneMeta(')
    const lanes = slice(APP_JS, 'function renderSwimlaneBoard(', '\n// Map column status keys')
    expect(board.split('.sort(kanbanCardSorter())').length - 1).toBe(2)
    expect(lanes.split('.sort(kanbanCardSorter())').length - 1).toBe(2)
    expect(board).toContain('renderKanbanSearchHint()')
  })
  it('cards are draggable only in manual and priority_due order, on mouse and on touch', () => {
    expect(APP_JS).toContain('el.draggable = kanbanSortAllowsDrag()')
    const { api } = setup()
    for (const s of ['manual', 'priority_due']) { api.setSort(s); expect(api.allowsDrag()).toBe(true) }
    for (const s of ['seq_asc', 'seq_desc', 'created_asc', 'created_desc', 'updated_desc']) { api.setSort(s); expect(api.allowsDrag()).toBe(false) }
    const touch = slice(APP_JS, 'function wireKanbanCardTouchDnD(el, card) {', 'const p = e.touches[0]')
    expect(touch).toContain('if (!el.draggable) return')
  })
  it('index.html carries the toolbar elements', () => {
    for (const id of ['kanbanSearch', 'kanbanSearchHint', 'kanbanSortBy']) {
      expect(INDEX_HTML).toContain(`id="${id}"`)
    }
  })
  it('both languages define every key the toolbar and the hint use', () => {
    const used = new Set([
      ...[...INDEX_HTML.matchAll(/data-i18n(?:-placeholder)?="(kanban\.filter\.(?:search|sort)_[a-z_]+)"/g)].map((m) => m[1]),
      ...[...APP_JS.matchAll(/t\('(kanban\.filter\.search_[a-z_]+)'/g)].map((m) => m[1]),
    ])
    expect(used.size).toBe(14)
    for (const [lang, src] of Object.entries(LANG)) {
      for (const key of used) expect(src, `${lang}: ${key}`).toContain(`'${key}':`)
    }
  })
})
