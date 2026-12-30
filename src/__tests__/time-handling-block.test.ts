// SCAFFOLDTZBLOCK1206: the time section of an existing sub-agent's CLAUDE.md, brought current on start.
//
// The three conditions of the decision (Marveen 90791):
//   1. only the marked block is rewritten: text the owner or the agent wrote around it is never touched;
//   2. the old sentence ("a rendszeróra is ...") moves into the block on the first start, it does not stay beside it;
//   3. shown on hand-edited files too: what is replaced and what is left.
// A section the writer cannot name (edited by hand, another heading, none at all) is left as it is, and no block is
// appended next to it: an appended block would leave the old sentence in place, beside a rule that contradicts it.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-time-block-'))
// readEnvFile (src/env.ts) takes its folder from this at import time; AGENT_TEXT_LANG is read from that .env.
process.env.CLAUDECLAW_ENV_DIR = tmpRoot

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, PROJECT_ROOT: tmpRoot, MAIN_AGENT_ID: 'agent-a', APP_TZ: 'Europe/Budapest' }
})
vi.mock('../web/agent-config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/agent-config.js')>()
  return { ...real, agentDir: (name: string) => join(tmpRoot, 'agents', name) }
})
const writes: string[] = []
vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: (path: string, content: string) => { writes.push(path); writeFileSync(path, content, 'utf-8') },
}))

const sc = await import('../web/agent-scaffold.js')

afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

const TZ = 'Europe/Budapest'
const OLD_SENTENCE = 'a rendszeróra is'

function setLang(lang: 'hu' | 'en'): void {
  writeFileSync(join(tmpRoot, '.env'), `AGENT_TEXT_LANG=${lang}\n`, 'utf-8')
}
function claudeMd(name: string): string {
  return join(tmpRoot, 'agents', name, 'CLAUDE.md')
}
function seed(name: string, text: string): void {
  mkdirSync(join(tmpRoot, 'agents', name), { recursive: true })
  writeFileSync(claudeMd(name), text, 'utf-8')
}
const read = (name: string) => readFileSync(claudeMd(name), 'utf-8')
// The block as the writer renders it on this host, so the tests hold under any host zone.
const block = () => sc.timeHandlingBlock(TZ, Intl.DateTimeFormat().resolvedOptions().timeZone)
const count = (s: string, sub: string) => s.split(sub).length - 1
const normalize = (s: string) => sc.normalizeSectionWhitespace(s)

// The form 7 of this fleet's 16 sub-agents carried on 2026-12-06 (the #1833 template, " - " before the old sentence).
const FLEET_FORM = sc.timeSectionRetiredHu(TZ).find((f) => f.includes(') - a rendszeróra is') && !f.includes('fleet-timer') && !f.includes('"once": true'))!
const BEFORE = '# Mira\n\nSaját bevezető, kézzel írva.\n\n## Feladatod\n\nCsináld.\n\n'
const AFTER = '\n\n## MCP-toolok deferred betöltése (FLEETDEFER809)\n\nSaját szöveg a végén.\n'

beforeEach(() => {
  setLang('hu')
  writes.length = 0
})

