// QUOTAMAXAGE1229 (kanban 1c348e34): QUOTA_MAX_AGE_SEC has the same ceiling in the dashboard and in the monitor.
//
// The knob says how old a quota reading may be and still count as fresh. The monitor had a ceiling of seven days, which
// let the likeliest typo through (216000, one zero too many on 21600), and the dashboard had none: a days-old reading
// was drawn as a fresh, coloured strip. Pinned here: the rule itself, both dashboard readers of the knob (the overview
// strip and the system status), and the monitor's Python side over the same table, run as the real script.

import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const h = vi.hoisted(() => ({ root: '' }))
const warns = vi.hoisted(() => [] as { obj: Record<string, unknown>; msg: string }[])
vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()),
  get PROJECT_ROOT() { return h.root },
  get STORE_DIR() { return join(h.root, 'store') },
}))
vi.mock('../logger.js', async (orig) => {
  const real = (await orig<typeof import('../logger.js')>()).logger
  return { logger: new Proxy(real, { get: (t, k) => (k === 'warn' ? (obj: Record<string, unknown>, msg: string) => { warns.push({ obj, msg }) } : Reflect.get(t, k)) }) }
})

h.root = mkdtempSync(join(tmpdir(), 'quota-ceiling-'))
mkdirSync(join(h.root, 'store'), { recursive: true })
const QUOTA_FILE = join(h.root, 'store', '.claude-rate-limits.json')
const { DEFAULT_MAX_AGE_SEC, MAX_AGE_CEILING_SEC, quotaMaxAgeSec } = await import('../web/quota.js')
const { readFleetQuota } = await import('../web/routes/overview.js')
const { liveBlockSpecs } = await import('../web/system-status.js')

const NOW = Math.floor(Date.now() / 1000)
/** A reading of the given age whose windows are still open: only its age can make it unusable. */
const writeReading = (ageSec: number) => writeFileSync(QUOTA_FILE, JSON.stringify({
  written_at: NOW - ageSec,
  rate_limits: {
    five_hour: { used_percentage: 10, resets_at: NOW + 3600 },
    seven_day: { used_percentage: 20, resets_at: NOW + 3 * 86400 },
  },
}))

// raw value -> the age limit in force. `refused` rows must say so in the log.
const TABLE: Array<{ raw: string; sec: number; refused: boolean; why: string }> = [
  { raw: '', sec: 21600, refused: false, why: 'empty: the default' },
  { raw: '   ', sec: 21600, refused: false, why: 'blanks: the default' },
  { raw: '7200', sec: 7200, refused: false, why: 'a smaller value counts' },
  { raw: ' 43200 ', sec: 43200, refused: false, why: 'a larger value under the ceiling counts' },
  { raw: '86400', sec: 86400, refused: false, why: 'the ceiling itself counts' },
  { raw: '86401', sec: 21600, refused: true, why: 'one second above the ceiling' },
  { raw: '216000', sec: 21600, refused: true, why: 'one zero too many on the default' },
  { raw: '604800', sec: 21600, refused: true, why: 'the monitor\'s old ceiling' },
  { raw: 'abc', sec: 21600, refused: true, why: 'not a number' },
  { raw: '6h', sec: 21600, refused: true, why: 'a number with a unit' },
  { raw: '3600.5', sec: 21600, refused: true, why: 'not a whole number' },
  { raw: '1e4', sec: 21600, refused: true, why: 'an exponent' },
  { raw: '0', sec: 21600, refused: true, why: 'zero' },
  { raw: '-21600', sec: 21600, refused: true, why: 'negative' },
  // Spellings that Python's int() / strip() and JavaScript's Number() / trim() read differently.
  { raw: '+7200', sec: 7200, refused: false, why: 'a plus sign' },
  { raw: '007200', sec: 7200, refused: false, why: 'leading zeros' },
  { raw: '\t7200\r\n', sec: 7200, refused: false, why: 'ASCII blanks around it' },
  { raw: '\v\f', sec: 21600, refused: false, why: 'only ASCII blanks: the default' },
  { raw: '86_400', sec: 21600, refused: true, why: 'an underscore' },
  { raw: '7_200', sec: 21600, refused: true, why: 'an underscore, under the default' },
  { raw: '\uff17\uff12\uff10\uff10', sec: 21600, refused: true, why: 'full-width digits' },
  { raw: '\u0667\u0662\u0660\u0660', sec: 21600, refused: true, why: 'Arabic-Indic digits' },
  { raw: '\u00a07200', sec: 21600, refused: true, why: 'a no-break space' },
  { raw: '\u00a0', sec: 21600, refused: true, why: 'only a no-break space' },
  { raw: '\ufeff7200', sec: 21600, refused: true, why: 'a byte order mark, blank to trim() only' },
  { raw: '\x1c7200', sec: 21600, refused: true, why: 'a file separator, blank to strip() only' },
  { raw: '0x1c20', sec: 21600, refused: true, why: 'hexadecimal' },
  { raw: '+ 7200', sec: 21600, refused: true, why: 'a blank after the sign' },
  { raw: '+', sec: 21600, refused: true, why: 'a sign alone' },
  { raw: '7200\n7200', sec: 21600, refused: true, why: 'two lines' },
  { raw: '9'.repeat(400), sec: 21600, refused: true, why: 'too large for a JavaScript number' },
]

