// The week view read the hour and the minute with parseInt: "*/30 7-21 * * *" showed up as NaN:NaN, and
// "0 9,18 * * *" only at 09:00.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const fn = (name: string) => {
  const start = src.indexOf(`function ${name}(`)
  return src.slice(start, src.indexOf('\n}\n', start) + 2)
}
const ctx = vm.createContext({ t: (key: string, v?: { n?: string }) => (v?.n ? `${key} ${v.n}` : key) })
vm.runInContext(['cronFieldValues', 'describeCron', 'cronToHours', 'weekViewRuns', 'weekViewListTime'].map(fn).join(''), ctx)
const runs = (cron: string): string[] | null => {
  const r = vm.runInContext('weekViewRuns(c)', Object.assign(ctx, { c: cron })) as { h: number; m: number }[] | null
  return r && Array.from(r, ({ h, m }) => `${h}:${m}`)
}

describe('weekViewRuns', () => {
  it.each([
    ['30 7 * * *', ['7:30']],
    ['0 8 * * 1', ['8:0']],
    ['0 9,18 * * *', ['9:0', '18:0']],
    ['0,30 8 * * *', ['8:0', '8:30']],
    ['*/30 8 * * *', ['8:0', '8:30']],
    ['0-2 8 * * *', ['8:0', '8:1', '8:2']],
    ['0 8-20/6 * * *', ['8:0', '14:0', '20:0']],
  ])('%s gets a card for every run', (cron, expected) => {
    expect(runs(cron)).toEqual(expected)
  })

  it.each(['*/30 7-21 * * *', '*/10 * * * *', '5 * * * *', '0-10 8 * * *', '0 9-22 * * *', '0 8-20/2 * * *'])(
    '%s goes to the list, not to the time axis',
    (cron) => {
      expect(runs(cron)).toBeNull()
    },
  )
})

describe('weekViewListTime', () => {
  it.each(['0 9-22 * * *', '*/30 7-21 * * *', '0-10 8 * * *', '0 8,10,12,14,16 * * *', '*/10 */2 * * *', '0 8-20/2 * * *'])(
    '%s is shown as the cron itself',
    (cron) => {
      expect(vm.runInContext('weekViewListTime(c)', Object.assign(ctx, { c: cron }))).toBe(cron)
    },
  )

  it.each([
    ['*/30 * * * *', 'tasks.cron.every_n_min 30'],
    ['0 */2 * * *', 'tasks.cron.every_n_hour 2'],
    ['0 * * * *', 'tasks.cron.every_hour'],
  ])('%s keeps its description', (cron, expected) => {
    expect(vm.runInContext('weekViewListTime(c)', Object.assign(ctx, { c: cron }))).toBe(expected)
  })
})

describe('cronToHours', () => {
  it('keeps the range of a stepped range', () => {
    expect(Array.from(vm.runInContext('cronToHours(c)', Object.assign(ctx, { c: '0 8-20/6 * * *' })) as number[])).toEqual([8, 14, 20])
  })
})
