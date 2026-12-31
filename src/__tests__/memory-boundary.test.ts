import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const STORE = mkdtempSync(join(tmpdir(), 'mem-boundary-store-'))
// Runs right before the module's rename: what an agent does in its folder at that moment, or an error of the rename itself.
const h = vi.hoisted(() => ({ beforeRename: null as null | ((from: string, to: string) => void) }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), STORE_DIR: STORE }))
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>()
  return { ...real, renameSync: (from: string, to: string) => { h.beforeRename?.(from, to); real.renameSync(from, to) } }
})
const { memoryBoundaryState, provisionMemoryBoundaryDir, removeMemoryBoundaryDir } = await import('../web/memory-boundary.js')
afterEach(() => {
  h.beforeRename = null
  // whatever the outcome was, nothing of the making is left behind
  expect(readdirSync(STORE)).toEqual([])
})
afterAll(() => rmSync(STORE, { recursive: true, force: true }))

// MEMSHARED1104: turning the flag off takes down our own unused stub, and nothing else.
describe('removeMemoryBoundaryDir', () => {
  let dir: string
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, encoding: 'utf-8', stdio: 'pipe' })
  const inGit = (...p: string[]) => join(dir, '.git', ...p)
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mem-boundary-off-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('our own stub goes, the agent\'s files stay, and turned on again it comes back', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'x')
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(memoryBoundaryState(dir)).toEqual({ state: 'stub' })
    expect(removeMemoryBoundaryDir(dir)).toBeNull()
    expect([existsSync(inGit()), readFileSync(join(dir, 'CLAUDE.md'), 'utf-8'), memoryBoundaryState(dir)]).toEqual([false, 'x', { state: 'none' }])
    expect(removeMemoryBoundaryDir(dir)).toBeNull()
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(memoryBoundaryState(dir)).toEqual({ state: 'stub' })
  })

  it('what the agent puts at .git while the stub is made stays as it is: nothing is deleted, or written through a link', () => {
    const other = mkdtempSync(join(tmpdir(), 'mem-boundary-other-'))
    try {
      const meanwhile: Array<[string, () => void, () => unknown, unknown]> = [
        ['a repo', () => { mkdirSync(inGit()); writeFileSync(inGit('work'), 'mine') }, () => [readdirSync(inGit()), readFileSync(inGit('work'), 'utf-8')], [['work'], 'mine']],
        ['a file', () => writeFileSync(inGit(), 'mine'), () => readFileSync(inGit(), 'utf-8'), 'mine'],
        ['a link', () => symlinkSync(other, inGit()), () => [readlinkSync(inGit()), readdirSync(other)], [other, []]],
      ]
      for (const [what, appear, now, kept] of meanwhile) {
        h.beforeRename = appear
        expect([provisionMemoryBoundaryDir(dir), now()], what).toEqual([false, kept])
        rmSync(inGit(), { recursive: true })
      }
    } finally { rmSync(other, { recursive: true, force: true }) }
  })

  it('the stub arrives whole, by one rename out of the store', () => {
    const seen: unknown[] = []
    h.beforeRename = (from, to) => seen.push([dirname(dirname(from)), existsSync(join(from, 'marveen-memory-boundary')), readFileSync(join(from, 'info', 'exclude'), 'utf-8'), to, readdirSync(dir)])
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(seen).toEqual([[STORE, true, '*\n', inGit(), []]])
  })

  it('an agent folder linked in from another disk gets its stub too, made next to it there', () => {
    const disk = realpathSync(mkdtempSync(join(tmpdir(), 'mem-boundary-disk-')))
    try {
      mkdirSync(join(disk, 'agent'))
      const linked = join(dir, 'agent')
      symlinkSync(join(disk, 'agent'), linked)
      h.beforeRename = (from) => { if (from.startsWith(STORE)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }) }
      expect([provisionMemoryBoundaryDir(linked), memoryBoundaryState(linked), readdirSync(disk)]).toEqual([true, { state: 'stub' }, ['agent']])
    } finally { rmSync(disk, { recursive: true, force: true }) }
  })

  it('a stub whose marker could not be written never reaches the agent\'s folder, so it never passes for the agent\'s own repo', () => {
    // git copies the template, so the marker's place is taken by a folder and the write fails
    const template = mkdtempSync(join(tmpdir(), 'mem-boundary-template-'))
    const before = process.env.GIT_TEMPLATE_DIR
    try {
      mkdirSync(join(template, 'marveen-memory-boundary'))
      writeFileSync(join(template, 'marveen-memory-boundary', 'x'), 'x')
      writeFileSync(join(dir, 'CLAUDE.md'), 'x')
      process.env.GIT_TEMPLATE_DIR = template
      expect([provisionMemoryBoundaryDir(dir), memoryBoundaryState(dir), existsSync(join(dir, 'CLAUDE.md'))]).toEqual([false, { state: 'none' }, true])
    } finally {
      if (before === undefined) delete process.env.GIT_TEMPLATE_DIR
      else process.env.GIT_TEMPLATE_DIR = before
      rmSync(template, { recursive: true, force: true })
    }
    expect([provisionMemoryBoundaryDir(dir), memoryBoundaryState(dir)]).toEqual([true, { state: 'stub' }])
  })

  it('commands that only read do not make a stub used', () => {
    writeFileSync(join(dir, 'a.txt'), 'x')
    provisionMemoryBoundaryDir(dir)
    for (const args of [['status'], ['status', '--porcelain'], ['log'], ['diff'], ['branch', '-a'], ['stash', 'list'], ['rev-parse', '--show-toplevel'], ['fetch'], ['worktree', 'list']]) {
      spawnSync('git', args, { cwd: dir })
      expect(memoryBoundaryState(dir), args.join(' ')).toEqual({ state: 'stub' })
    }
  })

  it('a .git without the marker is never touched, its exclude neither, on or off', () => {
    git('init', '--quiet')
    writeFileSync(inGit('info', 'exclude'), 'mine\n')
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(memoryBoundaryState(dir)).toEqual({ state: 'foreign' })
    expect(removeMemoryBoundaryDir(dir)).toBeNull()
    expect(readFileSync(inGit('info', 'exclude'), 'utf-8')).toBe('mine\n')
  })

  it('a marked stub somebody used stays, with the reason', () => {
    const uses: Array<[string, () => void]> = [
      ['.git/index', () => { writeFileSync(join(dir, 'a.txt'), 'x'); git('add', '-f', 'a.txt') }],
      ['.git/config', () => { git('remote', 'add', 'origin', 'https://example.invalid/x.git') }],
      ['.git/config', () => { git('config', 'core.hooksPath', 'my-hooks') }],
      ['.git/config', () => { git('config', 'user.name', 'agent') }],
      ['.git/hooks', () => { mkdirSync(inGit('hooks'), { recursive: true }); writeFileSync(inGit('hooks', 'pre-commit'), '#!/bin/sh\n') }],
      ['.git/info', () => { writeFileSync(inGit('info', 'attributes'), '* text\n') }],
      ['.git/objects', () => { writeFileSync(join(dir, 'a.txt'), 'x'); git('hash-object', '-w', 'a.txt') }],
      ['.git/refs', () => { writeFileSync(inGit('refs', 'heads', 'x'), `${'0'.repeat(40)}\n`) }],
      ['.git/packed-refs', () => { writeFileSync(inGit('packed-refs'), '# pack-refs\n') }],
      ['.git/FETCH_HEAD', () => { writeFileSync(inGit('FETCH_HEAD'), 'x\n') }],
      ['.git/worktrees', () => { mkdirSync(inGit('worktrees')) }],
      ['.git/COMMIT_EDITMSG', () => { git('commit', '--allow-empty', '-m', 'x') }],
    ]
    for (const [what, use] of uses) {
      rmSync(inGit(), { recursive: true, force: true })
      provisionMemoryBoundaryDir(dir)
      use()
      expect(removeMemoryBoundaryDir(dir), what).toBe(what)
      expect(existsSync(inGit('HEAD')), what).toBe(true)
    }
  })

  it('a config that is a pipe or a link is not read, and the stub stays', () => {
    const other = mkdtempSync(join(tmpdir(), 'mem-boundary-other-')), config = inGit('config')
    provisionMemoryBoundaryDir(dir)
    renameSync(config, join(other, 'config'))
    execFileSync('mkfifo', [config])
    // code that waits on the pipe is let go after 3 seconds, with an empty config, and fails below
    const release = spawn(process.execPath, ['-e', 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], ""), 3000)', config], { stdio: 'ignore' })
    try {
      expect(memoryBoundaryState(dir)).toEqual({ state: 'used', what: '.git/config' })
      expect([removeMemoryBoundaryDir(dir), existsSync(inGit('HEAD'))]).toEqual(['.git/config', true])
      rmSync(config)
      symlinkSync(join(other, 'config'), config)
      expect(memoryBoundaryState(dir)).toEqual({ state: 'used', what: '.git/config' })
      expect([removeMemoryBoundaryDir(dir), existsSync(inGit('HEAD'))]).toEqual(['.git/config', true])
    } finally {
      release.kill()
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('a .git that is a link or a file stays, and a link inside is not followed', () => {
    const other = mkdtempSync(join(tmpdir(), 'mem-boundary-other-'))
    try {
      provisionMemoryBoundaryDir(dir)
      renameSync(inGit(), join(other, 'repo'))
      symlinkSync(join(other, 'repo'), inGit())
      expect(memoryBoundaryState(dir)).toEqual({ state: 'foreign' })
      expect(removeMemoryBoundaryDir(dir)).toBeNull()
      expect([existsSync(inGit('HEAD')), existsSync(join(other, 'repo', 'HEAD'))]).toEqual([true, true])
      rmSync(inGit())
      writeFileSync(inGit(), 'gitdir: elsewhere\n')
      expect(removeMemoryBoundaryDir(dir)).toBeNull()
      expect(readFileSync(inGit(), 'utf-8')).toBe('gitdir: elsewhere\n')
      rmSync(inGit())
      // a dangling link is there too: no init over it
      symlinkSync(join(other, 'gone'), inGit())
      expect([provisionMemoryBoundaryDir(dir), existsSync(join(other, 'gone'))]).toEqual([true, false])
      rmSync(inGit())
      provisionMemoryBoundaryDir(dir)
      mkdirSync(join(other, 'empty'))
      rmSync(inGit('refs'), { recursive: true })
      symlinkSync(join(other, 'empty'), inGit('refs'))
      expect(removeMemoryBoundaryDir(dir)).toBe('.git/refs')
    } finally { rmSync(other, { recursive: true, force: true }) }
  })
})

