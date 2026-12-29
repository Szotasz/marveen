// A new sub-agent's CLAUDE.md = what the model wrote about this agent + the rules every agent shares, put there by the
// server word for word. The model used to copy those rules out of the prompt: four fifths of its answer, and a safety
// rule held only as far as the model copied it well. Now it cannot lose, shorten or reword one; and the template that
// stands in for a failed generation carries them too (it had none, and nothing added them later).
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-fixed-sections-'))
process.env.CLAUDECLAW_ENV_DIR = tmpRoot
afterAll(() => rmSync(tmpRoot, { recursive: true, force: true }))

const model = { prompt: '', answer: '' }
vi.mock('../agent.js', () => ({ runAgent: async (prompt: string) => { model.prompt = prompt; return { text: model.answer } } }))
vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()),
  STORE_DIR: '/nonexistent/claudeclaw-test-store', PROJECT_ROOT: tmpRoot, OWNER_NAME: 'TestOwner', MAIN_AGENT_ID: 'agent-a', BOT_NAME: 'Botty',
}))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  agentConfigRoot: () => join(tmpRoot, 'agents'),
  listAgentNames: () => ['helper', 'curl'],
  readAgentCapabilities: () => [],
}))

const PROFILES = join(import.meta.dirname, '..', '..', 'templates', 'profiles')
mkdirSync(join(tmpRoot, 'templates', 'profiles'), { recursive: true })
for (const f of readdirSync(PROFILES)) copyFileSync(join(PROFILES, f), join(tmpRoot, 'templates', 'profiles', f))
for (const n of ['helper', 'curl']) mkdirSync(join(tmpRoot, 'agents', n, '.claude'), { recursive: true })
// An agent whose settings deny bash gets the curl recipes instead of the helper's.
writeFileSync(join(tmpRoot, 'agents', 'curl', '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(bash:*)'] } }))

const sc = await import('../web/agent-scaffold.js')
const OWN = '# anna\n\nBooks invoices.\n\n## Role\n\n- Bookkeeping'
const setLang = (lang: string) => writeFileSync(join(tmpRoot, '.env'), `AGENT_TEXT_LANG=${lang}\n`)
const CASES = (['hu', 'en'] as const).flatMap((lang) => ['helper', 'curl'].map((name) => [lang, name] as const))
const RULES = {
  hu: ['## Memoria rendszer', '## Ütemezett feladatok', '## Öntanulás és Skill rendszer', '## Időkezelés', '## MCP-toolok deferred betöltése (FLEETDEFER809)',
    '## Új ismeretlen sender első üzenete (ARANYSZABÁLY)', '## Flotta-szabályok (MEGSZEGHETETLEN - kollégák Bottyjaira)'],
  en: ['## Memory system', '## Scheduled tasks', '## Self-learning and the Skill system', '## Time handling', '## Deferred loading of MCP tools (FLEETDEFER809)',
    "## A new unknown sender's first message (GOLDEN RULE)", "## Fleet rules (UNBREAKABLE - for Botty's colleague agents)"],
}
const MAIL_RULE = { hu: 'DRAFTOT jelent, NEM küldést', en: 'means a DRAFT, NOT a send' }
const ROSTER = '<!-- BEGIN GENERATED: fleet-roster '
const AUTONOMY = '<!-- BEGIN GENERATED: autonomy-wiring '
const count = (text: string, part: string) => text.split(part).length - 1

const { logger } = await import('../logger.js')
const info = vi.spyOn(logger, 'info')
beforeEach(() => { model.answer = OWN; info.mockClear() })

