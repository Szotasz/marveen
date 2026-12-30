// Settings -> Claude plans: each usage bar carries a thin marker for how much
// of the window has passed, so usage right of the marker reads as "spent
// faster than time". The function is evaluated from web/app.js, not a copy.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')

function extractFn(name: string): string {
  const m = new RegExp(`function ${name}\\s*\\([^)]*\\)\\s*\\{`).exec(APP)
  if (!m) throw new Error(`${name} missing from web/app.js`)
  let depth = 0
  for (let j = APP.indexOf('{', m.index); j < APP.length; j++) {
    if (APP[j] === '{') depth++
    else if (APP[j] === '}' && --depth === 0) return APP.slice(m.index, j + 1)
  }
  throw new Error(`${name}: unbalanced braces`)
}

const elapsedPct = new Function(`${extractFn('claudePlanElapsedPct')}; return claudePlanElapsedPct`)() as (
  resetsAt: unknown, windowSec: number, nowSec: number,
) => number | null

const WEEK = 7 * 86400
const FIVE_H = 5 * 3600
const RESET = 1_800_000_000

describe('claude plan time marker', () => {
  it('places the marker by elapsed time, for both window lengths', () => {
    expect(elapsedPct(RESET, WEEK, RESET - WEEK / 2)).toBe(50)
    expect(elapsedPct(RESET, WEEK, RESET - 86400)).toBeCloseTo((6 / 7) * 100, 6)
    expect(elapsedPct(RESET, FIVE_H, RESET - 3600)).toBeCloseTo(80, 6)
    expect(elapsedPct(RESET, WEEK, RESET - WEEK)).toBe(0)
  })

  it('returns null when the window cannot be placed in time', () => {
    expect(elapsedPct(undefined, WEEK, RESET)).toBeNull()
    expect(elapsedPct(NaN, WEEK, RESET)).toBeNull()
    expect(elapsedPct(RESET, WEEK, RESET)).toBeNull()
    expect(elapsedPct(RESET, WEEK, RESET + 1)).toBeNull()
    expect(elapsedPct(RESET, WEEK, RESET - WEEK - 1)).toBeNull()
  })

  it('the plan row draws the marker outside the clipped track, and only when there is a value', () => {
    const body = extractFn('renderClaudePlanUsage')
    expect(body).toMatch(/windows\.five_hour, 5 \* 3600/)
    expect(body).toMatch(/windows\.seven_day, 7 \* 86400/)
    expect(body).toMatch(/if \(elapsed !== null\) \{[\s\S]*?'\.quota-bar-col'[\s\S]*?'quota-bar-now'/)
  })
})
