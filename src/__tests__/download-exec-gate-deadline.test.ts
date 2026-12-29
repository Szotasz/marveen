// GATEDEADLINE1222. The download gate decides in a worker thread against a deadline of its own: a decision that never comes is
// a deny. A preload, loaded into the worker too, breaks the worker on purpose; nothing in a payload is ever run.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'

const HOOK = join(__dirname, '..', '..', 'scripts', 'hooks', 'download-exec-gate.mjs')
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'download-deadline-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const ledger = () => join(dir, 'ledger.jsonl')
const run = (command: string, { fault = '', env = {} }: { fault?: string; env?: Record<string, string> } = {}) => {
  const preload = join(dir, 'fault.mjs')
  writeFileSync(preload, `import { isMainThread } from 'node:worker_threads'\nif (!isMainThread) { ${fault} }\n`)
  const t0 = Date.now()
  const r = spawnSync(process.execPath, ['--import', preload, HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }),
    encoding: 'utf8',
    timeout: 40_000,
    env: { ...process.env, DOWNLOAD_EXEC_LEDGER_FILE: ledger(), DOWNLOAD_EXEC_ALLOWED_FILE: join(dir, 'none.json'), ...env },
  })
  return { status: r.status, stderr: r.stderr, ms: Date.now() - t0 }
}

describe('a decision that never comes is a deny', () => {
  it('a decision that hangs is denied at the deadline', () => {
    const r = run('ls', { fault: 'for (;;) {}', env: { DOWNLOAD_EXEC_GATE_DEADLINE_MS: '400' } })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('decision exceeded 400 ms')
  }, 60_000)

  it.each([['', 'is 5 seconds'], ['30000', 'cannot be raised by the environment']])('the deadline (%s) %s', (ms) => {
    const r = run('ls', { fault: 'for (;;) {}', env: { DOWNLOAD_EXEC_GATE_DEADLINE_MS: ms } })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('decision exceeded 5000 ms')
  }, 60_000)

  it.each([
    ['ends without a word', 'process.exit(0)', 'without a verdict'],
    ['throws', "throw new Error('broken worker')", 'broken worker'],
    ['answers with something else', "const { parentPort } = await import('node:worker_threads'); parentPort.postMessage({ verdict: { allow: 'yes' } }); for (;;) {}", 'malformed verdict'],
    ['allows without a list for the ledger', "const { parentPort } = await import('node:worker_threads'); parentPort.postMessage({ verdict: { allow: true } }); for (;;) {}", 'malformed verdict'],
  ])('a worker that %s is a deny', (_n, fault, says) => {
    const r = run('ls', { fault })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain(says)
  }, 60_000)
})

describe('a decision that comes stands as before', () => {
  it('a plain command passes', () => { expect(run('ls -la').status).toBe(0) }, 60_000)

  it('a denied command is denied with its reason', () => {
    const r = run('npx -y some-package')
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('some-package')
  }, 60_000)

  it('a download is recorded in the ledger, a relative path under the directory of the call', () => {
    expect(run('gh gist view abc --raw > f.txt').status).toBe(0)
    expect(existsSync(ledger()) && readFileSync(ledger(), 'utf8')).toContain(`${basename(dir)}/f.txt"`)
  }, 60_000)
})

// the readings of one command walk the same folders: read each time, a real command with a few globs came near the deadline
it('a decision reads a folder once, whatever number of its words and readings walk it', () => {
  for (const d of ['a', 'b']) mkdirSync(join(dir, 'chk', d), { recursive: true })
  const got = join(dir, 'got.sh'); writeFileSync(got, ''); writeFileSync(ledger(), JSON.stringify({ path: got }) + '\n')
  const count = join(dir, 'reads.json')
  const r = run(`S='x[1]'; for i in 0 1; do ls chk/*/$i.png chk/\${S}_*/$i.txt; done; cat chk/*/z`, { fault: `
    const fs = (await import('node:fs')).default
    const { syncBuiltinESMExports } = await import('node:module')
    const read = fs.readdirSync
    const n = {}
    fs.readdirSync = (d, o) => { n[d] = (n[d] ?? 0) + 1; fs.writeFileSync(${JSON.stringify(count)}, JSON.stringify(n)); return read(d, o) }
    syncBuiltinESMExports()` })
  expect(r.status).toBe(0)
  const reads: Record<string, number> = JSON.parse(readFileSync(count, 'utf8'))
  const chk = Object.keys(reads).filter((d) => d.endsWith('/chk'))
  expect(chk.length).toBeGreaterThan(0)
  expect(chk.map((d) => reads[d])).toEqual(chk.map(() => 1))
}, 60_000)
