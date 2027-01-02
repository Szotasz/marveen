import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The colleague page (docs/board-access.md, "Colleague login") filters the cards by project, by a shared label and
// by a day or week view of the due dates. The filter is a pure helper; it is lifted out of web/colleague.js and run
// here, and the page is checked for the controls that drive it.

const web = (f: string) => readFileSync(join(__dirname, '..', '..', 'web', f), 'utf-8')
const js = web('colleague.js')
const html = web('colleague.html')

function fnSource(name: string): string {
  const start = js.indexOf(`  function ${name}(`)
  expect(start, name).toBeGreaterThan(-1)
  const end = js.indexOf('\n  }\n', start)
  return js.slice(start, end + 4)
}

type Card = { project?: string | null; labels?: Array<{ id: string }>; due_date?: number | null; status?: string; assignee_name?: string | null }
type Filter = { when: string; project: string; label: string; person: string }
const cardMatches = new Function(`${fnSource('cardMatches')}\nreturn cardMatches`)() as (c: Card, f: Filter, now: number) => boolean
const cardPeople = new Function(`${fnSource('cardPeople')}\nreturn cardPeople`)() as (cards: Card[]) => string[]

// Wednesday 2026-12-16, noon local time: the week is Monday 12-14 to Sunday 12-20.
const NOW = new Date(2026, 11, 16, 12, 0, 0).getTime()
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000
const ANY: Filter = { when: 'all', project: '', label: '', person: '' }

describe('colleague page: filter', () => {
  it('no filter shows every card, with or without a due date', () => {
    expect(cardMatches({}, ANY, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2027-03-01'), status: 'planned' }, ANY, NOW)).toBe(true)
  })

  it('project and label narrow the cards; both must match', () => {
    const c: Card = { project: ' ELSYS2026/P-281 ', labels: [{ id: 'l1' }], status: 'planned' }
    expect(cardMatches(c, { ...ANY, project: 'ELSYS2026/P-281' }, NOW)).toBe(true)
    expect(cardMatches(c, { ...ANY, project: 'ELSYS2026/P-28' }, NOW)).toBe(false)
    expect(cardMatches(c, { ...ANY, label: 'l1' }, NOW)).toBe(true)
    expect(cardMatches(c, { ...ANY, label: 'l2' }, NOW)).toBe(false)
    expect(cardMatches({ status: 'planned' }, { ...ANY, label: 'l1' }, NOW)).toBe(false)
    expect(cardMatches(c, { ...ANY, project: 'ELSYS2026/P-281', label: 'l2' }, NOW)).toBe(false)
  })

  it('the day view: an open card due today or before (overdue), a done card only when due today', () => {
    const f = { ...ANY, when: 'today' }
    expect(cardMatches({ due_date: day('2026-12-16'), status: 'planned' }, f, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-01'), status: 'in_progress' }, f, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-17'), status: 'planned' }, f, NOW)).toBe(false)
    expect(cardMatches({ due_date: day('2026-12-16'), status: 'done' }, f, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-15'), status: 'done' }, f, NOW)).toBe(false)
    expect(cardMatches({ due_date: null, status: 'planned' }, f, NOW)).toBe(false)
  })

  it('the week view: Monday to Sunday of this week, an overdue open card included', () => {
    const f = { ...ANY, when: 'week' }
    expect(cardMatches({ due_date: day('2026-12-20'), status: 'planned' }, f, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-21'), status: 'planned' }, f, NOW)).toBe(false)
    expect(cardMatches({ due_date: day('2026-11-30'), status: 'waiting' }, f, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-14'), status: 'done' }, f, NOW)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-13'), status: 'done' }, f, NOW)).toBe(false)
    // On a Sunday the week is still the one that started on Monday.
    const sunday = new Date(2026, 11, 20, 23, 0, 0).getTime()
    expect(cardMatches({ due_date: day('2026-12-14'), status: 'done' }, f, sunday)).toBe(true)
    expect(cardMatches({ due_date: day('2026-12-21'), status: 'planned' }, f, sunday)).toBe(false)
  })

  it('person narrows the cards to one assignee, together with the other filters', () => {
    const c: Card = { assignee_name: 'Alice', project: 'P1', status: 'planned' }
    expect(cardMatches(c, { ...ANY, person: 'Alice' }, NOW)).toBe(true)
    expect(cardMatches(c, { ...ANY, person: 'Bob' }, NOW)).toBe(false)
    expect(cardMatches(c, { ...ANY, person: 'Alice', project: 'P2' }, NOW)).toBe(false)
    expect(cardMatches({ assignee_name: null }, { ...ANY, person: 'Alice' }, NOW)).toBe(false)
  })

  it('the person choices: each name once, sorted, and none when the cards belong to one person', () => {
    const of = (...names: Array<string | null>) => cardPeople(names.map((n) => ({ assignee_name: n })))
    expect(of('Bob', 'Alice', 'Bob', null)).toEqual(['Alice', 'Bob'])
    expect(of('Alice', 'Alice', null)).toEqual([])
    expect(of()).toEqual([])
  })

  it('the page has the filter controls and a count', () => {
    for (const id of ['cb-f-when', 'cb-f-project', 'cb-f-label', 'cb-f-person', 'cb-f-count']) expect(html).toContain(`id="${id}"`)
    for (const v of ['all', 'today', 'week']) expect(html).toMatch(new RegExp(`<option value="${v}"`))
  })
})
