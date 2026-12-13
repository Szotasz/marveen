// ESCAPEDCD1210: `c\d "$d"` is the shell's cd (the backslash is removed before the word is looked up), so a literal variable
// after it names the directory like after a plain cd. The write gate must read both forms alike. Decisions only.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let base: string
let root: string
let self: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'esc-cd-')))
  root = join(base, 'Install')
  self = join(root, 'agents', 'samu')
  mkdirSync(join(root, '.claude', 'skills', 'x'), { recursive: true })
  mkdirSync(join(self, '.claude', 'skills', 'x'), { recursive: true })
  mkdirSync(join(base, 'scratch'), { recursive: true })
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

const run = (command: string, subAgent = true) =>
  gateDecision('Bash', { command }, { root, cwd: self, subAgent, projectDir: subAgent ? self : root, configDir: null })
const PROT = () => join(root, '.claude', 'skills', 'x')

describe('ESCAPEDCD1210: an escaped cd word is a cd', () => {
  it.each([
    ['E1 plain cd', (d: string) => `d=${d}; cd "$d" && echo x > SKILL.md`],
    ['E2 c\\d', (d: string) => `d=${d}; c\\d "$d" && echo x > SKILL.md`],
    ['E3 \\cd', (d: string) => `d=${d}; \\cd "$d" && echo x > SKILL.md`],
    ["E4 'cd'", (d: string) => `d=${d}; 'cd' "$d" && echo x > SKILL.md`],
    ['E5 c"d"', (d: string) => `d=${d}; c"d" $d && echo x > SKILL.md`],
  ])('%s: a literal variable reaching the protected directory, the write is denied', (_n, mk) => {
    const c = mk(PROT())
    expect(run(c), c).toMatchObject({ deny: true })
  })

  it('F1-F3 the same shapes aimed at a free directory stay allowed', () => {
    const free = join(base, 'scratch')
    for (const c of [`d=${free}; c\\d "$d" && echo x > f.txt`, `d=${free}; \\cd "$d" && echo x > f.txt`, `d=${free}; cd "$d" && echo x > f.txt`]) {
      expect(run(c), c).toEqual({ deny: false })
    }
  })
})
