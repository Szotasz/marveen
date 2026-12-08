// The two kanban drop paths (mouse drag & drop on a column, touch drag release)
// run for real in a vm: the browser code has no module boundary, so the
// handlers are sliced out of web/app.js together with the sort helpers they
// call, and the DOM, the move request and the toast are stubs. Each test pins
// what a revert of the handler would change: the sort_order sent to the server
// (the neighbours' midpoint under 'priority_due', the DOM index under 'manual')
// and the "stays in its group" hint when a drop crosses a priority/due group.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const APP_JS = readFileSync(join(ROOT, 'web', 'app.js'), 'utf-8')

function slice(src: string, startMarker: string, endMarker: string): string {
  const a = src.indexOf(startMarker)
  const b = src.indexOf(endMarker, a)
  if (a < 0 || b < 0) throw new Error(`marker not found: ${startMarker}`)
  return src.slice(a, b)
}

type Card = { id: string; priority?: string; due_date?: number | null; sort_order?: number; status?: string }
type El = { dataset: Record<string, string> }

// Column 'planned', shown under priority_due as U, H1, H2, L.
const CARDS: Card[] = [
  { id: 'U', priority: 'urgent', due_date: null, sort_order: 1, status: 'planned' },
  { id: 'H1', priority: 'high', due_date: null, sort_order: 10, status: 'planned' },
  { id: 'H2', priority: 'high', due_date: null, sort_order: 20, status: 'planned' },
  { id: 'L', priority: 'low', due_date: null, sort_order: 1, status: 'planned' },
]

function setup(sort: string) {
  const moves: Array<{ id: string; status: string; sortOrder: number }> = []
  const toasts: Array<{ msg: string; kind: unknown }> = []
  let loads = 0
  const ctx: Record<string, unknown> = {
    t: (key: string) => key,
    showToast: (msg: string, kind: unknown) => { toasts.push({ msg, kind }) },
    loadKanban: () => { loads++ },
    kanbanMoveRequest: async (card: Card, status: string, sortOrder: number) => {
      moves.push({ id: card.id, status, sortOrder }); return true
    },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    CSS: { escape: (s: string) => s },
  }
  vm.createContext(ctx)
  vm.runInContext(
    'let kanbanCards = []; let kanbanHiddenColumns = new Set(); let touchDrag = null;\n' +
      slice(APP_JS, 'let kanbanSearchQuery', '// Which swimlane keys') +
      slice(APP_JS, 'const KANBAN_PRIORITY_RANK', '// Calendar day of a card due date') +
      slice(APP_JS, '// sort_order to send for a drop', 'function getDragAfterElement') +
      slice(APP_JS, 'function wireKanbanColumnDnD(col) {', 'function kanbanAskWaitReason') +
      slice(APP_JS, 'async function kanbanTouchEnd(e) {', 'function wireKanbanCardTouchDnD') +
      `globalThis.api = {
        setSort: (s) => { kanbanSortBy = s },
        setCards: (c) => { kanbanCards = c },
        setTouchDrag: (d) => { touchDrag = d },
        wireColumn: wireKanbanColumnDnD,
        touchEnd: kanbanTouchEnd,
      }`,
    ctx,
  )
  const api = ctx.api as {
    setSort: (s: string) => void
    setCards: (c: Card[]) => void
    setTouchDrag: (d: unknown) => void
    wireColumn: (col: unknown) => void
    touchEnd: (e: unknown) => Promise<void>
  }
  api.setSort(sort)
  api.setCards(CARDS.map((c) => ({ ...c })))
  const el = (id: string): El => ({ dataset: { id } })
  return { ctx, api, moves, toasts, loads: () => loads, el }
}

