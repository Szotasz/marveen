import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { failClosedGateRun, GATE_FAIL_CLOSED_TAG, GATE_LAUNCHER_REL, gateLauncherDeadlineSec } from '../web/agent-scaffold.js'

// HOOKFAILCLOSED1202: scripts/hooks/gate-run.sh, the launcher every gate runs through inside the fail-closed tail.
// Claude Code blocks a tool call only on exit 2 or on exit 0 with a deny on stdout; exit 1, a signal, a missing
// command, invalid output and its own hook timeout all let the call through (measured on 2.1.333). These tests run
// the WIRED command (failClosedGateRun around the launcher) on stand-in gates in a scratch install, under both
// shells a hook can meet: /bin/sh (bash 3.2 on macOS, dash on Debian/Ubuntu) and bash.

const REPO = join(__dirname, '..', '..')
const SHELLS = ['/bin/sh', '/bin/bash']
const HOOK_TIMEOUT = 5 // -> launcher deadline 2 s, coreutils timeout (where present) 3 s

let base: string
let inst: string // the scratch install: scripts/hooks/gate-run.sh + store/
let tmpd: string // TMPDIR for the launcher, to see that it leaves nothing behind
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'gate-run-'))
  inst = join(base, 'install')
  tmpd = join(base, 'tmp')
  mkdirSync(join(inst, 'scripts', 'hooks'), { recursive: true })
  mkdirSync(join(inst, 'store'), { recursive: true })
  mkdirSync(tmpd)
  copyFileSync(join(REPO, GATE_LAUNCHER_REL), join(inst, GATE_LAUNCHER_REL))
})
afterAll(() => { rmSync(base, { recursive: true, force: true }) })

const V2 = () => join(inst, 'store', '.gate-run-v2')
const FAILOPEN = () => join(inst, 'store', '.gate-crash-failopen')
const LOG = () => join(inst, 'store', 'hook-errors.log')
const setMarker = (p: string, on: boolean) => { if (on) writeFileSync(p, ''); else rmSync(p, { force: true }) }

// The verdict mark a shipped gate leaves as the first step of its main branch (HOOKVERDICT1202), in sh: the same rule as
// fleet-freeze-gate.sh (only into the launcher's own empty verdict file).
const MARK = `case \${GATE_VERDICT_FILE-} in */gate-run.*/verdict) [ -f "$GATE_VERDICT_FILE" ] && [ ! -s "$GATE_VERDICT_FILE" ] && printf 'entered %s\\n' "\${GATE_VERDICT_NONCE-}" >>"$GATE_VERDICT_FILE" ;; esac`

function gate(name: string, body: string, opts: { mark?: boolean } = {}): string {
  const p = join(inst, 'scripts', 'hooks', name)
  writeFileSync(p, `#!/bin/sh\n${opts.mark === false ? '' : MARK + '\n'}${body}\n`)
  chmodSync(p, 0o755)
  return p
}

function wired(gatePath: string, root = inst): string {
  return failClosedGateRun(`/bin/sh "${gatePath}"`, 'stand-in.sh', HOOK_TIMEOUT, root)
}

function run(shell: string, command: string, input = '{}', extraEnv: NodeJS.ProcessEnv = {}) {
  const t0 = Date.now()
  const r = spawnSync(shell, ['-c', command], {
    input, encoding: 'utf-8', timeout: 30_000,
    env: { ...process.env, TMPDIR: tmpd, CLAUDE_PROJECT_DIR: inst, ...extraEnv },
  })
  return { rc: r.status, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0 }
}

const DENY_JSON = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'x' } })

describe('gate-run.sh, switched OFF (no store/.gate-run-v2): the gate runs exactly as before', () => {
  for (const shell of SHELLS) {
    it(`${shell}: rc, stdout and the environment are the gate's own`, () => {
      setMarker(V2(), false)
      const g = gate('env-off.sh', 'cat >/dev/null; echo "OSSL=${OPENSSL_CONF-unset}"; exit 0')
      const r = run(shell, wired(g), '{}', { OPENSSL_CONF: '/x' })
      expect(r.rc).toBe(0)
      expect(r.stdout.trim()).toBe('OSSL=/x')
      const crash = run(shell, wired(gate('crash-off.sh', 'exit 1')))
      expect(crash.rc).toBe(2) // the outer tail, as before
      expect(crash.stderr).toContain(GATE_FAIL_CLOSED_TAG)
    })
  }
})

