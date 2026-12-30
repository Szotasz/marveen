// PATHGATESLOWFS1210: the mxd path gate on a slow drive. A realpath on a cold rclone FUSE mount can take seconds, or
// hang; the gate resolves real paths in a child process against a deadline and denies if required paths stay unresolved.
// The cases (Dani, card 40723):
//   1. a path whose lookup hangs: the gate decides inside its budget, and the hook process exits in time;
//   2. a slowed path + a run-dir glob: denied (the pattern needs no filesystem);
//   3. a slowed path + a `..` path into the run dir: denied (the written form, `..` resolved);
//   4. a slowed path + a symlink into the run dir: denied as resolution-incomplete (fast: concrete run-dir denial);
//   5. a harmless read on the slow drive: denied until its required paths can be resolved.
// In process the slow drive is a stub resolver; for the hook as a process it is a preload whose lookups on the slow
// drive block a real thread (an open() on a FIFO nobody writes), the way a hung FUSE request does (Dani, Samu on #3469).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, gateDecisionAsync, resolveInChild, RUN_DIRS, DENY_MSG, UNRESOLVED_NOTE } from '../../scripts/hooks/mxd-path-gate.mjs'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const GATE = resolve(__dirname, '..', '..', 'scripts', 'hooks', 'mxd-path-gate.mjs')

let base: string
let slow: string
let run: string
let token: string
let savedHome: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pathgate-slow-')))
  slow = join(base, 'slowdrive')
  run = join(base, 'run', 'marveen-mxd')
  mkdirSync(join(slow, 'docs'), { recursive: true })
  mkdirSync(join(run, 'tokens'), { recursive: true })
  writeFileSync(join(run, 'agent.sock'), '')
  symlinkSync(run, join(slow, 'link'))
  // a symlink into the DEFAULT run dir (the hook process protects only those); dangling where it does not exist
  symlinkSync(RUN_DIRS[0], join(base, 'fastlink'))
  symlinkSync(RUN_DIRS[0], join(slow, 'run-alias'))
  savedHome = process.env.HOME
  process.env.HOME = join(base, 'home')
  token = join(process.env.HOME, '.marveen', 'support', 'support-access.token')
  mkdirSync(join(process.env.HOME, '.marveen', 'support'), { recursive: true })
  writeFileSync(token, 'harmless test fixture\n')
  symlinkSync(token, join(slow, 'file-alias'))
})
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  rmSync(base, { recursive: true, force: true })
})

// A resolver whose lookups under `prefix` never answer: the rest go to the real resolver child (with a deadline far
// enough off to start it under suite load), and the map is handed back at the deadline.
function stubResolver(prefix: string) {
  return (paths: string[], deadline: number) => new Promise<Map<string, string>>((done) => {
    const out = new Map<string, string>()
    void resolveInChild(paths.filter((p) => !p.startsWith(prefix)), Date.now() + 5000).then((m: Map<string, string>) => { for (const [k, v] of m) out.set(k, v) })
    setTimeout(() => done(out), Math.max(0, deadline - Date.now()))
  })
}

const BUDGET = 1500
async function decide(command: string, resolvePaths?: unknown, runDirs?: string[]) {
  const t0 = Date.now()
  const r = await gateDecisionAsync('Bash', { command }, { cwd: slow, resolveBudgetMs: BUDGET, ...(resolvePaths ? { resolvePaths } : {}), ...(runDirs ? { runDirs } : {}) })
  return { ...r, ms: Date.now() - t0 }
}

