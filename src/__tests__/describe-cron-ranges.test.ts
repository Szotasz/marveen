// describeCron() read the hour and the minute with parseInt, so "0,30 8-17 * * 1-5" was "weekdays 08:00".
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const src = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
const fn = (name: string) => {
  const start = src.indexOf(`function ${name}(`)
  return src.slice(start, src.indexOf('\n}\n', start) + 2)
}
const T: Record<string, string> = {
  every_n_min: 'every {n} min', every_n_hour: 'every {n} h', every_hour: 'hourly', between: '{from}-{to}',
  window: '{from}-{to} x{n}', weekdays: 'weekdays {time}', weekends: 'weekends {time}', daily: 'daily {time}',
  monthly: 'day {dom} {time}', 'dow.1': 'Mon',
}
const ctx = vm.createContext({
  t: (k: string, v: Record<string, unknown> = {}) => {
    const s = T[k.replace('tasks.cron.', '')]
    return s ? s.replace(/\{(\w+)\}/g, (_, n: string) => String(v[n])) : k
  },
})
vm.runInContext(['cronFieldValues', 'describeCron'].map(fn).join('\n'), ctx)
const run = (f: string, c: string) => vm.runInContext(`${f}(c)`, Object.assign(ctx, { c }))

describe('describeCron', () => {
  it.each([
    ['30 7 * * *', 'daily 07:30'],
    ['0 8,17 * * *', 'daily 08:00, 17:00'],
    ['0,30 8-17 * * 1-5', 'weekdays 08:00-17:30 x20'],
    ['0 8-20/2 * * *', 'daily 08:00-20:00 x7'],
    ['*/30 7-21 * * *', 'every 30 min, 07:00-21:30'],
    ['*/10 * * * *', 'every 10 min'],
    ['0 */2 * * *', 'every 2 h'],
    ['0 * * * *', 'hourly'],
    ['0 8 * * 1', 'Mon 08:00'],
    ['0 8 1 * *', 'day 1 08:00'],
    ['0 8 * * 1,3', '0 8 * * 1,3'],
    ['nonsense', 'nonsense'],
  ])('%s -> %s', (cron, text) => {
    expect(run('describeCron', cron)).toBe(text)
  })

  // The text cannot say these exactly, so the cron itself is shown.
  it.each([
    '*/30 7-21 * * 1-5', '*/30 8,20 * * *', '0 */2 * * 1-5', '0 8 1 3 *', '0 * * * 1-5', '0 * 1 * *', '0 8 1 * 1',
    '0 8 1,15 * *', '0,30 */2 * * *', '0 */5 * * *', '*/45 * * * *', '0 7,8,9,20,21 * * *',
  ])('%s stays as it is', (cron) => {
    expect(run('describeCron', cron)).toBe(cron)
  })
})