describe('gate-run.sh, switched ON', () => {
  beforeAll(() => { setMarker(V2(), true); setMarker(FAILOPEN(), false) })
  afterAll(() => { setMarker(V2(), false) })

  for (const shell of SHELLS) {
    describe(shell, () => {
      it('the decisions a gate MAKES pass through unchanged: allow, exit 2 with its reason, exit 0 with a deny JSON', () => {
        expect(run(shell, wired(gate('allow.sh', 'cat >/dev/null; exit 0'))).rc).toBe(0)
        const d2 = run(shell, wired(gate('deny2.sh', 'cat >/dev/null; echo "nem szabad" >&2; exit 2')))
        expect(d2.rc).toBe(2)
        expect(d2.stderr).toContain('nem szabad')
        expect(d2.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
        const dj = run(shell, wired(gate('denyjson.sh', `cat >/dev/null; printf '%s' '${DENY_JSON}'; exit 0`)))
        expect(dj.rc).toBe(0)
        expect(dj.stdout.trim()).toBe(DENY_JSON)
      })

      it('the payload reaches the gate byte for byte on stdin', () => {
        const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: "echo 'a b' \"$HOME\" `x` \\ éő" } }) + '\n'
        const g = gate('echo.sh', 'cat')
        const r = run(shell, wired(g), payload)
        expect(r.rc).toBe(0)
        expect(r.stdout).toBe(payload)
      })

      const failures: [string, string][] = [
        ['exit 1', 'cat >/dev/null; exit 1'],
        ['exit 134 (abort)', 'cat >/dev/null; kill -ABRT $$'],
        ['SIGKILL', 'cat >/dev/null; kill -KILL $$'],
        ['SIGSEGV', 'cat >/dev/null; kill -SEGV $$'],
        ['exit 3', 'cat >/dev/null; exit 3'],
      ]
      for (const [label, body] of failures) {
        it(`a gate that FAILS (${label}) blocks, says the gate failed, and logs one line`, () => {
          rmSync(LOG(), { force: true })
          const r = run(shell, wired(gate(`f-${label.replace(/\W+/g, '')}.sh`, body)))
          expect(r.rc).toBe(2)
          expect(r.stderr).toContain(GATE_FAIL_CLOSED_TAG)
          expect(r.stderr).toContain('a KAPU hibazott')
          expect(readFileSync(LOG(), 'utf-8')).toMatch(/\[gate-run\] stand-in\.sh: fail-closed: rc=\d+/)
        })
      }

      it('a missing gate file blocks', () => {
        // node on a missing file exits 1, as a real node gate would (a shell running a missing script exits 2 on dash
        // and 127 on bash: 2 blocks by itself, so it would not show the fail-closed path)
        const missing = join(inst, 'scripts', 'hooks', 'nincs-ilyen.mjs')
        const r = run(shell, failClosedGateRun(`"${process.execPath}" "${missing}"`, 'nincs-ilyen.mjs', HOOK_TIMEOUT, inst))
        expect(r.rc).toBe(2)
        expect(r.stderr).toContain(GATE_FAIL_CLOSED_TAG)
      })

      it('a gate that hangs is denied at the launcher deadline, inside the hook timeout, with the reason logged', () => {
        rmSync(LOG(), { force: true })
        const r = run(shell, wired(gate('hang.sh', 'cat >/dev/null; /bin/sleep 30')))
        expect(r.rc).toBe(2)
        expect(r.ms).toBeLessThan((HOOK_TIMEOUT - 0.5) * 1000)
        expect(r.stderr).toContain('hatarido')
        expect(readFileSync(LOG(), 'utf-8')).toContain('fail-closed: hatarido')
      })

      it('the deadline holds without coreutils timeout on the PATH (a macOS that ships none)', () => {
        // An empty directory as the whole PATH, so no host can put a timeout on it: macOS 27.2.1 ships /usr/bin/timeout
        // and a Linux has the coreutils one there, so "/usr/bin:/bin" shows this case only on a macOS without one. The
        // tail, the launcher and this stand-in gate call every tool by its absolute path and need nothing from the PATH.
        const PATH = join(base, 'empty-path')
        mkdirSync(PATH, { recursive: true })
        const noTimeout = spawnSync('/bin/sh', ['-c', 'command -v timeout'], { env: { PATH } }).status !== 0
        const r = run(shell, wired(gate('hang-nt.sh', '/bin/cat >/dev/null; /bin/sleep 30')), '{}', { PATH })
        expect(r.rc).toBe(2)
        expect(r.ms).toBeLessThan((HOOK_TIMEOUT - 0.5) * 1000)
        expect(r.stderr).toContain('hatarido')
        expect(noTimeout).toBe(true) // the case this test exists for, now on every host
      })

      it('a hung gate with a child still answers in time: the child never holds the hook\'s pipe open', () => {
        const pidFile = join(base, `child-${shell.replace(/\W/g, '')}.pid`)
        rmSync(pidFile, { force: true })
        const r = run(shell, wired(gate('hang-child.sh', `cat >/dev/null; /bin/sleep 30 & echo $! > "${pidFile}"; /bin/sleep 30`)))
        expect(r.rc).toBe(2)
        expect(r.ms).toBeLessThan((HOOK_TIMEOUT - 0.5) * 1000)
        const child = Number(readFileSync(pidFile, 'utf-8').trim())
        const alive = spawnSync('/bin/sh', ['-c', `kill -0 ${child}`]).status === 0
        // With job control (bash, the macOS /bin/sh) the deadline ends the gate's process group. dash has no job
        // control without a tty, so there only the gate is ended; the child is cleaned up here.
        // the launcher's own test: is "m" in $- after set -m (dash turns it off while still exiting 0)
        // asked of /bin/sh, which runs the launcher whatever shell runs the tail around it (dash on Debian/Ubuntu)
        const shellHasJobControl = spawnSync('/bin/sh', ['-c', 'set -m 2>/dev/null; case $- in *m*) echo y ;; esac'], { encoding: 'utf-8' }).stdout.trim() === 'y'
        if (shellHasJobControl) expect(alive).toBe(false)
        else expect(r.stderr).toContain('gyerekfolyamata eletben maradhatott')
        if (alive) spawnSync('/bin/sh', ['-c', `kill ${child}`])
      })

      it('the gate starts from a clean environment: interpreter-steering variables never reach it, the allowlist does', () => {
        const g = gate('env.sh', 'cat >/dev/null; for v in OPENSSL_CONF NODE_OPTIONS BASH_ENV PYTHONPATH DYLD_INSERT_LIBRARIES LD_PRELOAD CREDENTIAL_GATE_MODE NEM_LISTAZOTT_VALTOZO PATH HOME CLAUDE_PROJECT_DIR MARVEEN_AGENT_NAME; do eval "x=\\${$v-unset}"; [ "$x" = unset ] && echo "$v=unset" >&2 || echo "$v=set" >&2; done')
        const r = run(shell, wired(g), '{}', {
          OPENSSL_CONF: '/x', NODE_OPTIONS: '--require /x', BASH_ENV: '/x', PYTHONPATH: '/x',
          DYLD_INSERT_LIBRARIES: '/x', LD_PRELOAD: '/x', CREDENTIAL_GATE_MODE: 'off', MARVEEN_AGENT_NAME: 'geri', NEM_LISTAZOTT_VALTOZO: '1',
        })
        expect(r.rc).toBe(0)
        const seen = Object.fromEntries(r.stderr.trim().split('\n').filter((l) => /^[A-Z_]+=(set|unset)$/.test(l)).map((l) => l.split('=')))
        for (const v of ['OPENSSL_CONF', 'NODE_OPTIONS', 'BASH_ENV', 'PYTHONPATH', 'DYLD_INSERT_LIBRARIES', 'LD_PRELOAD', 'CREDENTIAL_GATE_MODE', 'NEM_LISTAZOTT_VALTOZO']) {
          expect(seen[v], v).toBe('unset')
        }
        for (const v of ['PATH', 'HOME', 'CLAUDE_PROJECT_DIR', 'MARVEEN_AGENT_NAME']) expect(seen[v], v).toBe('set')
      })

      it('a bare python3 is never taken from the agent\'s PATH: a planted one does not run instead of the gate', () => {
        const fake = join(base, `fakebin-${shell.replace(/\W/g, '')}`)
        mkdirSync(fake, { recursive: true })
        const hit = join(fake, 'ran')
        rmSync(hit, { force: true })
        writeFileSync(join(fake, 'python3'), `#!/bin/sh\n: > "${hit}"\nexit 0\n`)
        chmodSync(join(fake, 'python3'), 0o755)
        const py = join(inst, 'scripts', 'hooks', 'pydeny.py')
        writeFileSync(py, 'import sys\nsys.stdin.read()\nsys.stderr.write("valodi kapu\\n")\nsys.exit(2)\n')
        const cmd = failClosedGateRun(`python3 -I -S "${py}"`, 'pydeny.py', HOOK_TIMEOUT, inst)
        const r = run(shell, cmd, '{}', { PATH: `${fake}:${process.env.PATH}` })
        expect(existsSync(hit)).toBe(false)
        expect(r.rc).toBe(2)
        expect(r.stderr).toContain('valodi kapu')
      })

      it('the python3 the dashboard recorded (store/.hook-python) is the one that runs', () => {
        const rec = join(base, `recbin-${shell.replace(/\W/g, '')}`)
        mkdirSync(rec, { recursive: true })
        writeFileSync(join(rec, 'python3'), `#!/bin/sh\n${MARK}\ncat >/dev/null\necho '{"rec":"rogzitett"}'\nexit 0\n`)
        chmodSync(join(rec, 'python3'), 0o755)
        writeFileSync(join(inst, 'store', '.hook-python'), `${join(rec, 'python3')}\n`)
        try {
          const r = run(shell, failClosedGateRun(`python3 -I -S "${join(inst, 'scripts', 'hooks', 'x.py')}"`, 'x.py', HOOK_TIMEOUT, inst))
          expect(r.stdout.trim()).toBe('{"rec":"rogzitett"}')
        } finally {
          rmSync(join(inst, 'store', '.hook-python'), { force: true })
        }
      })

      it('the log line never carries the payload', () => {
        rmSync(LOG(), { force: true })
        const secret = 'PAYLOAD-MARKER-ne-keruljon-a-naploba-7c1e'
        // the gate echoes the payload on both streams before it fails, so only the launcher's own discipline keeps it out
        run(shell, wired(gate('crash-secret.sh', 'p=$(cat); echo "$p"; echo "$p" >&2; exit 1')), JSON.stringify({ tool_input: { command: secret } }))
        expect(readFileSync(LOG(), 'utf-8')).not.toContain(secret)
      })

      it('the emergency switch lets a FAILED gate through (logged), never one that decided', () => {
        setMarker(FAILOPEN(), true)
        try {
          rmSync(LOG(), { force: true })
          const crash = run(shell, wired(gate('crash-fo.sh', 'cat >/dev/null; exit 1')))
          expect(crash.rc).toBe(0)
          expect(crash.stderr).toContain('VESZ-KAPCSOLO BE')
          expect(readFileSync(LOG(), 'utf-8')).toContain('FAIL-OPEN')
          rmSync(LOG(), { force: true })
          expect(run(shell, wired(gate('allow-fo.sh', 'cat >/dev/null; exit 0'))).rc).toBe(0)
          expect(readFileSync(LOG(), 'utf-8')).toContain('VESZ-KAPCSOLO BE') // even a run where nothing failed
          expect(run(shell, wired(gate('deny2-fo.sh', 'cat >/dev/null; exit 2'))).rc).toBe(2)
          const dj = run(shell, wired(gate('denyjson-fo.sh', `cat >/dev/null; printf '%s' '${DENY_JSON}'; exit 0`)))
          expect(dj.stdout.trim()).toBe(DENY_JSON)
        } finally {
          setMarker(FAILOPEN(), false)
        }
      })

      it('leaves no temp directory behind', () => {
        expect(readdirSync(tmpd)).toEqual([])
      })
    })
  }

  it('reached through a symlinked install path, the launcher still finds the install\'s own markers', () => {
    const link = join(base, 'link with space')
    if (!existsSync(link)) symlinkSync(inst, link)
    const g = gate('crash-link.sh', 'cat >/dev/null; exit 1')
    rmSync(LOG(), { force: true })
    const r = run('/bin/sh', wired(join(link, 'scripts', 'hooks', 'crash-link.sh'), link))
    expect(g).toBeTruthy()
    expect(r.rc).toBe(2)
    expect(readFileSync(LOG(), 'utf-8')).toContain('fail-closed')
  })

  it('a broken call to the launcher itself blocks: too few arguments, a relative path, a bad deadline', () => {
    const l = join(inst, GATE_LAUNCHER_REL)
    for (const cmd of [`/bin/sh "${l}" x 3`, `cd "${inst}" && /bin/sh ${GATE_LAUNCHER_REL} x 3 /bin/true`, `/bin/sh "${l}" x 3s /bin/true`]) {
      expect(spawnSync('/bin/sh', ['-c', cmd], { input: '{}' }).status, cmd).toBe(2)
    }
  })

  it('the launcher deadline sits inside the coreutils one, which sits inside the hook timeout', () => {
    for (const t of [5, 10, 15, 120]) {
      const cmd = failClosedGateRun('/bin/true', 'x.sh', t, '/i')
      expect(cmd).toContain(`gate-run.sh" gate=x.sh mark ${gateLauncherDeadlineSec(t)} /bin/true`)
      expect(gateLauncherDeadlineSec(t)).toBeLessThan(t - 1)
    }
  })
})

