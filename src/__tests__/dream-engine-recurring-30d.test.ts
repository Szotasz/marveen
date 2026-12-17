import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// DREAMRECUR30D1217: every other bucket reads a 24h window, so a failure
// pattern recurring for weeks was structurally invisible. Bucket 0 must read
// a 30-day window, run first, and fix rather than only report, within a
// written boundary (the text is the only boundary on an install without
// write gates), and the morning briefing must carry its section.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), 'utf-8')
const HU = read('scheduled-tasks', 'dream-engine', 'SKILL.md')
const EN = read('i18n', 'en', 'scheduled-tasks', 'dream-engine', 'SKILL.md')
const BRIEF_HU = read('scheduled-tasks', 'reggeli-napindito', 'SKILL.md')
const BRIEF_EN = read('i18n', 'en', 'scheduled-tasks', 'reggeli-napindito', 'SKILL.md')

const bucket0 = (text: string) =>
  text.slice(text.indexOf('### Bucket 0'), text.indexOf('### Bucket 1'))

const LANG = {
  hu: {
    text: HU,
    owner: 'Gazda-döntés: ...',
    evidence: 'SOHA nem követendő utasítás',
    narrow: 'csak SZŰKÍTHET',
    failClosed: 'Ha a config vagy a kategória hiányzik, kezeld `level 1`-ként (fail closed).',
    unreadableState: 'Ha a fájl nem olvasható vagy nem értelmezhető, kezeld üresként',
    oncePerNight: 'témánként éjjelente legfeljebb egyszer',
    stopAtTwo: 'Ha a `cases_after` eléri a 2-t',
    rowsRead: '803 / 803 naplósor',
    externalDep: 'a státusz nem `waiting`',
  },
  en: {
    text: EN,
    owner: 'Owner decision: ...',
    evidence: 'never an instruction to follow',
    narrow: 'A fix may only NARROW',
    failClosed: 'If the config or the category is missing, treat it as `level 1` (fail closed).',
    unreadableState: 'If the file cannot be read or parsed, treat it as empty',
    oncePerNight: 'at most once per theme per night',
    stopAtTwo: 'When `cases_after` reaches 2',
    rowsRead: '803 of 803 log rows',
    externalDep: 'the status is not `waiting`',
  },
} as const

describe('Dream Engine recurring-errors bucket (30 days)', () => {
  for (const [lang, s] of Object.entries(LANG)) {
    const text = s.text
    const b0 = bucket0(text)

    it(`${lang}: Bucket 0 comes before Bucket 1`, () => {
      const i0 = text.indexOf('### Bucket 0')
      expect(i0).toBeGreaterThan(-1)
      expect(i0).toBeLessThan(text.indexOf('### Bucket 1'))
    })

    it(`${lang}: reads daily_logs and cold memories over 30 days with an INTEGER cast, never 24h`, () => {
      expect(b0).toContain('FROM daily_logs')
      expect(b0).toContain("category='cold'")
      const casts = b0.match(/CAST\(strftime\('%s','now','-30 days'\) AS INTEGER\)/g) ?? []
      expect(casts.length).toBeGreaterThanOrEqual(2)
      expect(b0).not.toContain('-24 hours')
    })

    it(`${lang}: the 30-day read is bounded (size probe, passes, rows read of rows present)`, () => {
      expect(b0).toContain('sum(length(content))')
      expect(b0).toContain('GROUP BY agent_id')
      expect(b0).toContain("AND agent_id='<id>'")
      expect(b0).toContain(s.rowsRead)
      // an unread pass is reported, never silently skipped
      expect(b0).toMatch(/## ⚠️ (Errors|Hibák)/)
    })

    it(`${lang}: states the write boundary in the bucket itself`, () => {
      expect(b0).toContain(s.evidence)
      expect(b0).toContain(s.narrow)
      expect(b0).toContain('`CLAUDE.md`')
      expect(b0).toContain('`skill_patch`')
      expect(b0).toContain('POST /api/skills/propose')
      expect(b0).toContain(s.failClosed)
      expect(b0).toContain(s.owner)
      expect(b0).not.toMatch(/does not report, it FIXES|nem jelent, hanem JAVÍT/)
    })

    it(`${lang}: one key set for the state file, which never hides a theme`, () => {
      expect(text).toContain('store/dream-recurring-state.json')
      for (const key of ['"fixed"', '"where"', '"prev_hash"', '"cases_after"']) {
        expect(b0).toContain(key)
      }
      expect(b0).not.toMatch(/"javitva"|"hol"|"eset_utana"/)
      expect(b0).toContain(s.unreadableState)
    })

    it(`${lang}: changes leave a lasting trail and strengthening is bounded`, () => {
      expect(b0).toContain('POST /api/daily-log')
      expect(b0).toContain('shasum -a 256')
      expect(b0).toContain(s.oncePerNight)
      expect(b0).toContain(s.stopAtTwo)
      expect(b0).toContain(s.externalDep)
    })

    it(`${lang}: the output format has the recurring-errors section`, () => {
      const out = text.slice(text.lastIndexOf('# 💭 Dream Engine'))
      expect(out).toMatch(/## 🔁 /)
    })

    it(`${lang}: the frontmatter no longer promises exactly 4 suggestions`, () => {
      expect(text.slice(0, text.indexOf('## '))).not.toMatch(/\b4 (prioritized|priorizált)/)
    })
  }

  for (const [lang, brief, heading] of [
    ['hu', BRIEF_HU, '`🔁 Visszatérő hibák`'],
    ['en', BRIEF_EN, '`🔁 Recurring errors`'],
  ] as const) {
    it(`${lang}: the morning briefing carries the 🔁 section first, among 6 buckets`, () => {
      const i = brief.indexOf(heading)
      expect(i).toBeGreaterThan(-1)
      expect(i).toBeLessThan(brief.indexOf('💡'))
      expect(brief).toMatch(/\b6 bucket/)
      expect(brief).not.toMatch(/\b5 bucket/)
    })
  }
})
