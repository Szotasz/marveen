import { describe, it, expect, beforeAll } from 'vitest'
import {
  initDatabase, appendDailyLog, getDailyLog, getDailyLogDates,
  validateDailyLogDate, dailyLogToday,
} from '../db.js'

// POST /api/daily-log accepted only `content` and always stamped the current
// day. A backfill for a past day therefore returned {"ok":true} and filed the
// entry under today -- and every later "is this day's log missing?" check still
// reported the day as empty. The content existed; the measurement looked
// somewhere else.
//
// These tests pin the two halves of the fix: a valid past date is honoured, and
// an unusable one FAILS instead of silently falling back to today. The silent
// fallback is the whole defect, so it must not survive as an error path.

beforeAll(() => { initDatabase(':memory:') })

describe('daily-log backfill date', () => {
  it('stores an entry under the given past date, not today', () => {
    appendDailyLog('orin', 'tegnapi bejegyzes', { date: '2026-08-23' })
    expect(getDailyLog('orin', '2026-08-23').map((r) => r.content)).toEqual(['tegnapi bejegyzes'])
    // The regression: it must NOT have landed on today.
    expect(getDailyLog('orin', dailyLogToday())).toEqual([])
  })

  it('still defaults to today when no date is given', () => {
    appendDailyLog('dex', 'mai bejegyzes')
    expect(getDailyLog('dex', dailyLogToday()).map((r) => r.content)).toEqual(['mai bejegyzes'])
  })

  it('keeps the log append-only within a day', () => {
    appendDailyLog('rex', 'elso', { date: '2026-08-20' })
    appendDailyLog('rex', 'masodik', { date: '2026-08-20' })
    expect(getDailyLog('rex', '2026-08-20').map((r) => r.content)).toEqual(['elso', 'masodik'])
  })

  it('a backfilled day shows up in the date list -- what the missing-log check reads', () => {
    appendDailyLog('lex', 'regi nap', { date: '2026-08-18' })
    expect(getDailyLogDates('lex')).toContain('2026-08-18')
  })

  // --- validation: the failure must be loud ---
  it('accepts a well-formed past date', () => {
    expect(validateDailyLogDate('2026-08-23')).toEqual({ date: '2026-08-23' })
  })

  it('accepts today', () => {
    expect(validateDailyLogDate(dailyLogToday())).toEqual({ date: dailyLogToday() })
  })

  it('rejects a malformed date instead of defaulting to today', () => {
    for (const bad of ['23-08-2026', '2026/08/23', 'tegnap', '', '2026-8-3']) {
      const got = validateDailyLogDate(bad)
      expect('error' in got, `nem utasitotta el: ${JSON.stringify(bad)}`).toBe(true)
    }
  })

  it('rejects a date that never existed', () => {
    // Well-formed but not real: Date would normalise it to 2026-03-03.
    const got = validateDailyLogDate('2026-02-31')
    expect('error' in got).toBe(true)
  })

  it('rejects a future date', () => {
    const got = validateDailyLogDate('2099-01-01')
    expect('error' in got).toBe(true)
    expect('error' in got && got.error).toContain('future')
  })
})