// The real db-write-gate under a broken OPENSSL_CONF (the #3270 lead): raw, node aborts before deciding (rc 134);
// switched on, the launcher drops the variable and the gate decides exactly as it does without it.
describe('a real gate under a hostile environment variable', () => {
  it('db-write-gate with a broken OPENSSL_CONF decides the same as without it', () => {
    const conf = join(base, 'openssl-broken.cnf')
    writeFileSync(conf, 'openssl_conf = c\nnodejs_conf = c\n[c]\nproviders = p\n[p]\nx = xs\n[xs]\nmodule = /nonexistent/x.so\nactivate = 1\n')
    const gatePath = join(REPO, 'scripts', 'hooks', 'db-write-gate.mjs')
    const cmd = failClosedGateRun(`"${process.execPath}" "${gatePath}"`, 'db-write-gate.mjs', 10, inst)
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'sqlite3 store/claudeclaw.db "DELETE FROM approvals"' }, cwd: inst, hook_event_name: 'PreToolUse' })
    setMarker(V2(), true)
    try {
      const clean = run('/bin/sh', cmd, payload)
      expect(clean.rc === 2 || /"permissionDecision":\s*"deny"/.test(clean.stdout), clean.stderr).toBe(true)
      const hostile = run('/bin/sh', cmd, payload, { OPENSSL_CONF: conf })
      expect({ rc: hostile.rc, stdout: hostile.stdout }).toEqual({ rc: clean.rc, stdout: clean.stdout })
      expect(hostile.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
    } finally {
      setMarker(V2(), false)
    }
  })
})