describe('ensureTimeHandlingSection: an unedited shipped section moves into the block (conditions 1 and 2)', () => {
  it('the fleet form is replaced in place: the old sentence is gone, nothing around it changes', () => {
    expect(FLEET_FORM).toBeDefined()
    seed('mira', BEFORE + FLEET_FORM + AFTER)
    expect(sc.ensureTimeHandlingSection('mira')).toBe(true)
    const out = read('mira')
    expect(out.startsWith(BEFORE)).toBe(true)
    expect(out.endsWith(AFTER)).toBe(true)
    expect(out).toBe(BEFORE + block() + AFTER)
    expect(count(out, OLD_SENTENCE)).toBe(0)
    expect(count(out, '## Időkezelés')).toBe(1)
    expect(out).toContain(`\`TZ=${TZ} date\``)
  })

  it('every shipped Hungarian form, with each separator, is recognized and replaced, once', () => {
    const forms = sc.timeSectionRetiredHu(TZ)
    // #92 + three claim-bearing templates x three separators (the #3311 colon form is one of them).
    expect(forms).toHaveLength(10)
    expect(forms.filter((f) => f.includes('): a rendszeróra is'))).toHaveLength(3)
    for (const [i, form] of forms.entries()) {
      const name = `form-${i}`
      seed(name, BEFORE + form + AFTER)
      expect([i, sc.ensureTimeHandlingSection(name)]).toEqual([i, true])
      expect([i, read(name)]).toEqual([i, BEFORE + block() + AFTER])
    }
  })

  it('whitespace differences do not make a section edited (trailing spaces, CRLF, an extra blank line)', () => {
    const loose = FLEET_FORM.replace('\n- **Channel', '\n\n- **Channel').replace('OK\n', 'OK   \r\n')
    seed('loose', BEFORE + loose + AFTER)
    expect(sc.ensureTimeHandlingSection('loose')).toBe(true)
    expect(read('loose')).toBe(BEFORE + block() + AFTER)
  })

  it('a verbatim unmarked copy of the current section is marked too', () => {
    seed('fresh', BEFORE + sc.timeHandlingSectionHu(TZ, Intl.DateTimeFormat().resolvedOptions().timeZone) + AFTER)
    expect(sc.ensureTimeHandlingSection('fresh')).toBe(true)
    expect(read('fresh')).toBe(BEFORE + block() + AFTER)
  })

  it('the second start does not write: the block is already current', () => {
    seed('twice', BEFORE + FLEET_FORM + AFTER)
    expect(sc.ensureTimeHandlingSection('twice')).toBe(true)
    writes.length = 0
    expect(sc.ensureTimeHandlingSection('twice')).toBe(false)
    expect(writes).toEqual([])
  })
})

describe('ensureTimeHandlingSection on hand-edited files (condition 3)', () => {
  it('a shipped section with one line rewritten by hand is left alone, and no block is appended', () => {
    const edited = FLEET_FORM.replace('humán-megjelenítéshez', 'kijelzéshez (saját megjegyzés)')
    expect(edited).not.toBe(FLEET_FORM)
    const text = BEFORE + edited + AFTER
    seed('edited', text)
    expect(sc.ensureTimeHandlingSection('edited')).toBe(false)
    expect(read('edited')).toBe(text)
    expect(writes).toEqual([])
  })

  it('a shipped section with the owner\'s own paragraph added inside it is left alone', () => {
    const text = BEFORE + FLEET_FORM + '\n\nSaját szabály: a naptárat mindig UTC-ben is írd ki.' + AFTER
    seed('own-para', text)
    expect(sc.ensureTimeHandlingSection('own-para')).toBe(false)
    expect(read('own-para')).toBe(text)
  })

  it('own text written right around an unedited section stays byte for byte, only the section is replaced', () => {
    const before = BEFORE + '## Saját időjegyzet\n\nEzt én írtam, ne nyúlj hozzá: a rendszeróra is UTC nálam.\n\n'
    const after = '\n\n## Saját utószó\n\nEz is az enyém.\n'
    seed('around', before + FLEET_FORM + after)
    expect(sc.ensureTimeHandlingSection('around')).toBe(true)
    const out = read('around')
    expect(out).toBe(before + block() + after)
    // The owner's own sentence, outside the section, is not the writer's to remove.
    expect(count(out, OLD_SENTENCE)).toBe(1)
  })

  it('a marked block is replaced, with an edit inside it; edits outside the markers stay', () => {
    const stale = `## Időkezelés\n${sc.TIME_SECTION_BEGIN}\nRégi, kézzel átírt blokk-tartalom.\n${sc.TIME_SECTION_END}`
    const before = BEFORE.replace('Csináld.', 'Csináld, kézzel kiegészítve.')
    seed('marked', before + stale + AFTER)
    expect(sc.ensureTimeHandlingSection('marked')).toBe(true)
    expect(read('marked')).toBe(before + block() + AFTER)
  })

  it('the heading above the markers is outside the block: a hand-edited heading stays', () => {
    const heading = '## Időkezelés (saját cím)'
    const marked = block().slice('## Időkezelés\n'.length)
    seed('heading', BEFORE + `${heading}\n${sc.TIME_SECTION_BEGIN}\nRégi tartalom.\n${sc.TIME_SECTION_END}` + AFTER)
    expect(sc.ensureTimeHandlingSection('heading')).toBe(true)
    expect(read('heading')).toBe(BEFORE + `${heading}\n${marked}` + AFTER)
  })

  it('a hand-written short section, another heading, or no time section at all: nothing is written', () => {
    const cases: Record<string, string> = {
      short: BEFORE + '## Időkezelés\n\nEurope/Budapest (CEST/CET). `date` Bash első lépés időponti feladatnál.' + AFTER,
      other: BEFORE + '## Idő\n\n' + FLEET_FORM.split('\n').slice(2).join('\n') + AFTER,
      none: BEFORE + '## Szabályok\n\nAz időzónát a heartbeat maga méri.' + AFTER,
    }
    for (const [name, text] of Object.entries(cases)) {
      seed(name, text)
      expect([name, sc.ensureTimeHandlingSection(name)]).toEqual([name, false])
      expect([name, read(name)]).toEqual([name, text])
    }
    expect(writes).toEqual([])
  })
})

