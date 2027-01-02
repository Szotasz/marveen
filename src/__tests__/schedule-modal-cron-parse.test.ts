// The schedule modal loads a task's cron into its form. A list, range or step in the hour or minute used to load
// as its first number (parseInt('8,17') is 8), and Save then wrote "0 8 * * *": the 17:00 run was lost silently.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const start = src.indexOf('function parseCronToForm(cron) {')
const fnSrc = src.slice(start, src.indexOf('\n}\n', start) + 2)

const load = (cron: string) => {
  const els: Record<string, { value: string }> = { scheduleTime: { value: '' }, scheduleCustomCron: { value: '' } }
  const ctx = vm.createContext({
    scheduleFrequency: { value: '' },
    scheduleTimeGroup: { hidden: true },
    customScheduleGroup: { hidden: true },
    document: { getElementById: (id: string) => els[id] },
  })
  vm.runInContext(fnSrc, ctx)
  vm.runInContext('parseCronToForm(c)', Object.assign(ctx, { c: cron }))
  return { freq: ctx.scheduleFrequency.value, time: els.scheduleTime.value, custom: els.scheduleCustomCron.value }
}

describe('parseCronToForm', () => {
  it.each(['0 8,17 * * *', '0 8-17 * * *', '0,30 8 * * *', '5-10 9 * * *', '0 8/2 * * *', '0 8,17 * * 1-5'])(
    'keeps %s as a custom cron, not one time',
    (cron) => {
      const r = load(cron)
      expect(r.freq).toBe('custom')
      expect(r.custom).toBe(cron)
    },
  )

  it.each([
    ['30 9 * * *', 'daily', '09:30'],
    ['0 8 * * 1-5', 'weekdays', '08:00'],
    ['15 17 * * 5', 'weekly-fri', '17:15'],
  ])('%s still loads as a plain time', (cron, freq, time) => {
    expect(load(cron)).toMatchObject({ freq, time })
  })

  it('the interval presets are untouched', () => {
    expect(load('0 */2 * * *').freq).toBe('every2h')
  })
})