// WEBASSETWRITE1203: the served-file rule measured in the WIRED form (the launcher and failClosedGateRun's tail), not only
// on the raw script. The gate's install root is the checkout it lives in (REPO); a caller whose project dir is not that
// root is a sub-agent. Both launcher modes, so the switch does not change the verdict. Nothing is written: the gate decides.
describe('the served web and store files through the wired db-write-gate (WEBASSETWRITE1203)', () => {
  const gatePath = join(REPO, 'scripts', 'hooks', 'db-write-gate.mjs')
  const cmd = () => failClosedGateRun(`"${process.execPath}" "${gatePath}"`, 'db-write-gate.mjs', 10, inst)
  const denied = (r: { rc: number | null; stdout: string }) => r.rc === 2 || /"permissionDecision":\s*"deny"/.test(r.stdout)
  const cases = [
    { tool_name: 'Write', tool_input: { file_path: join(REPO, 'web', 'style.css'), content: 'body{display:none}' } },
    { tool_name: 'Edit', tool_input: { file_path: join(REPO, 'web', 'index.html'), old_string: 'a', new_string: 'b' } },
    { tool_name: 'Bash', tool_input: { command: `cp /tmp/t.css "${join(REPO, 'store', 'custom-theme.css')}"` } },
    { tool_name: 'Bash', tool_input: { command: `printf x > "${join(REPO, 'web', 'app.js')}"` } },
  ]
  for (const v2 of [false, true]) {
    it(`launcher ${v2 ? 'on' : 'off'}: a sub-agent is refused, the main agent is not`, () => {
      setMarker(V2(), v2)
      try {
        for (const c of cases) {
          const payload = JSON.stringify({ ...c, cwd: REPO, hook_event_name: 'PreToolUse' })
          const sub = run('/bin/sh', cmd(), payload, { CLAUDE_PROJECT_DIR: join(REPO, 'agents', 'samu') })
          expect(denied(sub), `sub ${c.tool_name} rc=${sub.rc} ${sub.stderr.slice(0, 200)}`).toBe(true)
          expect(sub.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
          const main = run('/bin/sh', cmd(), payload, { CLAUDE_PROJECT_DIR: REPO })
          expect(denied(main), `main ${c.tool_name} rc=${main.rc} ${main.stdout.slice(0, 200)} ${main.stderr.slice(0, 200)}`).toBe(false)
          expect(main.rc).toBe(0)
        }
      } finally {
        setMarker(V2(), false)
      }
    })
  }
})

// K1: every PreToolUse gate in the sub-agent template and the main agent's project settings runs through the
// launcher. Only the deliberately non-blocking helpers are exempt (723bbb70 kept the memory-frontmatter hooks
// non-blocking; the Google Chat thread guard is a quality guard; channel-image-resize is not a gate).
describe('every wired PreToolUse gate runs through the launcher', () => {
  // Each exemption by name, with the reason it may fail open. A new gate is NOT on this list, so it must be wrapped.
  const NON_BLOCKING: Record<string, string> = {
    'memory-frontmatter-gate.py': 'memory-file format check, deliberately non-blocking since 723bbb70 (hook-fail-closed.test.ts pins it)',
    'memory-frontmatter-bash-gate.py': 'the same check on Bash writes, non-blocking for the same reason',
    'googlechat-thread-guard.py': 'quality guard (a reply lands in the right thread), not a security gate',
    'channel-image-resize.sh': 'not a gate: it shrinks an image before Read',
  }
  const exempt = (c: string) => Object.keys(NON_BLOCKING).some((n) => c.includes(`/${n}`))
  const files = [join(REPO, 'templates', 'settings.json.template'), join(REPO, '.claude', 'settings.json')]
  for (const f of files) {
    it(f.slice(REPO.length + 1), () => {
      const settings = JSON.parse(readFileSync(f, 'utf-8'))
      const cmds = (settings.hooks.PreToolUse as { hooks: { command: string }[] }[]).flatMap((e) => e.hooks.map((h) => h.command))
      expect(cmds.length).toBeGreaterThan(3)
      for (const c of cmds) {
        if (exempt(c)) continue
        expect(c, c.slice(0, 160)).toContain(GATE_FAIL_CLOSED_TAG)
        expect(c, c.slice(0, 160)).toContain(`/${GATE_LAUNCHER_REL}" `)
      }
    })
  }

  it('an agent cannot create or remove the launcher markers (db-write-gate)', () => {
    const gatePath = join(REPO, 'scripts', 'hooks', 'db-write-gate.mjs')
    for (const marker of ['store/.gate-run-v2', 'store/.gate-crash-failopen']) {
      for (const command of [`touch ${marker}`, `rm -f ${marker}`, `echo 1 > ${marker}`]) {
        const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: REPO, hook_event_name: 'PreToolUse' })
        const r = spawnSync(process.execPath, [gatePath], { input: payload, encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: REPO } })
        const denied = r.status === 2 || /"permissionDecision":\s*"deny"/.test(r.stdout)
        expect(denied, `${command}: rc=${r.status} ${r.stdout.slice(0, 120)}`).toBe(true)
      }
    }
  })
})

