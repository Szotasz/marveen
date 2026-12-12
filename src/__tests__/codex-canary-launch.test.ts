import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'

const launcher = resolve('scripts/codex-agent.sh')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"

function run(args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (status, signal) => signal ? reject(new Error(`launcher terminated by ${signal}: ${stderr}`)) : resolve({ status, stdout, stderr }))
  })
}

function fixture() {
  const root = mkdtempSync(join(resolve('.'), '.canary-launch-'))
  roots.push(root)
  const workspace = join(root, 'workspace')
  const tools = join(root, 'tools')
  mkdirSync(workspace)
  mkdirSync(tools)
  function binary(path: string, label: string, version = 'codex-cli 0.177.3', rc = 0) {
    writeFileSync(path, `#!/bin/bash
printf '%s\\n' called >> ${quote(join(root, `${label}-calls`))}
if [ "\${1:-}" = --version ]; then printf '%s\\n' ${quote(version)}; exit ${rc}; fi
printf '%s\\0' ${quote(label)} "$PWD" "\${CODEX_HOME:-}" "\${KEEP_ME:-}" "\${CLAUDE_TEST:-}" "\${ANTHROPIC_TEST:-}"
for arg in "$@"; do printf '%s\\0' "$arg"; done
`, { mode: 0o700 })
    return path
  }
  const defaultBin = binary(join(tools, 'codex'), 'default')
  // Harmless bwrap help, so relay tests never depend on the host's bubblewrap.
  writeFileSync(join(tools, 'bwrap'), '#!/bin/sh\necho "--as-pid-1 --perms --argv0"\n', { mode: 0o700 })
  const canary = binary(join(root, "canary space ' ; touch SIDE_EFFECT ; $(touch OTHER) `touch THIRD`"), 'canary')
  const overrides = join(root, '.codex-overrides')
  writeFileSync(overrides, 'approval_policy="never"\n\nprojects./example/workspace.trust_level="trusted"\nmcp_servers.identity.command="harmless-fixture"\ntui.status_line=["model"]\n')
  const home = join(root, 'seat')
  const env = { ...process.env, PATH: `${tools}:/usr/bin:/bin`, TMPDIR: root, KEEP_ME: 'kept', CLAUDE_TEST: 'dummy', ANTHROPIC_TEST: 'dummy' }
  function compose(binaryPath: string | undefined, identity: string, profile = 'full-access') {
    return run([launcher, home, workspace, identity], { ...env, MARVEEN_CODEX_BIN: binaryPath, MARVEEN_CODEX_SANDBOX: profile }, workspace)
  }
  return { root, workspace, binary, defaultBin, canary, overrides, home, env, compose }
}

function record(stdout: string) {
  const [binary, cwd, home, keep, claude, anthropic, ...argv] = stdout.split('\0').slice(0, -1)
  return { binary, cwd, home, keep, claude, anthropic, argv }
}

describe('canary compose → pane execution', () => {
  it.each(['seat', 'overrides'])('%s identity preserves literal binary selection through both launch phases', async identity => {
    const f = fixture()
    for (const profile of ['full-access', 'relay']) {
      for (const selected of [undefined, f.defaultBin, f.canary]) {
        const composed = await f.compose(selected, identity === 'overrides' ? f.overrides : '', profile)
        expect(composed.status, composed.stderr).toBe(0)
        expect(composed.stdout).not.toBe('')
        // tmux supplies an unrelated binary environment; the printed command must win.
        const pane = await run(['-c', composed.stdout], { ...f.env, MARVEEN_CODEX_BIN: '/missing-pane-default' }, f.root)
        expect(pane.status, pane.stderr).toBe(0)
        expect(pane.stdout, JSON.stringify({ command: composed.stdout, stderr: pane.stderr })).not.toBe('')
        expect(record(pane.stdout)).toEqual({
          binary: selected === f.canary ? 'canary' : 'default', cwd: f.workspace, home: f.home, keep: 'kept',
          claude: '', anthropic: '',
          argv: [
            ...(identity === 'overrides' ? ['-c', 'approval_policy="never"', '-c', 'projects./example/workspace.trust_level="trusted"', '-c', 'mcp_servers.identity.command="harmless-fixture"', '-c', 'tui.status_line=["model"]'] : []),
          ],
        })
        for (const marker of ['SIDE_EFFECT', 'OTHER', 'THIRD']) expect(existsSync(join(f.workspace, marker))).toBe(false)
      }
    }
  })

  it('refuses missing, nonexecutable, old, malformed and failed explicit binaries without using PATH default', async () => {
    const f = fixture()
    const nonexec = f.binary(join(f.root, 'nonexec'), 'wrong')
    chmodSync(nonexec, 0o600)
    for (const selected of [
      join(f.root, 'missing; touch SIDE_EFFECT'), nonexec,
      f.binary(join(f.root, 'old'), 'wrong', 'codex-cli 0.149.9'),
      f.binary(join(f.root, 'bad-version'), 'wrong', 'invalid'),
      f.binary(join(f.root, 'failed-version'), 'wrong', 'codex-cli 0.177.3', 1),
    ]) {
      const composed = await f.compose(selected, '')
      expect(composed.status).toBe(1)
      expect(composed.stdout).toBe('')
      expect(composed.stderr).toContain('Codex launch error:')
      if (selected.includes('missing')) expect(composed.stderr).toContain(selected)
    }
    expect((await f.compose(f.binary(join(f.root, 'pre-relay'), 'wrong', 'codex-cli 0.162.9'), '', 'relay')).status).toBe(1)
    expect(existsSync(join(f.root, 'default-calls'))).toBe(false)
    // Positive control: the PATH default really is available and launchable.
    const control = await f.compose(undefined, '')
    expect(control.status).toBe(0)
    const pane = await run(['-c', control.stdout], f.env)
    expect(pane.status, pane.stderr).toBe(0)
    expect(record(pane.stdout).binary).toBe('default')
    expect(existsSync(join(f.workspace, 'SIDE_EFFECT'))).toBe(false)
  })

  it('refuses empty or malformed identity files', async () => {
    const f = fixture()
    for (const contents of ['', '\n\n', 'not-an-override', '=value', 'key=value\r\n']) {
      writeFileSync(f.overrides, contents)
      const composed = await f.compose(f.canary, f.overrides)
      expect(composed.status).toBe(0)
      const pane = await run(['-c', composed.stdout], f.env)
      expect(pane.status).toBe(1)
      expect(pane.stdout).toBe('')
      expect(pane.stderr).toMatch(/overrides file is empty|malformed identity override/)
    }
  })

  it('refuses extra internal arguments', async () => {
    const f = fixture()
    const pane = await run([launcher, '--run', f.canary, '', '--extra'], f.env)
    expect(pane.status).toBe(1)
    expect(pane.stdout).toBe('')
  })

  it.each(['missing', 'nonexecutable', 'directory'])('rechecks the selected binary in the pane: %s', async mode => {
    const f = fixture()
    const composed = await f.compose(f.canary, '')
    expect(composed.status, composed.stderr).toBe(0)
    if (mode === 'nonexecutable') chmodSync(f.canary, 0o600)
    else {
      rmSync(f.canary)
      if (mode === 'directory') mkdirSync(f.canary)
    }
    const pane = await run(['-c', composed.stdout], f.env)
    expect(pane.status).toBe(1)
    expect(pane.stderr).toContain(f.canary)
    expect(pane.stdout).toBe('')
    expect(existsSync(join(f.root, 'default-calls'))).toBe(false)
  })
})
