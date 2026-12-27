import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { detectPaneState, isReadyForPrompt } from '../pane-state.js'

// Issue #3490: under codexSandbox=relay the launcher checks, in the pane, the
// bwrap that Codex would take (the first on PATH it does not skip; Codex probes
// only that one, and on a failed probe uses its bundled bwrap instead of the next
// candidate) and stops when it lacks --argv0 or cannot be checked. No real bwrap:
// every bwrap here is a stub on a PATH the test builds itself.
const launcher = resolve('scripts/codex-agent.sh')
const BASH = '/bin/bash'
const OLD_HELP = 'usage: bwrap [OPTIONS...] [--] COMMAND\n    --as-pid-1 x\n    --perms OCTAL y\n'
const NEW_HELP = `${OLD_HELP}    --argv0 VALUE z\n`
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'codex-relay-bwrap-'))
  dirs.push(d)
  return d
}
function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
// A PATH of our own: system tools the launcher needs, a uname stub, and optionally a bwrap stub.
// front: extra PATH directories ahead of everything else, built by the test.
function setup(opts: { bwrap?: string, os?: string, bwrapInWorkspace?: boolean, front?: (root: string, workspace: string) => string[], noReadlink?: boolean } = {}) {
  const root = scratch()
  const tools = join(root, 'tools')
  const workspace = join(root, 'workspace')
  mkdirSync(tools)
  mkdirSync(workspace)
  for (const tool of ['dirname', 'sleep', 'touch', 'mktemp', 'rm', ...(opts.noReadlink ? [] : ['readlink'])]) {
    symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).trim(), join(tools, tool))
  }
  script(join(tools, 'uname'), `echo ${opts.os ?? 'Linux'}`)
  const pathDirs = [tools]
  if (opts.bwrap !== undefined) {
    const bin = opts.bwrapInWorkspace ? join(workspace, 'bin') : join(root, 'bwrap-bin')
    mkdirSync(bin)
    script(join(bin, 'bwrap'), opts.bwrap)
    pathDirs.unshift(bin)
  }
  if (opts.front) pathDirs.unshift(...opts.front(root, workspace))
  const ran = join(root, 'codex-ran')
  const codex = script(join(root, 'codex'), `echo started > '${ran}'`)
  return { root, workspace, codex, ran, env: { PATH: pathDirs.join(':'), HOME: root } }
}
const helpOf = (text: string) => `printf '%s' '${text}'`

function runToEnd(mode: string, s: ReturnType<typeof setup>) {
  return spawnSync(BASH, [launcher, mode, s.codex], { cwd: s.workspace, env: s.env, encoding: 'utf-8', timeout: 20000 })
}