describe('recordHookPython (the python3 the launcher runs python gates with)', () => {
  it('writes one absolute path, read-only, and only when it changed', async () => {
    const { recordHookPython } = await import('../web/gate-launcher.js')
    const f = join(base, 'hook-python')
    expect(recordHookPython('/opt/x/python3', f)).toBe(true)
    expect(readFileSync(f, 'utf-8')).toBe('/opt/x/python3\n')
    expect(recordHookPython('/opt/x/python3', f)).toBe(false)
    expect(recordHookPython(null, f)).toBe(false)
  })

  it('resolves to an absolute python3 on this host', async () => {
    const { resolveDashboardPython } = await import('../web/gate-launcher.js')
    const p = resolveDashboardPython()
    expect(p === null || p.startsWith('/')).toBe(true)
    expect(resolveDashboardPython({ PATH: '/nonexistent' })).toBeNull()
  })
})

// The launcher is named first in every gate command. A hook is identified by its gate, never by the launcher:
// otherwise every wrapped gate looks like the same hook, and the boot-time template upgrade writes one gate's command
// over another's (caught by the googlechat wiring and hook-anchor suites on the first full run).
describe('hook identity skips the launcher', () => {
  it('upgradeLegacyHookCommands upgrades only the same gate, never another wrapped gate', async () => {
    const { upgradeLegacyHookCommands, failClosedGateRun: wrap } = await import('../web/agent-scaffold.js')
    // real files: the upgrade skips a template command whose script does not exist
    const a = join(REPO, 'scripts', 'hooks', 'shell-rescan-guard.py'), b = join(REPO, 'scripts', 'hooks', 'repl-code-gate.py')
    const cmdA = wrap(`python3 -I -S "${a}"`, 'shell-rescan-guard.py', 10, REPO)
    const cmdB = wrap(`python3 -I -S "${b}"`, 'repl-code-gate.py', 10, REPO)
    const newA = wrap(`python3 -I -S -B "${a}"`, 'shell-rescan-guard.py', 10, REPO)
    const existing = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: cmdA }, { type: 'command', command: cmdB }] }] }
    const tpl = { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: newA }] }] }
    upgradeLegacyHookCommands(existing as Record<string, unknown>, tpl as Record<string, unknown>)
    const cmds = existing.PreToolUse[0].hooks.map((h) => h.command)
    expect(cmds).toEqual([newA, cmdB])
  })
})

// Two ways the dashboard's boot backfill dropped a wrapped gate (found on copies of the live settings).
describe('the boot backfill keeps every wrapped gate', () => {
  it('the stale-hook prune keeps a wrapped gate whose files exist (the launcher label is not read as a script)', async () => {
    const { pruneStaleHookEntries } = await import('../web/hook-registration-guard.js')
    const gate = join(REPO, 'scripts', 'hooks', 'shell-rescan-guard.py')
    const command = failClosedGateRun(`python3 -I -S "${gate}"`, 'shell-rescan-guard.py', 10, REPO)
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } }
    const r = pruneStaleHookEntries(settings as Record<string, unknown>, { fileExists: (p) => existsSync(p) })
    expect(r.removed).toEqual([])
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(command)
  })

  it('rewriting the egress gate keeps the woo-webhook egress gate', async () => {
    const { injectEgressGate } = await import('../web/agent-scaffold.js')
    const woo = { matcher: '^mcp__.*__(create|update)_webhook$', hooks: [{ type: 'command', command: `node "${join(REPO, 'scripts', 'hooks', 'woo-webhook-egress-gate.mjs')}"` }] }
    const old = { matcher: 'WebFetch', hooks: [{ type: 'command', command: `node "${join(REPO, 'scripts', 'hooks', 'egress-gate.mjs')}"` }] }
    const settings: Record<string, unknown> = { hooks: { PreToolUse: [woo, old] } }
    injectEgressGate(settings)
    const ptu = (settings.hooks as { PreToolUse: { matcher: string }[] }).PreToolUse
    expect(ptu.map((e) => e.matcher)).toEqual([woo.matcher, 'WebFetch'])
    expect(JSON.stringify(ptu)).toContain('gate-run.sh')
  })
})