// Mouse: the dragover handler has already moved the dragged element into its
// drop position, so the column's DOM order at 'drop' time includes it.
async function mouseDrop(sort: string, domOrder: string[], draggedId: string) {
  const s = setup(sort)
  const handlers: Record<string, (e: unknown) => unknown> = {}
  const col = {
    dataset: { status: 'planned' },
    classList: { add() {}, remove() {} },
    addEventListener: (type: string, fn: (e: unknown) => unknown) => { handlers[type] = fn },
    querySelectorAll: () => domOrder.map(s.el),
    contains: () => true,
  }
  s.api.wireColumn(col)
  await handlers.drop({ preventDefault() {}, dataTransfer: { getData: () => draggedId } })
  return s
}

// Touch: the dragged card is excluded (.dragging) from the column list; the
// release point resolves to "insert before `beforeId`" (null = at the end).
async function touchDrop(sort: string, othersOrder: string[], draggedId: string, beforeId: string | null) {
  const s = setup(sort)
  const others = othersOrder.map(s.el)
  const col = { dataset: { status: 'planned' }, querySelectorAll: () => others }
  Object.assign(s.ctx, {
    kanbanDropTargetAt: () => null,
    kanbanColBodyAt: () => col,
    getDragAfterElement: () => (beforeId ? others.find((o) => o.dataset.id === beforeId) : null),
    endTouchDrag: () => {},
  })
  const card = CARDS.find((c) => c.id === draggedId)
  s.api.setTouchDrag({ active: true, card, el: { dataset: {} } })
  await s.api.touchEnd({ changedTouches: [{ clientX: 1, clientY: 1 }] })
  return s
}

describe('mouse drop handler (wireKanbanColumnDnD)', () => {
  it('priority_due: a drop inside the own group sends the neighbours\' midpoint, no hint', async () => {
    // H2 dragged above H1: DOM U, H2, H1, L -> between U (other group) and H1 (sort 10): 10 - 1.
    const s = await mouseDrop('priority_due', ['U', 'H2', 'H1', 'L'], 'H2')
    expect(s.moves).toEqual([{ id: 'H2', status: 'planned', sortOrder: 9 }])
    expect(s.toasts).toEqual([])
    expect(s.loads()).toBe(1)
  })
  it('priority_due: a drop below a lower group still posts, and says the card stays in its group', async () => {
    // H1 dropped at the very end, below L (low): it cannot leave the high group.
    const s = await mouseDrop('priority_due', ['U', 'H2', 'L', 'H1'], 'H1')
    expect(s.moves).toEqual([{ id: 'H1', status: 'planned', sortOrder: 10 }])
    expect(s.toasts).toEqual([{ msg: 'kanban.toast.drop_kept_in_group', kind: 'warn' }])
  })
  it('manual: the DOM index, as before, and never the group hint', async () => {
    const s = await mouseDrop('manual', ['U', 'H2', 'L', 'H1'], 'H1')
    expect(s.moves).toEqual([{ id: 'H1', status: 'planned', sortOrder: 3 }])
    expect(s.toasts).toEqual([])
  })
})

describe('touch drop handler (kanbanTouchEnd)', () => {
  it('priority_due: released above a higher group, the hint is shown', async () => {
    // H2 released before U (urgent): it stays in the high group.
    const t = await touchDrop('priority_due', ['U', 'H1', 'L'], 'H2', 'U')
    expect(t.moves).toEqual([{ id: 'H2', status: 'planned', sortOrder: 20 }])
    expect(t.toasts).toEqual([{ msg: 'kanban.toast.drop_kept_in_group', kind: 'warn' }])
  })
  it('priority_due: released inside its group sends the neighbours\' midpoint', async () => {
    // H2 released before H1, others U, H1, L: prev U (other group), next H1 (10) -> 9.
    const t = await touchDrop('priority_due', ['U', 'H1', 'L'], 'H2', 'H1')
    expect(t.moves).toEqual([{ id: 'H2', status: 'planned', sortOrder: 9 }])
    expect(t.toasts).toEqual([])
  })
  it('manual: the position among the other cards, as before, never the hint', async () => {
    const t = await touchDrop('manual', ['U', 'H1', 'L'], 'H2', 'U')
    expect(t.moves).toEqual([{ id: 'H2', status: 'planned', sortOrder: 0 }])
    expect(t.toasts).toEqual([])
  })
})
