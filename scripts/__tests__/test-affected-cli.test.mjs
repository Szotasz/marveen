import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BANNER, gitChangedFiles, parseArguments, parseFileList } from '../test-affected.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const gitEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'affected-cli-'))
  roots.push(root)
  const write = (file, text) => {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env: gitEnvironment(), encoding: 'utf8', timeout: 10_000 }).trim()
  return { root, write, git }
}

function fakeVitest(state) {
  const f = fixture()
  f.write('package.json', '{"type":"module"}')
  f.write('selection.json', JSON.stringify(state))
  f.write('node_modules/vitest/vitest.mjs', `
import fs from 'node:fs'
import path from 'node:path'
const state = JSON.parse(fs.readFileSync('selection.json', 'utf8'))
const args = process.argv.slice(2)
if (args[0] === 'list') {
  if (state.discoveryExit) process.exit(state.discoveryExit)
  if (state.malformed) process.stdout.write('invalid JSON')
  else {
    const files = args.some(a => a.startsWith('--changed=')) ? state.graph : state.candidates
    process.stdout.write(JSON.stringify(files.map(file => ({file: path.resolve(file)}))))
  }
} else if (args[0] === 'run') {
  fs.writeFileSync('executed.json', JSON.stringify(args))
  process.exitCode = state.runExit || 0
} else process.exitCode = 90
`)
  f.git('init', '-q')
  f.git('config', 'user.name', 'Fixture')
  f.git('config', 'user.email', 'fixture@example.invalid')
  f.git('add', '.')
  f.git('commit', '-qm', 'fixture')
  return f
}

async function cli(f, args = []) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../test-affected.mjs', import.meta.url)), ...args], {
    cwd: f.root, env: gitEnvironment(), encoding: 'utf8', timeout: 15_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.stdout).toContain(BANNER)
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('affected CLI failure and selection boundaries', () => {
  it('does not execute an unfiltered run when the union is empty', async () => {
    const f = fakeVitest({ candidates: ['src/untouched.test.mjs'], graph: [] })
    f.write('src/untouched.test.mjs', 'export {}')
    // It must be tracked and unchanged to avoid the explicit changed-test rule.
    f.git('add', '.'); f.git('commit', '-qm', 'tracked candidate')
    const result = await cli(f)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Nothing was run')
    expect(existsSync(join(f.root, 'executed.json'))).toBe(false)
  })

  it('unions graph, script and changed-test reasons once, and propagates test failure', async () => {
    const f = fakeVitest({ candidates: ['src/a.test.mjs'], graph: ['src/a.test.mjs'], runExit: 7 })
    f.write('src/a.test.mjs', "run('scripts/tool.sh')")
    f.write('scripts/tool.sh', 'exit 1')
    const result = await cli(f)
    expect(result.code).toBe(7)
    expect(result.stdout).toContain('Selected 1 test file(s)')
    expect(result.stdout).toContain('graph, script:exact scripts/tool.sh, changed-test')
    expect(JSON.parse(readFileSync(join(f.root, 'executed.json'), 'utf8')))
      .toEqual(['run', '--maxWorkers=1', './src/a.test.mjs'])
  })

  it.each([{ discoveryExit: 9 }, { malformed: true }])('fails closed on broken discovery: %j', async failure => {
    const f = fakeVitest({ candidates: [], graph: [], ...failure })
    expect((await cli(f)).code).toBe(1)
    expect(existsSync(join(f.root, 'executed.json'))).toBe(false)
  })

  it('lists the selection without executing and rejects invalid references and options', async () => {
    const f = fakeVitest({ candidates: ['src/a.test.mjs'], graph: ['src/a.test.mjs'] })
    f.write('src/a.test.mjs', 'export {}')
    expect((await cli(f, ['--list'])).code).toBe(0)
    expect(existsSync(join(f.root, 'executed.json'))).toBe(false)
    expect((await cli(f, ['--base', 'refs/heads/no-such-affected-ref'])).code).toBe(1)
    expect((await cli(f, ['--root', 'elsewhere'])).code).toBe(2)
    expect(() => parseArguments(['--base', 'HEAD', '--related', 'src/a.mjs'])).toThrow()
    expect(() => parseFileList('[{"notFile":"x"}]')).toThrow()
  })
})

it('includes committed, staged, unstaged, untracked, renamed and deleted filenames', async () => {
  const f = fixture()
  f.git('init', '-q')
  f.git('config', 'user.name', 'Fixture')
  f.git('config', 'user.email', 'fixture@example.invalid')
  for (const name of ['committed.txt', 'staged.txt', 'unstaged.txt', 'old name.txt', 'deleted.txt']) f.write(name, 'base\n')
  f.git('add', '.'); f.git('commit', '-qm', 'base')
  const base = f.git('rev-parse', 'HEAD')
  f.write('committed.txt', 'committed\n')
  f.git('add', 'committed.txt'); f.git('commit', '-qm', 'committed change')
  f.write('staged.txt', 'staged\n'); f.git('add', 'staged.txt')
  f.write('unstaged.txt', 'unstaged\n')
  f.write('untracked.txt', 'new\n')
  f.git('mv', 'old name.txt', 'new name.txt')
  rmSync(join(f.root, 'deleted.txt'))
  expect((await gitChangedFiles(f.root, base)).changed).toEqual([
    'committed.txt', 'deleted.txt', 'new name.txt', 'old name.txt', 'staged.txt', 'unstaged.txt', 'untracked.txt',
  ])
  await expect(gitChangedFiles(f.root, 'refs/heads/no-such-affected-ref')).rejects.toThrow('Invalid --base')
})
