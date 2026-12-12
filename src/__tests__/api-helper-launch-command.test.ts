// Refs #3486: synthetic executables only; no OS identity changes or remote calls.
import { afterAll, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { apiHelperLaunchPrefix } from '../web/api-helper-launch-command.js'

const root = mkdtempSync(join(tmpdir(), 'api-helper-launch-command-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

function withRuntime<T>(runtime: string, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'execPath')!
  Object.defineProperty(process, 'execPath', { ...original, value: runtime })
  try { return fn() } finally { Object.defineProperty(process, 'execPath', original) }
}

it.each([
  { host: null, runAsUser: 'synthetic-user' },
  { host: 'synthetic.invalid' },
  { host: 'synthetic.invalid', runAsUser: 'synthetic-user' },
])('allows the CLI marker with inaccessible router runtime for target %j', target => {
  const runtime = join(root, 'private node')
  writeFileSync(runtime, '#!/bin/sh\nexit 0\n', { mode: 0o600 })
  const marker = join(root, 'cli-marker')
  const cli = `printf launched > ${quote(marker)}`
  expect(spawnSync('/bin/sh', ['-c', cli]).status).toBe(0)
  expect(existsSync(marker)).toBe(true)
  rmSync(marker)

  const prefix = withRuntime(runtime, () => apiHelperLaunchPrefix(root, 'worker', '', '/synthetic/claude', target))
  const result = spawnSync('/bin/sh', ['-c', prefix + cli], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(existsSync(marker)).toBe(true)
  expect(prefix).toBe('')
})

it.each([undefined, { host: null }, { host: null, runAsUser: null }])('runs same-user local proof before CLI with final env/cwd and identical flags: %j', target => {
  const runtime = join(root, "synthetic node's runtime")
  const cli = join(root, "synthetic Claude's CLI")
  const trace = join(root, 'trace')
  const capture = 'printf "%s\\n" "$PWD" "$SYNTHETIC_LAUNCH_ENV" "$CLAUDE_CONFIG_DIR" "$@" >> "$TRACE"\n'
  writeFileSync(runtime, `#!/bin/sh\nprintf 'preflight\\n' >> "$TRACE"\n${capture}`, { mode: 0o700 })
  writeFileSync(cli, `#!/bin/sh\nprintf 'cli\\n' >> "$TRACE"\n${capture}`, { mode: 0o700 })
  rmSync(trace, { force: true })
  const flags = "--continue --model 'synthetic model' --settings '/synthetic/settings file.json' --disallowedTools 'Write,Edit'"
  const prefix = withRuntime(runtime, () => apiHelperLaunchPrefix(root, 'worker', flags, cli, target))
  expect(prefix).toContain(`${quote(runtime)} ${quote(join(root, 'dist/web/api-helper-launch.js'))}`)
  expect(prefix.endsWith(' && ')).toBe(true)
  const command = `export SYNTHETIC_LAUNCH_ENV=final CLAUDE_CONFIG_DIR='/synthetic/config dir' && cd ${quote(root)} && ${prefix}${quote(cli)} ${flags}`
  const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { TRACE: trace } })
  expect(result.status, result.stderr).toBe(0)
  const args = ['--continue', '--model', 'synthetic model', '--settings', '/synthetic/settings file.json', '--disallowedTools', 'Write,Edit']
  const context = [root, 'final', '/synthetic/config dir']
  expect(readFileSync(trace, 'utf8').trimEnd().split('\n')).toEqual([
    'preflight', ...context, join(root, 'dist/web/api-helper-launch.js'), 'worker', cli, ...args,
    'cli', ...context, ...args,
  ])
})

it('keeps local preflight failures fatal before CLI', () => {
  const runtime = join(root, 'failing runtime')
  const marker = join(root, 'should-not-launch')
  writeFileSync(runtime, '#!/bin/sh\nexit 42\n', { mode: 0o700 })
  const prefix = withRuntime(runtime, () => apiHelperLaunchPrefix(root, 'worker', '', '/synthetic/claude', { host: null }))
  expect(spawnSync('/bin/sh', ['-c', `${prefix}printf launched > ${quote(marker)}`]).status).toBe(42)
  expect(existsSync(marker)).toBe(false)
})

it('agent-process passes the actual tmux target after unconditional fallback restoration', () => {
  const source = readFileSync(join(import.meta.dirname, '../web/agent-process.ts'), 'utf8')
  expect(source).toContain('apiHelperLaunchPrefix(PROJECT_ROOT, name, apiHelperFlags, claudeBin(), startTarget)')
  const targetAt = source.indexOf('const startTarget = agentTmuxTarget(name)')
  const commandAt = source.indexOf('const buildLaunchCmd = ')
  expect(source.indexOf('ensureApiHelperSection(name)')).toBeLessThan(targetAt)
  const scaffoldAt = source.indexOf('rewriteAgentClaudeMdOnStart(name, profile)')
  expect(scaffoldAt).toBeGreaterThan(0)
  expect(scaffoldAt).toBeLessThan(targetAt)
  expect(targetAt).toBeLessThan(commandAt)
  expect(source).toContain("runTmux(startTarget, ['new-session', '-d', '-s', session, buildLaunchCmd(dir)]")
  expect(source).toContain("['new-session', '-d', '-s', session, buildLaunchCmd(fallbackCwd)]")
  expect(source).toContain("const umaskPrefix = startTarget.runAsUser ? 'umask 002 && ' : ''")
})
