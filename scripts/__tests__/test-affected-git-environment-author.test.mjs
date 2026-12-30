import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { gitChangedFiles } from '../test-affected.mjs'

const fixtures = []
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }) })

function repo(name) {
  const root = mkdtempSync(join(tmpdir(), 'affected-git-env-'))
  fixtures.push(root)
  const environment = { ...process.env }
  delete environment.GIT_DIR
  delete environment.GIT_WORK_TREE
  for (const args of [['init', '-q'], ['config', 'user.name', 'Fixture'], ['config', 'user.email', 'fixture.invalid']]) {
    execFileSync('git', args, { cwd: root, env: environment, timeout: 10_000 })
  }
  writeFileSync(join(root, name), 'baseline\n')
  execFileSync('git', ['add', '.'], { cwd: root, env: environment, timeout: 10_000 })
  execFileSync('git', ['commit', '-q', '-m', 'fixture baseline'], { cwd: root, env: environment, timeout: 10_000 })
  writeFileSync(join(root, name), 'changed\n')
  return root
}

it('measures the supplied repository even when inherited Git variables name another disposable repository', async () => {
  const own = repo('own.txt')
  const foreign = repo('foreign.txt')
  const before = Object.fromEntries(['GIT_DIR', 'GIT_WORK_TREE'].map(key => [key, {
    present: Object.hasOwn(process.env, key), value: process.env[key],
  }]))
  try {
    delete process.env.GIT_DIR
    delete process.env.GIT_WORK_TREE
    await expect(gitChangedFiles(own, 'HEAD')).resolves.toMatchObject({ changed: ['own.txt'] })
    process.env.GIT_DIR = join(foreign, '.git')
    process.env.GIT_WORK_TREE = foreign
    await expect(gitChangedFiles(own, 'HEAD')).resolves.toMatchObject({ changed: ['own.txt'] })
  } finally {
    for (const [key, state] of Object.entries(before)) {
      if (state.present) process.env[key] = state.value
      else delete process.env[key]
    }
  }
})
