// TASKTEXTSIZE1223: a shipped task's SKILL.md may point at files under its references/ directory. The dashboard's
// first seeding (ensureDefaultScheduledTasks) copied the top level only, so on a fresh install the pointer led nowhere.
// The real function runs on a fixture repo root, with HOME at a temp dir (the pattern of seed-lang-en-scaffold.test.ts).
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const base = vi.hoisted(() => {
  const { mkdtempSync: mk } = require('node:fs') as typeof import('node:fs')
  const dir = mk(`${(require('node:os') as typeof import('node:os')).tmpdir()}/task-refs-`)
  return { dir, home: `${dir}/home`, root: `${dir}/repo` }
})
const realHome = process.env.HOME
process.env.HOME = base.home

vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: base.root, STORE_DIR: join(base.root, 'store'),
}))

let scaffold: typeof import('../web/agent-scaffold.js')

const put = (rel: string, text: string) => {
  mkdirSync(dirname(join(base.root, rel)), { recursive: true })
  writeFileSync(join(base.root, rel), text)
}
const seeded = (rel: string) => join(base.home, '.claude', 'scheduled-tasks', rel)
const seed = (lang: 'hu' | 'en') => scaffold.ensureDefaultScheduledTasks(lang, { hasPriorMemories: () => true })

beforeAll(async () => {
  mkdirSync(join(base.root, 'store'), { recursive: true })
  scaffold = await import('../web/agent-scaffold.js')
})

beforeEach(() => {
  for (const d of [join(base.root, 'scheduled-tasks'), join(base.root, 'i18n'), join(base.home, '.claude')]) {
    rmSync(d, { recursive: true, force: true })
  }
  put('scheduled-tasks/alpha/SKILL.md', '---\nname: alpha\n---\nRead `{{INSTALL_DIR}}/x`.\n')
  put('scheduled-tasks/alpha/task-config.json', '{"schedule":"0 2 * * *","agent":"marveen","enabled":true}')
  put('scheduled-tasks/alpha/references/step.md', 'HU step, {{INSTALL_DIR}}\n')
  put('scheduled-tasks/alpha/references/only-hu.md', 'HU only\n')
  put('i18n/en/scheduled-tasks/alpha/references/step.md', 'EN step, {{INSTALL_DIR}}\n')
})

afterAll(() => {
  process.env.HOME = realHome
  rmSync(base.dir, { recursive: true, force: true })
})

describe('the first seeding brings a task\'s references/ along (TASKTEXTSIZE1223)', () => {
  it('hu: the files are there, with the placeholders resolved', () => {
    seed('hu')
    const step = readFileSync(seeded('alpha/references/step.md'), 'utf-8')
    expect(step).toMatch(/^HU step, /)
    expect(step).not.toContain('{{')
    expect(existsSync(seeded('alpha/references/only-hu.md'))).toBe(true)
  })

  it('en: the English version where there is one, the Hungarian otherwise', () => {
    seed('en')
    expect(readFileSync(seeded('alpha/references/step.md'), 'utf-8')).toMatch(/^EN step, /)
    expect(readFileSync(seeded('alpha/references/only-hu.md'), 'utf-8')).toBe('HU only\n')
  })

  it('another directory, a deeper one and a symlink stay out, and the next task is still seeded', () => {
    put('scheduled-tasks/alpha/notes/a.md', 'x')
    put('scheduled-tasks/alpha/references/deep/a.md', 'x')
    put('outside.md', 'outside')
    symlinkSync(join(base.root, 'outside.md'), join(base.root, 'scheduled-tasks/alpha/references/link.md'))
    put('scheduled-tasks/beta/SKILL.md', '---\nname: beta\n---\nx\n')
    put('scheduled-tasks/beta/task-config.json', '{"schedule":"0 3 * * *","agent":"marveen","enabled":true}')
    seed('hu')
    expect(readdirSync(seeded('alpha')).sort()).toEqual(['SKILL.md', 'references', 'task-config.json'])
    expect(readdirSync(seeded('alpha/references')).sort()).toEqual(['only-hu.md', 'step.md'])
    expect(existsSync(seeded('beta/SKILL.md'))).toBe(true)
  })
})
