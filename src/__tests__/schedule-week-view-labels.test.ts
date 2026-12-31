// The week view's two labels follow the page's language, and the number in the list's label counts tasks, not runs.
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const fn = (name: string) => {
  const start = src.indexOf(`function ${name}(`)
  return src.slice(start, src.indexOf('\n}\n', start) + 2)
}

let dicts: Record<string, Record<string, string>>
beforeAll(async () => {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {}
  await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
  await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
  dicts = (globalThis as unknown as { window: { _i18n: typeof dicts } }).window._i18n
})

class El {
  className = ''
  textContent = ''
  innerHTML = ''
  dataset = {}
  style = {}
  children: El[] = []
  classList = { contains: (c: string) => this.className.split(' ').includes(c) }
  appendChild(child: El) { this.children.push(child) }
  addEventListener() {}
}

/** Draws the week in this language: the elements of all seven days that have this class. */
function draw(lang: string, tasks: { name: string; schedule: string; enabled: boolean }[], cls: string): El[] {
  const grid = new El()
  const ctx = vm.createContext({
    _lang: lang,
    document: { getElementById: () => grid, createElement: () => new El() },
    escapeHtml: (s: string) => s,
    t: (key: string, v: Record<string, unknown> = {}) => dicts[lang][key].replace(/\{(\w+)\}/g, (_, k: string) => String(v[k])),
  })
  const names = ['cronFieldValues', 'describeCron', 'cronToHours', 'cronMatchesDay', 'weekViewRuns', 'weekViewListTime', 'renderWeekView']
  vm.runInContext(names.map(fn).join('\n'), ctx)
  vm.runInContext('renderWeekView(data)', Object.assign(ctx, { data: tasks }))
  return grid.children.flatMap((day) => day.children).filter((el) => el.className === cls)
}

describe('week view labels', () => {
  it.each([
    ['hu', 'Nincs feladat'],
    ['en', 'No tasks'],
  ])('%s: a day without a task says so in the page language', (lang, text) => {
    expect(draw(lang, [], 'week-day-empty').map((el) => el.textContent)).toEqual(Array(7).fill(text))
  })

  it.each([
    ['hu', 'Ezen a napon 4-nél többször futó feladatok (2)'],
    ['en', 'Tasks with more than 4 runs on this day (2)'],
  ])('%s: the list above a day counts its tasks', (lang, text) => {
    const tasks = ['*/30 7-21 * * 1', '0 9-22 * * 1'].map((schedule, i) => ({ name: `task ${i}`, schedule, enabled: true }))
    const lists = draw(lang, tasks, 'week-frequent')
    expect(lists.map((el) => el.innerHTML)).toEqual([`<summary>${text}</summary>`])
  })

  // A language switch opens the current page again, and that only loads its data.
  it.each([
    ['week', 1],
    ['list', 0],
  ])('loading the tasks while the %s view is open draws the week %i time(s)', async (view, times) => {
    const tasks = [{ name: 'task' }]
    const drawn: unknown[] = []
    const nothing = () => {}
    const ctx = vm.createContext({
      schedules: [], currentScheduleView: view, console,
      fetch: async () => ({ json: async () => tasks }),
      loadScheduleAgents: nothing, renderScheduleList: nothing, renderTimeline: nothing, loadPendingRetries: nothing,
      renderWeekView: (data: unknown) => drawn.push(data),
    })
    await vm.runInContext(`async ${fn('loadSchedules')}; loadSchedules()`, ctx)
    expect(drawn).toEqual(Array(times).fill(tasks))
  })
})
