// PATHGATESLOWFS1210: the mxd path gate on a slow drive. A realpath on a cold rclone FUSE mount can take seconds; the
// gate resolves real paths against a deadline and, past it, decides on the written form. The cases (Dani, card 40723):
//   1. a path whose lookup hangs for 10 s: the gate decides inside its budget, and the hook process exits in time;
//   2. a slowed path + a run-dir glob: denied (the pattern needs no filesystem);
//   3. a slowed path + a `..` path into the run dir: denied (the written form, `..` resolved);
//   4. a slowed path + a symlink into the run dir: ALLOWED, the stated limit (the same symlink is denied when its lookup
//      is fast, so the allow comes from the budget, not from a blind spot);
//   5. a harmless read on the slow drive: allowed.
// The slow drive is a filesystem stub (in process) or a preload that slows fs (the hook as a process).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision, gateDecisionAsync, UNRESOLVED_NOTE } from '../../scripts/hooks/mxd-path-gate.mjs'
import { mkdtempSync, mkdirSync, promises as fsp, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const GATE = resolve(__dirname, '..', '..', 'scripts', 'hooks', 'mxd-path-gate.mjs')
const HANG_MS = 10_000

let base: string
let slow: string
let run: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pathgate-slow-')))
  slow = join(base, 'slowdrive')
  run = join(base, 'run', 'marveen-mxd')
  mkdirSync(join(slow, 'docs'), { recursive: true })
  mkdirSync(join(run, 'tokens'), { recursive: true })
  writeFileSync(join(run, 'agent.sock'), '')
  symlinkSync(run, join(slow, 'link'))
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

// fs.promises, with every lookup under the slow drive hanging for HANG_MS (the timer is unref'd: a test never waits on it)
function slowFs(prefix: string) {
  const hang = <T>(f: () => Promise<T>) => new Promise<T>((ok, no) => { setTimeout(() => f().then(ok, no), HANG_MS).unref() })
  const wrap = <A extends unknown[], T>(fn: (p: string, ...a: A) => Promise<T>) =>
    (p: string, ...a: A) => (String(p).startsWith(prefix) ? hang(() => fn(p, ...a)) : fn(p, ...a))
  return { realpath: wrap(fsp.realpath), lstat: wrap(fsp.lstat), readlink: wrap(fsp.readlink) }
}

const BUDGET = 300
async function decide(command: string, fs: unknown, runDirs?: string[]) {
  const t0 = Date.now()
  const r = await gateDecisionAsync('Bash', { command }, { cwd: slow, fs, resolveBudgetMs: BUDGET, ...(runDirs ? { runDirs } : {}) })
  return { ...r, ms: Date.now() - t0 }
}

describe('PATHGATESLOWFS1210: real paths against a deadline', () => {
  it('1. a lookup that hangs 10 s: decided inside the budget, allowed, the path counted as unresolved', async () => {
    const r = await decide(`ls ${slow}/docs`, slowFs(slow), [run])
    expect(r.verdict).toEqual({ deny: false })
    expect(r.unresolved).toBeGreaterThan(0)
    expect(r.ms).toBeLessThan(BUDGET + 1500)
  })

  it('2. a slowed path and a run-dir glob: denied on the pattern', async () => {
    const r = await decide(`ls ${slow}/docs /ru?/marv*-mxd/tok*`, slowFs(slow))
    expect(r.verdict).toEqual({ deny: true, reason: 'run-dir' })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('3. a slowed path and a `..` path into the run dir: denied on the written form', async () => {
    const up = slow.split('/').filter(Boolean).map(() => '..').join('/')
    const r = await decide(`ls ${slow}/docs; cat ${slow}/${up}${run}/agent.sock`, slowFs(slow), [run])
    expect(r.verdict).toEqual({ deny: true, reason: 'run-dir' })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('4. a symlink into the run dir on the slow drive: allowed (the stated limit); the same link with a fast lookup: denied', async () => {
    const cmd = `cat ${slow}/link/agent.sock`
    const slowRun = await decide(cmd, slowFs(slow), [run])
    expect(slowRun.verdict).toEqual({ deny: false })
    expect(slowRun.unresolved).toBeGreaterThan(0)
    const fast = await decide(cmd, fsp, [run])
    expect(fast.verdict).toEqual({ deny: true, reason: 'run-dir' })
    expect(fast.unresolved).toBe(0)
  })

  it('5. a harmless read on the slow drive: allowed', async () => {
    const r = await decide(`ls ${slow}/docs && pdftotext ${slow}/docs/a.pdf - | head -40`, slowFs(slow), [run])
    expect(r.verdict).toEqual({ deny: false })
    expect(r.unresolved).toBeGreaterThan(0)
  })

  it('in time, the answer is the synchronous one (no path left unresolved)', async () => {
    // a dangling symlink into the run dir: realpath fails, the lookup follows the link itself (as realDeep does)
    symlinkSync(join(run, 'tokens', 'not-yet'), join(base, 'dangling'))
    const dangling = await gateDecisionAsync('Bash', { command: `cat ${base}/dangling` }, { cwd: slow, runDirs: [run], resolveBudgetMs: 5000 })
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
      const opts = { cwd: slow, runDirs: [run] }
      const r = await gateDecisionAsync(tool, input, { ...opts, resolveBudgetMs: 5000 })
      expect(r.unresolved, JSON.stringify(input)).toBe(0)
      expect(r.verdict, JSON.stringify(input)).toEqual(gateDecision(tool, input, opts))
    }
  })
})

// The hook as a process, as the launcher runs it. The preload slows the slow drive for BOTH the async lookups (10 s,
// keeping the event loop busy, as a hung FUSE request does) and the synchronous realpath (a blocking 10 s wait), so a
// gate that still resolved synchronously would run past the launcher's limit.
describe('PATHGATESLOWFS1210: the hook process on a slow drive', () => {
  function preload(): string {
    const f = join(base, 'slow-preload.mjs')
    writeFileSync(f, [
      "import fs from 'node:fs'",
      'const P = process.env.SLOW_PREFIX',
      "for (const k of ['realpath', 'lstat', 'readlink']) {",
      '  const orig = fs.promises[k].bind(fs.promises)',
      `  fs.promises[k] = (p, ...a) => String(p).startsWith(P) ? new Promise((ok, no) => setTimeout(() => orig(p, ...a).then(ok, no), ${HANG_MS})) : orig(p, ...a)`,
      '}',
      'const nat = fs.realpathSync.native',
      `fs.realpathSync.native = (p, ...a) => { if (String(p).startsWith(P)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${HANG_MS}); return nat(p, ...a) }`,
      '',
    ].join('\n'))
    return f
  }
  function hook(command: string) {
    const log = join(base, 'hook-errors.log')
    const t0 = Date.now()
    const r = spawnSync(process.execPath, ['--import', preload(), GATE], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: slow }),
      env: { PATH: process.env.PATH, SLOW_PREFIX: slow, HOOK_ERRLOG_PATH: log },
      encoding: 'utf-8',
      timeout: 9000,
    })
    return { r, ms: Date.now() - t0, log: existsSync(log) ? readFileSync(log, 'utf-8') : '' }
  }

  it('a harmless read: exit 0, no denial, well inside the launcher limit, one log line without the command', () => {
    const { r, ms, log } = hook(`ls ${slow}/docs`)
    expect(r.signal).toBeNull()
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(ms).toBeLessThan(6000)
    const lines = log.trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/\[mxd-path-gate\] time budget: Bash call, \d+ path\(s\) not resolved .*: allow$/)
    expect(log).not.toContain(slow)
  }, 15000)

  it('a run-dir glob next to the slow path: denied in time, and the denial says the real path was not resolved', () => {
    const { r, ms, log } = hook(`ls ${slow}/docs /ru?/marv*-mxd/tok*`)
    expect(r.status).toBe(0)
    expect(ms).toBeLessThan(6000)
    const out = JSON.parse(r.stdout)
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain(UNRESOLVED_NOTE.trim())
    expect(log).toMatch(/: deny\n$/)
  }, 15000)
})