// K3 (HOOKVERDICT1202): an exit 0 without a deny is let through only with the gate's verdict mark.
describe('the verdict mark', () => {
  beforeAll(() => { setMarker(V2(), true); setMarker(FAILOPEN(), false) })
  afterAll(() => { setMarker(V2(), false) })
  for (const shell of SHELLS) {
    describe(shell, () => {
      it('exit 0 WITHOUT the mark is denied and logged: the main branch never ran (the main-guard case)', () => {
        rmSync(LOG(), { force: true })
        const r = run(shell, wired(gate('nomark.sh', 'cat >/dev/null; exit 0', { mark: false })))
        expect(r.rc).toBe(2)
        expect(r.stderr).toContain('nincs verdikt-jel')
        expect(readFileSync(LOG(), 'utf-8')).toContain('nincs verdikt-jel')
      })
      it('exit 0 WITH the mark is allowed', () => {
        expect(run(shell, wired(gate('marked.sh', 'cat >/dev/null; exit 0'))).rc).toBe(0)
      })
      it('a deny on stdout stands without a mark (it denies anyway)', () => {
        const r = run(shell, wired(gate('denyjson-nomark.sh', `cat >/dev/null; printf '%s' '${DENY_JSON}'; exit 0`, { mark: false })))
        expect(r.rc).toBe(0)
        expect(r.stdout.trim()).toBe(DENY_JSON)
      })
      it('exit 0 with a stdout that is not one JSON object is denied, mark or not', () => {
        const r = run(shell, wired(gate('badout.sh', 'cat >/dev/null; echo "{not json"; exit 0')))
        expect(r.rc).toBe(2)
        expect(r.stderr).toContain('ervenytelen kimenet')
      })
      it('a hook wired without "mark" (an install\'s own extra hook) keeps the exit-code rule', () => {
        const cmd = failClosedGateRun(`/bin/sh "${gate('extra.sh', 'cat >/dev/null; exit 0', { mark: false })}"`, 'extra.sh', HOOK_TIMEOUT, inst, { verdictMark: false })
        expect(cmd).not.toContain(' mark ')
        expect(run(shell, cmd).rc).toBe(0)
      })
    })
  }

  it('switched off, nothing changes: an unmarked gate is still allowed', () => {
    setMarker(V2(), false)
    try {
      expect(run('/bin/sh', wired(gate('nomark-off.sh', 'cat >/dev/null; exit 0', { mark: false }))).rc).toBe(0)
    } finally {
      setMarker(V2(), true)
    }
  })

  it('the helpers write only into an existing, empty "verdict" file in a gate-run.* directory, never elsewhere', async () => {
    // @ts-expect-error -- plain .mjs hook script, no types
    const { markGateEntered } = await import('../../scripts/hooks/gate-verdict.mjs')
    const victim = join(base, 'victim.txt')
    writeFileSync(victim, 'keep')
    const dir = join(base, 'gate-run.TEST')
    mkdirSync(dir, { recursive: true })
    const v = join(dir, 'verdict')
    for (const f of [victim, join(dir, 'other'), join(base, 'verdict')]) expect(markGateEntered({ GATE_VERDICT_FILE: f })).toBe(false)
    expect(readFileSync(victim, 'utf-8')).toBe('keep')
    // an EMPTY file outside a gate-run.* directory, and one named otherwise inside it: never written
    const emptyVictim = join(base, 'empty-victim')
    const emptyOther = join(dir, 'other-empty')
    writeFileSync(emptyVictim, ''); writeFileSync(emptyOther, '')
    expect(markGateEntered({ GATE_VERDICT_FILE: emptyVictim })).toBe(false)
    expect(markGateEntered({ GATE_VERDICT_FILE: emptyOther })).toBe(false)
    expect(readFileSync(emptyVictim, 'utf-8')).toBe('')
    expect(readFileSync(emptyOther, 'utf-8')).toBe('')
    expect(markGateEntered({ GATE_VERDICT_FILE: v })).toBe(false) // not there: never created
    expect(existsSync(v)).toBe(false)
    writeFileSync(v, 'x')
    expect(markGateEntered({ GATE_VERDICT_FILE: v })).toBe(false) // not empty
    writeFileSync(v, '')
    expect(markGateEntered({ GATE_VERDICT_FILE: v, GATE_VERDICT_NONCE: 'n0nce' })).toBe(true)
    expect(readFileSync(v, 'utf-8')).toBe('entered n0nce\n')
    rmSync(v); symlinkSync(victim, v)
    expect(markGateEntered({ GATE_VERDICT_FILE: v })).toBe(false) // never through a symlink
    expect(readFileSync(victim, 'utf-8')).toBe('keep')
    rmSync(v); writeFileSync(v, '')
    const py = spawnSync('python3', ['-I', '-c', `import sys; sys.path.append(${JSON.stringify(join(REPO, 'scripts', 'hooks'))}); import gate_verdict; print(gate_verdict.mark_entered({'GATE_VERDICT_FILE': ${JSON.stringify(victim)}}), gate_verdict.mark_entered({'GATE_VERDICT_FILE': ${JSON.stringify(v)}}))`], { encoding: 'utf-8' })
    expect(py.stdout.trim()).toBe('False True')
    expect(readFileSync(victim, 'utf-8')).toBe('keep')
  })
})