describe('provisionMemoryBoundaryDir', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mem-boundary-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('creates a stub git root with an ignore-everything exclude', () => {
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(existsSync(join(dir, '.git'))).toBe(true)
    expect(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf-8')).toBe('*\n')
    // the boundary is a real git root: rev-parse resolves to the agent dir itself
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8' }).trim()
    expect(top).toBe(execFileSync('realpath', [dir], { encoding: 'utf-8' }).trim())
  })

  it('keeps the working tree clean: git status reports nothing despite files', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), '# agent instructions\n')
    mkdirSync(join(dir, 'workspace'))
    writeFileSync(join(dir, 'workspace', 'note.txt'), 'data\n')
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf-8' })
    expect(status).toBe('')
  })

  it('writes nothing into a stub that stands: a missing exclude stays missing, and the boundary holds', () => {
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    rmSync(join(dir, '.git', 'info'), { recursive: true })
    expect([provisionMemoryBoundaryDir(dir), existsSync(join(dir, '.git', 'info'))]).toEqual([true, false])
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf-8' }).trim()
    expect(top).toBe(realpathSync(dir))
  })

  it('writes through no link in a stub that stands, neither at the exclude nor at its folder', () => {
    const other = mkdtempSync(join(tmpdir(), 'mem-boundary-other-'))
    const target = join(other, 'exclude'), info = join(dir, '.git', 'info')
    try {
      expect(provisionMemoryBoundaryDir(dir)).toBe(true)
      writeFileSync(target, 'mine\n')
      for (const [at, to] of [[join(info, 'exclude'), target], [info, other]]) {
        rmSync(at, { recursive: true })
        symlinkSync(to, at)
        expect([provisionMemoryBoundaryDir(dir), readFileSync(target, 'utf-8'), readlinkSync(at)], at).toEqual([true, 'mine\n', to])
      }
    } finally { rmSync(other, { recursive: true, force: true }) }
  })

  it('does not re-init an existing repo (preserves .git contents)', () => {
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    writeFileSync(join(dir, '.git', 'marker'), 'keep me\n')
    expect(provisionMemoryBoundaryDir(dir)).toBe(true)
    expect(readFileSync(join(dir, '.git', 'marker'), 'utf-8')).toBe('keep me\n')
  })

  it('returns false for a missing dir without throwing', () => {
    expect(provisionMemoryBoundaryDir(join(dir, 'does-not-exist'))).toBe(false)
  })
})
