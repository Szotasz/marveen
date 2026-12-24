// TASKTEXTSIZE1223 (Refs #3841): two shipped task texts were over the scheduler's 20 000 character warning, so every
// install got the notice every day. The long steps live in references/ now. Pinned here for every shipped task, HU and
// EN: the text stays under the warning as installed, and each references/ file it names ships next to it.
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { SCHEDULED_TASK_BODY_WARN_CHARS } from '../web/scheduled-tasks-io.js'

const ROOT = join(__dirname, '..', '..')
const DIRS = ['scheduled-tasks', 'seed-scheduled-tasks'].flatMap((d) => [d, join('i18n', 'en', d)])
const TASKS = DIRS.flatMap((d) => readdirSync(join(ROOT, d)).map((name) => join(d, name)))
  .filter((dir) => existsSync(join(ROOT, dir, 'SKILL.md')))
const text = (dir: string) => readFileSync(join(ROOT, dir, 'SKILL.md'), 'utf-8')
// as installed: a 60 character install path, and 20 characters for every other placeholder
const installed = (s: string) => s.replace(/\{\{(\w+)\}\}/g, (_, k: string) => 'x'.repeat(/^(INSTALL_DIR|PROJECT_ROOT)$/.test(k) ? 60 : 20))
const pointers = (s: string) => [...s.matchAll(/~\/\.claude\/scheduled-tasks\/([\w-]+)\/references\/([\w.-]+\.md)/g)].map((m) => [m[1], m[2]])

describe('the shipped scheduled-task texts (TASKTEXTSIZE1223)', () => {
  it('scans both trees in both languages, and finds pointers (positive control)', () => {
    for (const d of DIRS) expect(TASKS.some((t) => t.startsWith(`${d}/`)), d).toBe(true)
    expect(TASKS.filter((t) => pointers(text(t)).length > 0).length).toBeGreaterThanOrEqual(4)
  })

  it.each(TASKS.map((t) => [t]))('%s: under the size warning as installed, and every file it points at ships', (dir) => {
    const s = text(dir)
    expect(installed(s).length).toBeLessThan(SCHEDULED_TASK_BODY_WARN_CHARS)
    for (const [task, file] of pointers(s)) {
      expect(dir.endsWith(`/${task}`), `${file} belongs to another task`).toBe(true)
      expect(existsSync(join(ROOT, dir, 'references', file)), file).toBe(true)
    }
  })
})
