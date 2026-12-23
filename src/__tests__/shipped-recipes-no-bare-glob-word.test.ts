// DREAMBARESTAR1217: the shipped dream-engine Bucket 0 block (HU and EN, since #3589) computed its 30-day bound as
// `30 * 86400`. The db-write-gate reads a word of glob characters only as a glob even in a heredoc body, and strictly
// when the code hands text on (the block calls subprocess.run), so as the main agent in the install root the bare `*`
// matched the install's own files and the gate denied the whole block: Bucket 0 never ran (measured by Marveen on the
// live copy, 2026-12-17). These tests pin two things:
//   1. no fenced shell block of a shipped recipe holds a word made of glob characters only,
//   2. the Bucket 0 block itself passes the gate as the main agent, and the old line is denied (the reason for 1).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { readFileSync, readdirSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { taskRecipe } from './helpers/task-recipe.js'

const ROOT = join(__dirname, '..', '..')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith('.md')) out.push(p)
  }
  return out
}

// The same trees as shipped-recipes-no-sqlite-cli.test.ts.
const SEED_DIRS = ['seed-skills', 'seed-scheduled-tasks', 'scheduled-tasks',
  join('i18n', 'en', 'seed-skills'), join('i18n', 'en', 'seed-scheduled-tasks'), join('i18n', 'en', 'scheduled-tasks')]
const SHIPPED = SEED_DIRS.flatMap((d) => {
  try { return statSync(join(ROOT, d)).isDirectory() ? walk(join(ROOT, d)) : [] } catch { return [] }
})

const shellBlocks = (src: string): string[] => [...src.matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/g)].map((m) => m[1])
// A whitespace-delimited word of glob characters only (`*`, `**`, `?`): the gate's strict reading keeps it a glob.
const bareGlobWords = (block: string): string[] =>
  block.split('\n').filter((line) => /(?:^|\s)[*?]+(?=\s|$)/.test(line)).map((line) => line.trim())

const RECIPES = {
  hu: taskRecipe(join(ROOT, 'scheduled-tasks', 'dream-engine')),
  en: taskRecipe(join(ROOT, 'i18n', 'en', 'scheduled-tasks', 'dream-engine')),
}
const OLD_LINE = 'since = int(time.time()) - 30 * 86400  # 30 days, in seconds'
const NEW_LINE = 'since = int(time.time()) - 2592000  # 30 days, in seconds'

describe('shipped recipes hold no word of glob characters only in a shell block (DREAMBARESTAR1217)', () => {
  it('scans the shipped trees and the dream-engine python blocks (positive control)', () => {
    expect(SHIPPED.length).toBeGreaterThan(3)
    for (const text of Object.values(RECIPES)) {
      expect(shellBlocks(text).filter((b) => b.includes("<<'PY'")).length).toBeGreaterThanOrEqual(3)
    }
  })

  it('the check catches the old line and passes the new one', () => {
    expect(bareGlobWords(`python3 -I - <<'PY'\n${OLD_LINE}\nPY\n`)).toEqual([OLD_LINE])
    expect(bareGlobWords(`python3 -I - <<'PY'\n${NEW_LINE}\ndef api(*args): pass\nPY\n`)).toEqual([])
  })

  it.each(SHIPPED.map((f) => [f.slice(ROOT.length + 1)]))('%s', (rel) => {
    const found = shellBlocks(readFileSync(join(ROOT, rel), 'utf-8')).flatMap(bareGlobWords)
    expect(found).toEqual([])
  })
})

describe('the dream-engine Bucket 0 block passes the db-write-gate as the main agent (DREAMBARESTAR1217)', () => {
  let base: string
  let root: string
  let savedHome: string | undefined
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'bare-glob-')))
    root = join(base, 'Install')
    for (const d of [join(root, 'store'), join(root, 'scripts'), join(base, 'home', '.claude')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(root, 'CLAUDE.md'), 'x')
    savedHome = process.env.HOME
    process.env.HOME = join(base, 'home')
  })
  afterAll(() => {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(base, { recursive: true, force: true })
  })

  const bucket0 = (text: string) => {
    const a = text.indexOf('### Bucket 0')
    const m = /```bash\n([\s\S]*?)```/.exec(text.slice(a, text.indexOf('### Bucket 1', a)))
    if (!m) throw new Error('no Bucket 0 shell block')
    return m[1].replaceAll('{{INSTALL_DIR}}', root).replaceAll('{{MAIN_AGENT_ID}}', 'marveen')
  }
  const main = (command: string) =>
    gateDecision('Bash', { command }, { root, cwd: root, subAgent: false, projectDir: root, configDir: null })

  for (const [lang, text] of Object.entries(RECIPES)) {
    it(`${lang}: the shipped block is free, the old 30-day line is denied`, () => {
      expect(text).toContain(NEW_LINE)
      expect(text).not.toContain(OLD_LINE)
      expect(main(bucket0(text))).toEqual({ deny: false })
      expect(main(bucket0(text.replace(NEW_LINE, OLD_LINE))).deny).toBe(true)
    })
  }
})