describe('the block does not end the section before it (Dani 38228)', () => {
  // findSection ends a section at the next "## " line. With the opening marker in front of the heading, a skill section
  // placed right before the time section (as the creation prompt places them, and as 7 of this fleet's agents carry
  // them) got the marker as its last line, and ensureSkillSectionCurrent took it for an edited section: the next skill
  // template change silently never reached that agent. The order here is that later start: the time block is already
  // written, the skill section is still a shipped one that has since been retired.
  const retiredPath = fileURLToPath(new URL('../../templates/retired-claude-md-sections.json', import.meta.url))

  it('a retired skill section right before the time section is still migrated after the block is written', () => {
    const [retiredSkill] = sc.readRetiredSkillSections(retiredPath)
    expect(retiredSkill).toBeDefined()
    seed('pair', BEFORE + retiredSkill.replace(/\n+$/, '') + '\n\n' + FLEET_FORM + AFTER)
    expect(sc.ensureTimeHandlingSection('pair')).toBe(true)
    const withBlock = read('pair')
    expect(withBlock).toContain(block())
    expect(sc.ensureSkillSectionCurrent('pair', retiredPath)).toBe(true)
    const out = read('pair')
    expect(out.startsWith(BEFORE)).toBe(true)
    expect(out.endsWith(block() + AFTER)).toBe(true)
    expect(normalize(out)).not.toContain(normalize(retiredSkill))
    expect(count(out, '## Öntanulás és Skill rendszer')).toBe(1)
    expect(count(out, sc.TIME_SECTION_BEGIN)).toBe(1)
  })
})

describe('ensureTimeHandlingSection: scope', () => {
  it('the main agent and an agent without a CLAUDE.md are not touched', () => {
    seed('agent-a', BEFORE + FLEET_FORM + AFTER)
    expect(sc.ensureTimeHandlingSection('agent-a')).toBe(false)
    expect(read('agent-a')).toBe(BEFORE + FLEET_FORM + AFTER)
    expect(sc.ensureTimeHandlingSection('nobody')).toBe(false)
    expect(existsSync(claudeMd('nobody'))).toBe(false)
  })

  it('an English install replaces the shipped English section with the English block', () => {
    setLang('en')
    const [en] = sc.timeSectionRetiredEn(TZ)
    expect(en).toContain(`the system clock is ${TZ} too`)
    const text = '# Agent\n\n' + en + '\n\n## Next\n\nmine\n'
    seed('english', text)
    expect(sc.ensureTimeHandlingSection('english')).toBe(true)
    const out = read('english')
    expect(out).toBe('# Agent\n\n' + block() + '\n\n## Next\n\nmine\n')
    expect(out).toContain('## Time handling')
    expect(out).not.toContain('the system clock is')
  })

  it('never cross-language: a Hungarian section on an English install is left alone', () => {
    setLang('en')
    const text = BEFORE + FLEET_FORM + AFTER
    seed('cross', text)
    expect(sc.ensureTimeHandlingSection('cross')).toBe(false)
    expect(read('cross')).toBe(text)
  })

  it('the block body is the creation prompt\'s own section (one source)', () => {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone
    const section = sc.timeHandlingSectionHu(TZ, host)
    expect(section.startsWith('## Időkezelés\n\n')).toBe(true)
    // The heading line above the opening marker, the rest of the section between the markers.
    expect(block()).toBe(`## Időkezelés\n${sc.TIME_SECTION_BEGIN}\n${section.slice('## Időkezelés\n\n'.length)}\n${sc.TIME_SECTION_END}`)
    expect(sc.timeHandlingSectionHu(TZ, host)).not.toContain(OLD_SENTENCE)
  })
})