beforeEach(() => { warns.length = 0 })
afterEach(() => { vi.unstubAllEnvs() })
afterAll(() => { rmSync(h.root, { recursive: true, force: true }) })

describe('quotaMaxAgeSec', () => {
  it('unset is the default, without a word', () => {
    vi.stubEnv('QUOTA_MAX_AGE_SEC', undefined)
    expect(quotaMaxAgeSec()).toBe(DEFAULT_MAX_AGE_SEC)
    expect(warns).toEqual([])
  })

  it.each(TABLE)('$sec: $why', ({ raw, sec, refused }) => {
    expect(quotaMaxAgeSec(raw)).toBe(sec)
    expect(warns.length).toBe(refused ? 1 : 0)
    if (refused) expect(warns[0].obj).toEqual({ value: raw, ceilingSec: MAX_AGE_CEILING_SEC, usedSec: DEFAULT_MAX_AGE_SEC })
  })

  it('a refused value is reported once, not on every poll', () => {
    for (let i = 0; i < 5; i++) quotaMaxAgeSec('999999')
    expect(warns.length).toBe(1)
  })
})

describe('the dashboard readers of the knob', () => {
  const weekly = () => {
    const row = liveBlockSpecs(NOW * 1000).find((b) => b.title === 'KERET')!.rows.find((r) => r.label === 'Heti')!
    const m = row.collect() as { fact: { code: string } }
    return m.fact.code
  }

  it.each(['216000', '604800', '216000000'])('QUOTA_MAX_AGE_SEC=%s: a two-day-old reading is stale on both surfaces', (raw) => {
    vi.stubEnv('QUOTA_MAX_AGE_SEC', raw)
    writeReading(2 * 86400)
    expect(readFleetQuota(NOW).status).toBe('stale')
    expect(weekly()).toBe('quota_stale')
  })

  it('an accepted value is the one in force on both surfaces (positive control)', () => {
    vi.stubEnv('QUOTA_MAX_AGE_SEC', '43200')
    writeReading(40000)
    expect(readFleetQuota(NOW)).toMatchObject({ status: 'ok', maxAgeSec: 43200 })
    expect(weekly()).toBe('quota')
    writeReading(44000)
    expect(readFleetQuota(NOW).status).toBe('stale')
    expect(weekly()).toBe('quota_stale')
  })
})

describe('the monitor side, scripts/lib/quota-check.py, over the same table', () => {
  /** The real script on a reading of the given age: whether it called it stale, and what it said on stderr. */
  const check = (raw: string, ageSec: number) => {
    writeFileSync(QUOTA_FILE, JSON.stringify({ written_at: Math.floor(Date.now() / 1000) - ageSec, rate_limits: {} }))
    const r = spawnSync('python3', [join(REPO, 'scripts/lib/quota-check.py')], {
      encoding: 'utf-8', env: { ...process.env, QUOTA_FILE, QUOTA_WARN_PCT: '90', QUOTA_MAX_AGE_SEC: raw },
    })
    expect(r.status).toBe(0)
    return { stale: r.stdout.startsWith('STALE'), note: r.stderr }
  }

  // Two readings per value, 30 seconds on either side of the expected limit: the limit in force is the expected one.
  it.each(TABLE)('$sec: $why', ({ raw, sec, refused }) => {
    const young = check(raw, sec - 30)
    const old = check(raw, sec + 30)
    expect({ young: young.stale, old: old.stale }).toEqual({ young: false, old: true })
    expect(young.note !== '').toBe(refused)
  })

  it('more digits than int() converts: refused with the note, no traceback', () => {
    const r = check('9'.repeat(5000), DEFAULT_MAX_AGE_SEC + 30)
    expect(r.stale).toBe(true)
    expect(r.note).toContain('nem szam')
    expect(r.note).not.toContain('Traceback')
    expect(quotaMaxAgeSec('9'.repeat(5000))).toBe(DEFAULT_MAX_AGE_SEC)
  })
})
