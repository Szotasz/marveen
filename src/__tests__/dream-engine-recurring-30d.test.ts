import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// DREAMRECUR30D1217: every other bucket reads a 24h window, so a failure
// pattern recurring for weeks was structurally invisible. Bucket 0 must read
// a 30-day window, run first, and fix rather than only report.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const HU = readFileSync(join(ROOT, 'scheduled-tasks', 'dream-engine', 'SKILL.md'), 'utf-8')
const EN = readFileSync(
  join(ROOT, 'i18n', 'en', 'scheduled-tasks', 'dream-engine', 'SKILL.md'),
  'utf-8',
)

describe('Dream Engine recurring-errors bucket (30 days)', () => {
  for (const [lang, text] of [['hu', HU], ['en', EN]] as const) {
    it(`${lang}: Bucket 0 comes before Bucket 1`, () => {
      const b0 = text.indexOf('### Bucket 0')
      const b1 = text.indexOf('### Bucket 1')
      expect(b0).toBeGreaterThan(-1)
      expect(b0).toBeLessThan(b1)
    })

    it(`${lang}: reads daily_logs and cold memories over 30 days with an INTEGER cast`, () => {
      const bucket0 = text.slice(text.indexOf('### Bucket 0'), text.indexOf('### Bucket 1'))
      expect(bucket0).toContain('FROM daily_logs')
      expect(bucket0).toContain("category='cold'")
      expect(bucket0.match(/CAST\(strftime\('%s','now','-30 days'\) AS INTEGER\)/g)?.length).toBe(2)
      expect(bucket0).not.toContain('-24 hours')
    })

    it(`${lang}: keeps state so the same theme is not fixed twice`, () => {
      expect(text).toContain('store/dream-recurring-state.json')
    })

    it(`${lang}: the output format has the recurring-errors section`, () => {
      const out = text.slice(text.lastIndexOf('# 💭 Dream Engine'))
      expect(out).toMatch(/## 🔁 /)
    })
  }
})