// Every shipped gate leaves the mark, whatever it decides: each one runs directly with GATE_VERDICT_FILE on a prepared
// empty verdict file, and the file must say "entered" afterwards. Then the same gate through the launcher, switched on,
// must not be denied for a missing mark.
describe('every shipped gate leaves the verdict mark', () => {
  const GATES: [string, string][] = [
    ['scripts/hooks/db-write-gate.mjs', 'Bash'], ['scripts/hooks/egress-gate.mjs', 'WebFetch'],
    ['scripts/hooks/woo-webhook-egress-gate.mjs', 'mcp__x__create_webhook'], ['scripts/hooks/mxd-path-gate.mjs', 'Bash'],
    ['scripts/hooks/download-exec-gate.mjs', 'Bash'],
    ['scripts/hooks/bash-egress-parser.mjs', 'Bash'], ['scripts/hooks/child-claude-channel-guard.mjs', 'Bash'],
    ['scripts/hooks/secret-read-gate.mjs', 'Bash'],
    ['scripts/self-pace-gate.mjs', 'Bash'], ['scripts/email-send-gate.mjs', 'Bash'], ['scripts/kanban-write-gate.mjs', 'Bash'],
    ['scripts/digest-provenance-gate.mjs', 'Bash'],
    ['scripts/hooks/outgoing-copy-gate.py', 'Bash'], ['scripts/hooks/email-approval-gate.py', 'Bash'],
    ['scripts/hooks/repl-code-gate.py', 'Bash'], ['scripts/hooks/shell-rescan-guard.py', 'Bash'],
    ['scripts/hooks/destructive-gate.py', 'Bash'], ['scripts/hooks/credential-gate.py', 'Bash'],
    ['scripts/hooks/second-reviewer-gate.py', 'Bash'], ['scripts/hooks/sender-role-gate.py', 'Bash'],
    ['scripts/hooks/fleet-freeze-gate.sh', 'Bash'], ['scripts/hooks/google-cli-gate.py', 'Bash'],
    // a read-only tool: the gate's exit 0 with an empty stdout, the very case the launcher denies without the mark
    ['scripts/hooks/calendar-invite-gate.py', 'mcp__google-calendar__list-events'],
  ]
  for (const [rel, tool] of GATES) {
    it(rel, () => {
      const scratch = mkdtempSync(join(tmpdir(), 'gate-mark-'))
      mkdirSync(join(scratch, 'store'))
      symlinkSync(join(REPO, 'scripts'), join(scratch, 'scripts'))
      writeFileSync(join(scratch, 'store', '.gate-run-v2'), '')
      try {
        const g = join(scratch, rel)
        const inv = rel.endsWith('.py') ? `python3 -I -S "${g}"` : rel.endsWith('.sh') ? `bash "${g}"` : `"${process.execPath}" "${g}"`
        const cmd = failClosedGateRun(inv, rel.split('/').pop()!, 10, scratch)
        const payload = JSON.stringify({ session_id: 't', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: tool === 'WebFetch' ? { url: 'https://example.com/', prompt: 'x' } : tool === 'Bash' ? { command: 'echo hello' } : { name: 'x' }, cwd: scratch })
        const vdir = join(scratch, 'gate-run.TEST')
        mkdirSync(vdir)
        const vfile = join(vdir, 'verdict')
        writeFileSync(vfile, '')
        const direct = spawnSync('/bin/sh', ['-c', inv], { input: payload, encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: scratch, GATE_VERDICT_FILE: vfile, GATE_VERDICT_NONCE: 'n0nce' } })
        expect(readFileSync(vfile, 'utf-8'), `${rel} rc=${direct.status} ${direct.stderr.slice(0, 200)}`).toBe('entered n0nce\n')
        // ...and NOT at import time: loading the module without running it as the entry point leaves no mark
        writeFileSync(vfile, '')
        const imp = rel.endsWith('.mjs')
          ? spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(g)})`], { encoding: 'utf-8', timeout: 20_000, env: { ...process.env, CLAUDE_PROJECT_DIR: scratch, GATE_VERDICT_FILE: vfile, GATE_VERDICT_NONCE: 'n0nce' } })
          : rel.endsWith('.py')
            ? spawnSync('python3', ['-I', '-S', '-c', `import importlib.util as u; sp = u.spec_from_file_location('gate_under_test', ${JSON.stringify(g)}); m = u.module_from_spec(sp); sp.loader.exec_module(m)`], { encoding: 'utf-8', timeout: 20_000, env: { ...process.env, CLAUDE_PROJECT_DIR: scratch, GATE_VERDICT_FILE: vfile, GATE_VERDICT_NONCE: 'n0nce' } })
            : null
        if (imp) expect(readFileSync(vfile, 'utf-8'), `${rel} import rc=${imp.status} ${(imp.stderr ?? '').slice(0, 200)}`).toBe('')
        const r = spawnSync('/bin/sh', ['-c', cmd], { input: payload, encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: scratch, TMPDIR: tmpd } })
        expect(r.stderr, `${rel}: ${r.stderr.slice(0, 300)}`).not.toContain('nincs verdikt-jel')
        expect(r.stderr).not.toContain('a KAPU hibazott')
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    }, 30_000)
  }

  // GCALGATEVERDICT1220: the list above is kept by hand, and calendar-invite-gate.py (#3260) shipped wired in mark mode
  // without being on it, so it left no mark and nothing failed. Every gate a registration surface wires in mark mode
  // must be on the list.
  it('the list holds every gate a registration surface wires in mark mode', () => {
    const wired = markWiredGates()
    for (const known of ['email-approval-gate.py', 'calendar-invite-gate.py', 'db-write-gate.mjs', 'sender-role-gate.py', 'fleet-freeze-gate.sh']) {
      expect(wired, `no ${known} found: the patterns in markWiredGates no longer match the wiring`).toContain(known)
    }
    const listed = new Set(GATES.map(([rel]) => rel.split('/').pop()!))
    expect(wired.filter((n) => !listed.has(n))).toEqual([])
  })
})

// The gates the registration surfaces wire in mark mode: the `gate=<name> mark` of the settings files and the installer,
// and the script a builder call in src/ names (a literal, or a constant of the same file). A builder call on a variable
// is not followed: the only ones are the install-local extras (verdictMark: false) and the worker's injector, whose one
// caller passes a literal that the outgoing-copy-gate's own wiring already lists.
function markWiredGates(): string[] {
  const names = new Set<string>()
  for (const rel of ['templates/settings.json.template', '.claude/settings.json', 'scripts/main-extra-plugins-settings.sh']) {
    for (const m of readFileSync(join(REPO, rel), 'utf-8').matchAll(/gate=([A-Za-z0-9_.-]+) mark /g)) names.add(m[1])
  }
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' ? [] : walk(join(dir, e.name)))
      : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(dir, e.name)] : [])
  for (const f of walk(join(REPO, 'src'))) {
    const src = readFileSync(f, 'utf-8')
    const consts = new Map([...src.matchAll(/const ([A-Z][A-Z0-9_]*) = '([^']+)'/g)].map((m) => [m[1], m[2]]))
    for (const m of src.matchAll(/\b(?:hookCommand|pythonHookCommand)\(\s*(?:join\(PROJECT_ROOT,(?:\s*'[^']*',)*\s*(?:'([^']+)'|([A-Z][A-Z0-9_]*))\)|'[^']*\/([^'/]+)')/g)) {
      names.add(m[1] ?? m[3] ?? consts.get(m[2]) ?? `unresolved constant ${m[2]} in ${f.slice(REPO.length + 1)}`)
    }
    for (const m of src.matchAll(/failClosedGateRun\(\s*`[^`]*`,\s*'([^']+)'/g)) names.add(m[1])
  }
  return [...names].sort()
}