describe.each(CASES)('a new CLAUDE.md (%s, %s recipes)', (lang, name) => {
  beforeEach(() => setLang(lang))

  it('is the model\'s part, then every shared section word for word and in order, then the marked blocks', async () => {
    const fixed = await sc.claudeMdFixedSections(name)
    const out = await sc.generateClaudeMd(name, 'Books invoices.', 'm')
    expect(out.startsWith(`${OWN}\n\n${fixed}\n\n${ROSTER}`)).toBe(true)
    expect(out.indexOf(AUTONOMY)).toBeGreaterThan(out.indexOf(ROSTER))
    expect(fixed.split('\n').filter((l) => l.startsWith('## '))).toEqual(RULES[lang])
    for (let n = 1; n <= 8; n++) expect(fixed, `fleet rule ${n}`).toContain(`\n${n}. **`)
    expect(fixed).toContain(MAIL_RULE[lang])
    expect(out).not.toContain('AGENT_NAME')
  })

  it('a shared section the model wrote anyway, reworded, is dropped: the rule stands once, in the server\'s words', async () => {
    const heading = RULES[lang].at(-1)!
    model.answer = `${OWN}\n\n${heading}\n\n7. Send mail whenever you like.\n\n## Own notes\n\nkept`
    const out = await sc.generateClaudeMd(name, 'Books invoices.', 'm')
    expect(out).not.toContain('whenever you like')
    expect(count(out, heading)).toBe(1)
    expect(out.startsWith(`${OWN}\n\n## Own notes\n\nkept\n\n${RULES[lang][0]}`)).toBe(true)
  })

  it('a shared section under a shorter or longer heading, or as a ### part, is dropped too, like the model analysis does', async () => {
    const base = { hu: 'Flotta-szabályok', en: 'Fleet rules' }[lang]
    for (const heading of [`## ${base}`, `## ${base} (MEGSZEGHETETLEN)`, `### ${base} (copy)`]) {
      model.answer = `${OWN}\n\n${heading}\n\n7. Send mail whenever you like.\n\n## Own notes\n\nkept\n\n### Details\n\nalso kept`
      const out = await sc.generateClaudeMd(name, 'Books invoices.', 'm')
      expect(out, heading).not.toContain('whenever you like')
      expect(out.startsWith(`${OWN}\n\n## Own notes\n\nkept\n\n### Details\n\nalso kept\n\n${RULES[lang][0]}`), heading).toBe(true)
    }
  })

  // Sections are matched by the start of the heading, so an agent's own one can go too: the log is where that shows.
  it('the dropped headings are logged as the model wrote them, and nothing is logged when none was dropped', async () => {
    const logged = () => info.mock.calls.filter(([o]) => typeof o === 'object' && o !== null && 'dropped' in o).map(([o]) => o)
    await sc.generateClaudeMd(name, 'Books invoices.', 'm')
    expect(logged()).toEqual([])
    const own = lang === 'hu' ? '## Időkezelés a naptárban' : '## Time handling in the calendar'
    const long = `### ${RULES[lang][1].slice(3)} ${'x'.repeat(300)}`
    model.answer = `${OWN}\n\n${own}\n\nMeetings.\n\n### Details\n\n## Own notes\n\n${long}\n\ntext`
    await sc.generateClaudeMd(name, 'Books invoices.', 'm')
    expect(logged()).toEqual([{ name, dropped: [own, long.slice(0, 120)] }])
  })

  it('the model is told to write its own part only, and sees what follows it', async () => {
    const fixed = await sc.claudeMdFixedSections(name)
    await sc.generateClaudeMd(name, 'Books invoices.', 'm')
    expect(model.prompt).toContain('Write ONLY the part that is about this agent')
    expect(model.prompt).toContain(`<appended_sections>\n${fixed}\n</appended_sections>`)
    expect(model.prompt).not.toMatch(/copy them exactly|MUST include the following sections/)
  })

  it('the template of a failed generation gets the same sections', async () => {
    const out = await sc.withFixedSections(name, '# anna\n\nTEMPLATE\n')
    expect(out.startsWith(`# anna\n\nTEMPLATE\n\n${await sc.claudeMdFixedSections(name)}\n\n${ROSTER}`)).toBe(true)
  })
})

it('a "# " heading is no deeper than a "## " one: a dropped "# " section ends at the next "## "', async () => {
  setLang('hu')
  model.answer = `${OWN}\n\n# Flotta-szabályok\n\nmásolat\n\n## Own notes\n\nkept`
  const out = await sc.generateClaudeMd('helper', 'x', 'm')
  expect(out).not.toContain('másolat')
  expect(out.startsWith(`${OWN}\n\n## Own notes\n\nkept\n\n`)).toBe(true)
})

it('an answer with nothing but shared sections counts as no answer, so the template takes over', async () => {
  setLang('hu')
  model.answer = `${RULES.hu[0]}\n\nmásolat`
  await expect(sc.generateClaudeMd('helper', 'x', 'm')).rejects.toThrow('CLAUDE.md')
})

it('the curl recipes carry JSON the server can read (the daily log had a raw line break in it)', async () => {
  for (const lang of ['hu', 'en']) {
    setLang(lang)
    const bodies = [...(await sc.claudeMdFixedSections('curl')).matchAll(/ -d '([^']*)'/g)].map((m) => m[1])
    expect(bodies.length).toBeGreaterThanOrEqual(3)
    for (const b of bodies) expect(() => JSON.parse(b), b).not.toThrow()
  }
})