describe('incomplete resolver maps (fake paths, no filesystem lookups)', () => {
  const cwd = '/fake/pathgate/work'
  const runDirs = ['/fake/pathgate/protected/run-a', '/fake/pathgate/protected/run-b']
  const supportTokenPaths = ['/fake/pathgate/support/support-access.token']
  const alias = '/fake/pathgate/work/alias'
  const opts = { cwd, runDirs, supportTokenPaths }
  const input = { file_path: alias }

  it('an empty child result map denies', async () => {
    const r = await gateDecisionAsync('Read', input, { ...opts, resolvePaths: async () => new Map() })
    expect(r.verdict).toEqual({ deny: true, reason: 'resolution-incomplete' })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it.each([...runDirs, ...supportTokenPaths, cwd, alias])('a partial map missing only %s denies', async (missing) => {
    let calls = 0
    const resolvePaths = async (paths: string[]) => {
      calls++
      expect(paths).toContain(missing)
      return new Map(paths.filter((p) => p !== missing).map((p) => [p, p]))
    }
    const r = await gateDecisionAsync('Read', input, { ...opts, resolvePaths })
    expect(r).toEqual({ verdict: { deny: true, reason: 'resolution-incomplete' }, unresolved: 1 })
    expect(calls).toBe(1)
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['Read', { file_path: `${runDirs[0]}/fixture` }, {}, 'run-dir'],
    ['Read', { file_path: supportTokenPaths[0] }, {}, 'support-token'],
    ['Read', input, { cwd: runDirs[0] }, 'cwd'],
    ['Grep', { pattern: 'fixture', path: '/fake/pathgate/protected' }, {}, 'ancestor'],
    ['Grep', { pattern: 'fixture', path: '/fake/pathgate/support' }, {}, 'support-ancestor'],
    ['Bash', { command: 'MXD_AGENT=fixture true' }, {}, 'env'],
    ['Bash', { command: 'node /fake/gromzo-channel/dist/server.js' }, {}, 'entry'],
  ])('preserves a concrete denial with an incomplete map (%s, %s, %s => %s)', async (tool, toolInput, overrides, reason) => {
    const r = await gateDecisionAsync(tool, toolInput, { ...opts, ...overrides, resolvePaths: async () => new Map() })
    expect(r.verdict).toEqual({ deny: true, reason })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it.each([
    [`${runDirs[1]}/fixture`, 'run-dir'],
    [supportTokenPaths[0], 'support-token'],
  ])('preserves a resolved alias denial for %s when another required path is missing', async (target, reason) => {
    const resolvePaths = async (paths: string[]) => new Map(paths.filter((p) => p !== cwd)
      .map((p) => [p, p === alias ? target : p]))
    const r = await gateDecisionAsync('Read', input, { ...opts, resolvePaths })
    expect(r.verdict).toEqual({ deny: true, reason })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('allows a fully resolved benign path', async () => {
    const resolvePaths = async (paths: string[]) => new Map(paths.map((p) => [p, p]))
    expect(await gateDecisionAsync('Read', input, { ...opts, resolvePaths }))
      .toEqual({ verdict: { deny: false }, unresolved: 0 })
  })
})

describe('PATHGATESLOWFS1210: real paths against a deadline', () => {
  it('protected-file alias: fast resolution denies the same harmless fixture alias', async () => {
    const r = await gateDecisionAsync('Read', { file_path: join(slow, 'file-alias') }, {
      cwd: base, runDirs: [run], supportTokenPaths: [token], resolveBudgetMs: 5000,
    })
    expect(r).toEqual({ verdict: { deny: true, reason: 'support-token' }, unresolved: 0 })
  })

  it('protected-file alias: slow resolution must deny instead of allowing an unresolved alias', async () => {
    const r = await gateDecisionAsync('Read', { file_path: join(slow, 'file-alias') }, {
      cwd: base, runDirs: [run], supportTokenPaths: [token], resolveBudgetMs: BUDGET, resolvePaths: stubResolver(slow),
    })
    expect(r.unresolved).toBeGreaterThan(0)
    expect(r.verdict).toEqual({ deny: true, reason: 'resolution-incomplete' })
  })

  it('1. a lookup that never answers: denied inside the budget, the path counted as unresolved', async () => {
    const r = await decide(`ls ${slow}/docs`, stubResolver(slow), [run])
    expect(r.verdict).toEqual({ deny: true, reason: 'resolution-incomplete' })
    expect(r.unresolved).toBeGreaterThan(0)
    expect(r.ms).toBeLessThan(BUDGET + 1500)
  })

  it('2. a slowed path and a run-dir glob: denied on the pattern', async () => {
    const r = await decide(`ls ${slow}/docs /ru?/marv*-mxd/tok*`, stubResolver(slow))
    expect(r.verdict).toEqual({ deny: true, reason: 'run-dir' })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('3. a slowed path and a `..` path into the run dir: denied on the written form', async () => {
    const up = slow.split('/').filter(Boolean).map(() => '..').join('/')
    const r = await decide(`ls ${slow}/docs; cat ${slow}/${up}${run}/agent.sock`, stubResolver(slow), [run])
    expect(r.verdict).toEqual({ deny: true, reason: 'run-dir' })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('4. a symlink into the run dir: unresolved denies; fast lookup preserves the run-dir denial', async () => {
    const cmd = `cat ${slow}/link/agent.sock`
    const slowRun = await decide(cmd, stubResolver(slow), [run])
    expect(slowRun.verdict).toEqual({ deny: true, reason: 'resolution-incomplete' })
    expect(slowRun.unresolved).toBeGreaterThan(0)
    const fast = await gateDecisionAsync('Bash', { command: cmd }, { cwd: slow, runDirs: [run], resolveBudgetMs: 5000 })
    expect(fast.verdict).toEqual({ deny: true, reason: 'run-dir' })
    expect(fast.unresolved).toBe(0)
  })

  it('5. a harmless read on the slow drive: denied while required paths stay unresolved', async () => {
    const r = await decide(`ls ${slow}/docs && pdftotext ${slow}/docs/a.pdf - | head -40`, stubResolver(slow), [run])
    expect(r.verdict).toEqual({ deny: true, reason: 'resolution-incomplete' })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('in time, through the real resolver child, the answer is the synchronous one (no path left unresolved)', async () => {
    // a dangling symlink into the run dir: realpath fails, the lookup follows the link itself (as realDeep does)
    symlinkSync(join(run, 'tokens', 'not-yet'), join(base, 'dangling'))
    const opts = { cwd: slow, runDirs: [run] }
    const dangling = await gateDecisionAsync('Bash', { command: `cat ${base}/dangling` }, { ...opts, resolveBudgetMs: 5000 })
    expect(dangling).toEqual({ verdict: { deny: true, reason: 'run-dir' }, unresolved: 0 })
    const calls: [string, Record<string, unknown>][] = [
      ['Bash', { command: `cat ${base}/dangling` }],
      ['Bash', { command: `cat ${slow}/link/agent.sock` }],
      ['Bash', { command: `cd ${slow} && cat link/tokens/x` }],
      ['Bash', { command: `grep -r . ${join(base, 'run')}` }],
      ['Bash', { command: `ls ${slow}/li*/agent.sock` }],
      ['Bash', { command: `ls ${slow}/docs` }],
      ['Read', { file_path: `${slow}/link/agent.sock` }],
      ['Grep', { pattern: 'x', path: base }],
      ['Read', { file_path: `${slow}/docs/a.txt` }],
    ]
    for (const [tool, input] of calls) {
      const r = await gateDecisionAsync(tool, input, { ...opts, resolveBudgetMs: 5000 })
      expect(r.unresolved, JSON.stringify(input)).toBe(0)
      expect(r.verdict, JSON.stringify(input)).toEqual(gateDecision(tool, input, opts))
    }
  }, 30000)
})

// The hook as a process, as the launcher runs it. NODE_OPTIONS carries the preload into the hook AND its resolver
// child. On the slow drive every lookup first opens a FIFO nobody writes, so it holds a real thread: async lookups a
// pool thread, the synchronous realpath the main thread. A gate that resolved in its own process could not exit.
describe('PATHGATESLOWFS1210: the hook process on a drive whose lookups hang', () => {
  function setup(): { preload: string; pids: string } {
    const fifo = join(base, 'fifo')
    execFileSync('mkfifo', [fifo])
    const pids = join(base, 'child-pids')
    const f = join(base, 'hang-preload.mjs')
    writeFileSync(f, [
      "import fs from 'node:fs'",
      'const P = process.env.SLOW_PREFIX',
      `const FIFO = ${JSON.stringify(fifo)}`,
      // a resolver child (node -e) notes its pid, so the test can see it is gone afterwards
      `if (!process.argv[1]) fs.appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n')`,
      "for (const k of ['realpath', 'lstat', 'readlink']) {",
      '  const orig = fs.promises[k].bind(fs.promises)',
      "  fs.promises[k] = (p, ...a) => String(p).startsWith(P) ? fs.promises.open(FIFO, 'r').then(() => orig(p, ...a)) : orig(p, ...a)",
      '}',
      'const nat = fs.realpathSync.native',
      "fs.realpathSync.native = (p, ...a) => { if (String(p).startsWith(P)) fs.openSync(FIFO, 'r'); return nat(p, ...a) }",
      '',
    ].join('\n'))
    return { preload: f, pids }
  }
  function hook(command: string, toolName = 'Bash', cwd = slow) {
    const { preload, pids } = setup()
    const log = join(base, 'hook-errors.log')
    const t0 = Date.now()
    const r = spawnSync(process.execPath, [GATE], {
      input: JSON.stringify({ tool_name: toolName, tool_input: toolName === 'Bash' ? { command } : { file_path: command }, cwd }),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SLOW_PREFIX: slow, HOOK_ERRLOG_PATH: log, NODE_OPTIONS: `--import=${preload}` },
      encoding: 'utf-8',
      timeout: 9000,
      killSignal: 'SIGKILL',
    })
    const ms = Date.now() - t0
    const children = existsSync(pids) ? readFileSync(pids, 'utf-8').trim().split('\n').filter(Boolean).map(Number) : []
    return { r, ms, log: existsSync(log) ? readFileSync(log, 'utf-8') : '', children }
  }
  // A zombie is an exited child waiting for its parent to reap it (a VM's PID 1 can take over a second): kill(pid, 0)
  // still succeeds on it, so ask ps for the state; `ps` exits non-zero once the pid is gone.
  const alive = (pid: number) => {
    try { return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).trim().startsWith('Z') } catch { return false }
  }

  it('a harmless read: exit 0 with incomplete-resolution denial, inside the launcher limit, child gone, private log', () => {
    const { r, ms, log, children } = hook(`ls ${slow}/docs`)
    expect(r.signal).toBeNull()
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_MSG['resolution-incomplete'],
    })
    expect(ms).toBeLessThan(6000)
    expect(children.length).toBe(1)
    expect(children.filter(alive)).toEqual([])
    const lines = log.trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/\[mxd-path-gate\] resolution incomplete: Bash call, \d+ path\(s\) not resolved .*: deny$/)
    expect(log).not.toContain(slow)
  }, 15000)

  it.each(['run-alias/fixture', 'file-alias'])('an unresolved %s: dedicated denial, bounded exit and resolver cleanup', (alias) => {
    const { r, ms, log, children } = hook(join(slow, alias), 'Read', base)
    expect(r.signal).toBeNull()
    expect(r.status).toBe(0)
    expect(ms).toBeLessThan(6000)
    expect(JSON.parse(r.stdout).hookSpecificOutput).toEqual({
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_MSG['resolution-incomplete'],
    })
    expect(children).toHaveLength(1)
    expect(children.filter(alive)).toEqual([])
    expect(log).toMatch(/resolution incomplete: Read call, \d+ path\(s\) not resolved .*: deny\n$/)
    expect(log).not.toContain(slow)
    expect(log).not.toContain(token)
  }, 15000)

  it('a run-dir glob next to the hung path: denied in time, and the denial says the real path was not resolved', () => {
    const { r, ms, log } = hook(`ls ${slow}/docs /ru?/marv*-mxd/tok*`)
    expect(r.signal).toBeNull()
    expect(r.status).toBe(0)
    expect(ms).toBeLessThan(6000)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain(UNRESOLVED_NOTE.trim())
    expect(log).toMatch(/: deny\n$/)
  }, 15000)

  it('an env denial next to the hung path carries no unresolved-path sentence (no path decided it)', () => {
    const { r } = hook(`ls ${slow}/docs; MXD_AGENT=x true`)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).not.toContain(UNRESOLVED_NOTE.trim())
  }, 15000)

  it('five hung lookups do not hold back a fast one: a symlink into the run dir off the slow drive is still denied', () => {
    const hung = [1, 2, 3, 4, 5].map((i) => `${slow}/docs/f${i}`).join(' ')
    const { r, ms } = hook(`cat ${hung} ${base}/fastlink/agent.sock`)
    expect(r.status).toBe(0)
    expect(ms).toBeLessThan(6000)
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny')
  }, 15000)
})