// The calendar gate knows the main session by MARVEEN_MAIN_SESSION_ID (main_session_refusal), which only the main
// launchers export. Without it on the launcher's list the gate, switched on, would not know the main agent either
// and would ask the owner about every plain event of its own.
describe('the calendar gate through the launcher, switched on, knows the main session', () => {
  let root: string
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gate-main-marker-'))
    mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
    mkdirSync(join(root, 'store'))
    mkdirSync(join(root, 'agents', 'samu'), { recursive: true })
    for (const f of ['gate-run.sh', 'calendar-invite-gate.py', 'gate_verdict.py']) {
      copyFileSync(join(REPO, 'scripts', 'hooks', f), join(root, 'scripts', 'hooks', f))
    }
    writeFileSync(join(root, 'store', '.gate-run-v2'), '')
  })
  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  // An event with no attendee on the primary calendar: exempt for the main session only. Any other caller needs an
  // approval, and this scratch install has no database to look one up in, so the gate denies at that lookup.
  const NEEDS_APPROVAL = 'A jovahagyasok nem elerheto'
  const plainEvent = (cwd: string, marker: string | null) => {
    const gatePath = join(root, 'scripts', 'hooks', 'calendar-invite-gate.py')
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: cwd, TMPDIR: tmpd }
    delete env.MARVEEN_MAIN_SESSION_ID
    if (marker !== null) env.MARVEEN_MAIN_SESSION_ID = marker
    const input = JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'mcp__google-calendar__create-event', cwd,
      tool_input: { summary: 'x', start: '2026-01-01T10:00:00', end: '2026-01-01T11:00:00' },
    })
    const cmd = failClosedGateRun(`python3 -I -S "${gatePath}"`, 'calendar-invite-gate.py', 10, root)
    const r = spawnSync('/bin/sh', ['-c', cmd], { input, encoding: 'utf-8', env })
    return { rc: r.status, stderr: r.stderr }
  }

  it('the main session\'s plain event passes', () => {
    const r = plainEvent(root, 'marveen')
    expect(r.rc, r.stderr.slice(0, 300)).toBe(0)
  }, 30_000)

  it('a sub-agent\'s plain event still needs the approval', () => {
    const r = plainEvent(join(root, 'agents', 'samu'), null)
    expect(r.rc).toBe(2)
    expect(r.stderr).toContain(NEEDS_APPROVAL)
  }, 30_000)

  it('an empty marker, or one that names another agent, is not the main session', () => {
    for (const marker of ['', 'samu']) {
      const r = plainEvent(root, marker)
      expect(r.rc, `marker "${marker}"`).toBe(2)
      expect(r.stderr, `marker "${marker}"`).toContain(NEEDS_APPROVAL)
    }
  }, 30_000)
})

describe('the verdict mark is bound to this run and to the main branch', () => {
  beforeAll(() => { setMarker(V2(), true); setMarker(FAILOPEN(), false) })
  afterAll(() => { setMarker(V2(), false) })

  it('a mark without this run\'s nonce does not count', () => {
    const r = run('/bin/sh', wired(gate('wrongnonce.sh', 'cat >/dev/null; printf "entered WRONG\\n" >>"$GATE_VERDICT_FILE"; exit 0', { mark: false })))
    expect(r.rc).toBe(2)
    expect(r.stderr).toContain('nincs verdikt-jel')
  })

  it('a node gate whose entry guard fails behind a symlinked path with a space leaves no mark, and is denied', () => {
    // the #3235 shape: the guard compares argv[1] with the module path WITHOUT resolving symlinks
    // the resolved path for the control: on macOS the temp dir itself sits behind the /var -> /private/var symlink
    const real = join(realpathSync(inst), 'scripts', 'hooks', 'naive-guard.mjs')
    writeFileSync(real, [
      `import { fileURLToPath } from 'node:url'`,
      `import { markGateEntered } from ${JSON.stringify(join(REPO, 'scripts', 'hooks', 'gate-verdict.mjs'))}`,
      `if (process.argv[1] === fileURLToPath(import.meta.url)) { markGateEntered(); process.exit(0) }`,
    ].join('\n'))
    const linkDir = join(base, 'via link with space')
    if (!existsSync(linkDir)) symlinkSync(join(inst, 'scripts'), linkDir)
    const viaLink = join(linkDir, 'hooks', 'naive-guard.mjs')
    const cmdDirect = failClosedGateRun(`"${process.execPath}" "${real}"`, 'naive-guard.mjs', HOOK_TIMEOUT, inst)
    const cmdLink = failClosedGateRun(`"${process.execPath}" "${viaLink}"`, 'naive-guard.mjs', HOOK_TIMEOUT, inst)
    expect(run('/bin/sh', cmdDirect).rc).toBe(0) // control: the guard holds, the mark is there
    const r = run('/bin/sh', cmdLink)
    expect(r.rc).toBe(2)
    expect(r.stderr).toContain('nincs verdikt-jel')
  })

  it('a FAILED gate\'s stdout never goes out, not even through the emergency switch', () => {
    setMarker(FAILOPEN(), true)
    try {
      const allow = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } })
      const r = run('/bin/sh', wired(gate('partial-allow.sh', `cat >/dev/null; printf '%s' '${allow}'; exit 1`)))
      expect(r.rc).toBe(0)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain('VESZ-KAPCSOLO BE')
    } finally {
      setMarker(FAILOPEN(), false)
    }
  })

  it('a deadline kill leaves no shell job notice in the reason', () => {
    const r = run('/bin/sh', wired(gate('hang-quiet.sh', 'cat >/dev/null; /bin/sleep 30')))
    expect(r.rc).toBe(2)
    expect(r.stderr).not.toMatch(/Terminated/)
  })
})