// A stopped pane holds; collect its stderr until the marker shows, then hand back the child.
async function startHeld(s: ReturnType<typeof setup>, marker: string) {
  const child = spawn(BASH, [launcher, '--run-relay', s.codex], { cwd: s.workspace, env: s.env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise<{ code: number | null, signal: NodeJS.Signals | null }>(res => child.on('exit', (code, signal) => res({ code, signal })))
  const deadline = Date.now() + 15000
  // The launcher writes its message line by line: wait for the last line too, or a busy machine reads only the first.
  const whole = () => stderr.includes(marker) && stderr.includes('Text typed here is not run.')
  while (!whole() && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
  return { child, exited, stderr: () => stderr }
}

describe('codex-agent.sh --run-relay bwrap check (#3490)', () => {
  it('stops before Codex when the bwrap Codex would take lacks --argv0', async () => {
    const s = setup({ bwrap: helpOf(OLD_HELP) })
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNSUPPORTED')
    expect(held.stderr().split('\n')[0]).toBe('CODEX_RELAY_BWRAP_UNSUPPORTED')
    expect(held.stderr()).toContain(join(s.root, 'bwrap-bin', 'bwrap'))
    expect(held.stderr()).not.toContain('--as-pid-1') // the probe output itself is never printed
    await new Promise(r => setTimeout(r, 500))
    expect(held.child.exitCode).toBeNull()
    expect(existsSync(s.ran)).toBe(false)
    held.child.kill('SIGTERM')
    expect(await held.exited).toEqual({ code: 0, signal: null })
    expect(existsSync(s.ran)).toBe(false)
  })

  it('does not run text typed into the stopped pane, and Ctrl-C does not end it', async () => {
    const s = setup({ bwrap: helpOf(OLD_HELP) })
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNSUPPORTED')
    const typed = join(s.root, 'typed-ran')
    // The held pane closes its stdin (exec </dev/null), so the write may meet a closed pipe: that EPIPE is
    // the pane refusing input, not a failure. Any other stream error still fails the test below.
    const stdinErrors: NodeJS.ErrnoException[] = []
    held.child.stdin.on('error', (e: NodeJS.ErrnoException) => { stdinErrors.push(e) })
    held.child.stdin.write(`touch '${typed}'\n`)
    held.child.kill('SIGINT')
    await new Promise(r => setTimeout(r, 500))
    expect(held.child.exitCode).toBeNull()
    held.child.kill('SIGHUP')
    expect(await held.exited).toEqual({ code: 0, signal: null })
    expect(existsSync(typed)).toBe(false)
    expect(existsSync(s.ran)).toBe(false)
    expect(stdinErrors.filter(e => e.code !== 'EPIPE')).toEqual([])
  })

  it.each([
    ['prints nothing', 'exit 0'],
    ['cannot be executed by its interpreter', 'exec /nonexistent/interpreter'],
  ])('stops as undecided when the bwrap probe %s', async (_name, body) => {
    const s = setup({ bwrap: body })
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNDECIDED')
    expect(held.stderr().split('\n')[0]).toBe('CODEX_RELAY_BWRAP_UNDECIDED')
    await new Promise(r => setTimeout(r, 500))
    expect(held.child.exitCode).toBeNull()
    expect(existsSync(s.ran)).toBe(false)
    held.child.kill('SIGTERM')
    await held.exited
    expect(existsSync(s.ran)).toBe(false)
  })

  it('stops as undecided when the bwrap probe hangs, within the probe limit', async () => {
    const s = setup({ bwrap: 'sleep 60' })
    const started = Date.now()
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNDECIDED')
    expect(held.stderr().split('\n')[0]).toBe('CODEX_RELAY_BWRAP_UNDECIDED')
    expect(Date.now() - started).toBeLessThan(12000)
    await new Promise(r => setTimeout(r, 500))
    expect(held.child.exitCode).toBeNull()
    held.child.kill('SIGTERM')
    await held.exited
    expect(existsSync(s.ran)).toBe(false)
  }, 20000)

  it.each([
    ['a bwrap that knows --argv0', { bwrap: helpOf(NEW_HELP) }],
    ['no bwrap on PATH (Codex uses the one it ships with)', {}],
    ['a bwrap whose --help Codex would not accept (no --as-pid-1)', { bwrap: helpOf('usage: bwrap\n    --perms OCTAL\n') }],
    ['an old bwrap inside the workspace, which Codex skips', { bwrap: helpOf(OLD_HELP), bwrapInWorkspace: true }],
    ['an old bwrap on a host that is not Linux', { bwrap: helpOf(OLD_HELP), os: 'Darwin' }],
  ])('starts Codex with %s', (_name, opts) => {
    const s = setup(opts)
    const result = runToEnd('--run-relay', s)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(s.ran)).toBe(true)
  })

  // Two candidates on PATH: what Codex does with the first decides which one is checked.
  const bwrapIn = (dir: string, help: string) => { mkdirSync(dir, { recursive: true }); script(join(dir, 'bwrap'), helpOf(help)); return dir }
  const linkIn = (dir: string, target: string) => { mkdirSync(dir, { recursive: true }); symlinkSync(target, join(dir, 'bwrap')); return dir }

  it('a first bwrap Codex would not accept is the end of the search: an old one behind it is not taken', () => {
    const s = setup({ front: root => [bwrapIn(join(root, 'first'), 'usage: bwrap\n    --perms OCTAL\n'), bwrapIn(join(root, 'second'), OLD_HELP)] })
    const result = runToEnd('--run-relay', s)
    expect(result.stderr).toBe('')
    expect(existsSync(s.ran)).toBe(true)
  })

  it('a link into the workspace is skipped like a bwrap there, and the old one behind it stops Codex', async () => {
    const s = setup({
      front: (root, workspace) => {
        bwrapIn(join(workspace, 'tools'), NEW_HELP)
        return [linkIn(join(root, 'linked'), join(workspace, 'tools', 'bwrap')), bwrapIn(join(root, 'second'), OLD_HELP)]
      },
    })
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNSUPPORTED')
    expect(held.stderr()).toContain(join(s.root, 'second', 'bwrap'))
    held.child.kill('SIGTERM')
    await held.exited
    expect(existsSync(s.ran)).toBe(false)
  })

  it('a link to an old bwrap outside the workspace is the one checked', async () => {
    const s = setup({
      front: root => {
        bwrapIn(join(root, 'real'), OLD_HELP)
        return [linkIn(join(root, 'linked'), join(root, 'real', 'bwrap')), bwrapIn(join(root, 'second'), NEW_HELP)]
      },
    })
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNSUPPORTED')
    expect(held.stderr()).toContain(join(s.root, 'linked', 'bwrap'))
    held.child.kill('SIGTERM')
    await held.exited
    expect(existsSync(s.ran)).toBe(false)
  })

  it('a link that cannot be resolved stops as undecided', async () => {
    const s = setup({
      noReadlink: true,
      front: root => {
        bwrapIn(join(root, 'real'), NEW_HELP)
        return [linkIn(join(root, 'linked'), join(root, 'real', 'bwrap'))]
      },
    })
    const held = await startHeld(s, 'CODEX_RELAY_BWRAP_UNDECIDED')
    expect(held.stderr()).toContain(join(s.root, 'linked', 'bwrap'))
    held.child.kill('SIGTERM')
    await held.exited
    expect(existsSync(s.ran)).toBe(false)
  })

  it('does not check bwrap outside the relay profile', () => {
    const s = setup({ bwrap: helpOf(OLD_HELP) })
    const result = runToEnd('--run', s)
    expect(result.status).toBe(0)
    expect(existsSync(s.ran)).toBe(true)
  })
})

describe('codex-agent.sh compose mode picks the relay run mode (#3490)', () => {
  it.each([
    ['relay', '--run-relay'],
    ['full-access', '--run'],
    ['', '--run'],
  ])('MARVEEN_CODEX_SANDBOX=%s composes %s', (profile, mode) => {
    const s = setup()
    const codex = script(join(s.root, 'codex-version'), 'echo "codex-cli 0.172.0"')
    const result = spawnSync(BASH, [launcher, '/opt/codex-home', '/opt/agents/x'], {
      encoding: 'utf-8', env: { ...process.env, MARVEEN_CODEX_BIN: codex, MARVEEN_CODEX_SANDBOX: profile },
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(` ${mode} `)
    expect(result.stdout).not.toContain(mode === '--run' ? '--run-relay' : ' --run ')
  })
})

describe('a stopped relay pane is not an empty composer (#3490)', () => {
  // Fixed shape: the launcher's own lines as the pane shows them, then a line
  // the router typed into it (the tty echoes it; nothing reads it).
  const stopped = [
    'CODEX_RELAY_BWRAP_UNSUPPORTED',
    'Codex was not started: the bubblewrap at /usr/bin/bwrap does not support --argv0. With it, Codex would start its sandbox helper from the Codex home, which the relay profile hides, and the agent would stop right after starting.',
    "To fix: install a bubblewrap that supports --argv0, or take /usr/bin/bwrap off the agent's PATH so Codex uses the bubblewrap it ships with. Then restart the agent.",
    'This pane stays open until the agent is stopped. Text typed here is not run.',
  ]
  it.each([
    ['as drawn', stopped],
    ['with a typed line echoed below', [...stopped, '[Uzenet @samu-tol]: hello']],
  ])('reads %s as neither idle nor ready', (_name, lines) => {
    const pane = `${lines.join('\n')}\n\n\n`
    expect(detectPaneState(pane)).not.toBe('idle')
    expect(isReadyForPrompt(pane)).toBe(false)
  })
})
