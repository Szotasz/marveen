import { describe, it, expect, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EMAIL_APPROVAL_COMMAND, LEGACY_EMAIL_APPROVAL_COMMANDS, failClosedGateRun, injectEmailApprovalGate, isEmailApprovalCommand,
} from '../web/agent-scaffold.js'
// @ts-expect-error -- plain .mjs hook script, no types
import { EMAIL_APPROVAL_GATE_COMMAND } from '../../scripts/email-send-gate.mjs'
import { PROJECT_ROOT } from '../config.js'

// ISSUE3426: a sub-agent's hook runs with $CLAUDE_PROJECT_DIR = agents/<name>, where no scripts/ exists. The approval
// hook written into a sub-agent's settings must therefore name this install's gate by its absolute path, like the
// email-send-gate next to it; the tracked main-agent project settings keep the $CLAUDE_PROJECT_DIR form.

const GATE = join(PROJECT_ROOT, 'scripts', 'hooks', 'email-approval-gate.py')
const LAUNCHER = join(PROJECT_ROOT, 'scripts', 'hooks', 'gate-run.sh')
// The form every earlier version wrote into sub-agent settings (and the tracked main-agent settings still carry).
const PROJECT_DIR_FORM = failClosedGateRun(
  'python3 -I -S "$CLAUDE_PROJECT_DIR/scripts/hooks/email-approval-gate.py"', 'email-approval-gate.py', 10, '$CLAUDE_PROJECT_DIR',
)
const scratch = mkdtempSync(join(tmpdir(), 'approval-subagent-path-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

// A sub-agent's project dir: agents/<name> with only its own .claude/, as the scaffold leaves it.
const agentDir = join(scratch, 'agents', 'helper')
mkdirSync(join(agentDir, '.claude'), { recursive: true })
const benignBash = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
const runHook = (command: string) => spawnSync('/bin/sh', ['-c', command], {
  input: benignBash, encoding: 'utf8', timeout: 20_000, cwd: agentDir,
  env: { ...process.env, CLAUDE_PROJECT_DIR: agentDir },
})

describe('ISSUE3426: the sub-agent approval hook names an absolute, existing gate', () => {
  it('carries no $CLAUDE_PROJECT_DIR and quotes this install\'s gate and launcher', () => {
    expect(EMAIL_APPROVAL_COMMAND).not.toContain('$CLAUDE_PROJECT_DIR')
    expect(EMAIL_APPROVAL_COMMAND).toContain(`python3 -I -S "${GATE}"`)
    expect(EMAIL_APPROVAL_COMMAND).toContain(`/bin/sh "${LAUNCHER}" gate=email-approval-gate.py mark `)
    const paths = [...EMAIL_APPROVAL_COMMAND.matchAll(/"(\/[^"]+\.(?:py|sh))"/g)].map(m => m[1])
    expect(new Set(paths)).toEqual(new Set([GATE, LAUNCHER]))
    for (const p of paths) expect(existsSync(p)).toBe(true)
  })

  it('the send gate binds the same absolute command', () => {
    expect(EMAIL_APPROVAL_GATE_COMMAND).toBe(EMAIL_APPROVAL_COMMAND)
  })

  it('runs from a sub-agent project dir: the old form blocks every call, the new one reaches the gate', () => {
    const old = runHook(PROJECT_DIR_FORM)
    // Blocked (2) on every platform. The wording differs: macOS sh exits 127 on the missing launcher, which the
    // wrapper maps to 2 with its fail-closed line; Linux dash exits 2 itself ("cannot open"), which passes as is.
    expect(old.status).toBe(2)
    expect(old.stderr).toContain(join(agentDir, 'scripts', 'hooks', 'gate-run.sh'))
    const now = runHook(EMAIL_APPROVAL_COMMAND)
    expect(now.stderr).not.toContain('governance-kapu (fail-closed)')
    expect(now.status).toBe(0)
  })

  it('the gate takes its store from its own file, not from the hook environment (ENVRELAXGATE1104)', () => {
    const probe = [
      'import importlib.util, sys',
      'spec = importlib.util.spec_from_file_location("approval_gate", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'print(m.STORE_DIR)',
    ].join('\n')
    const r = spawnSync('python3', ['-I', '-S', '-c', probe, GATE], {
      encoding: 'utf8', timeout: 20_000, cwd: agentDir, env: { ...process.env, CLAUDE_PROJECT_DIR: agentDir },
    })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe(join(PROJECT_ROOT, 'store'))
  })
})

describe('ISSUE3426: an upgrade replaces the old sub-agent entries', () => {
  it('lists the $CLAUDE_PROJECT_DIR form as legacy, so removal and the health count still see it', () => {
    expect(LEGACY_EMAIL_APPROVAL_COMMANDS).toContain(PROJECT_DIR_FORM)
    expect(isEmailApprovalCommand(PROJECT_DIR_FORM)).toBe(true)
  })

  it('re-injecting over the old entries leaves only the new command, no duplicates', () => {
    const tracked = JSON.parse(readFileSync(join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf8'))
    const oldEntries = (tracked.hooks.PreToolUse as unknown[]).filter(e => JSON.stringify(e).includes('email-approval-gate.py'))
    expect(oldEntries).toHaveLength(7)
    const unrelated = { matcher: 'Read', hooks: [{ type: 'command', command: 'echo unrelated' }] }
    const settings = { hooks: { PreToolUse: [unrelated, ...structuredClone(oldEntries)] } }
    injectEmailApprovalGate(settings)
    const commands = settings.hooks.PreToolUse.flatMap(e => (e as { hooks: { command: string }[] }).hooks.map(h => h.command))
    expect(commands.filter(c => c === PROJECT_DIR_FORM)).toHaveLength(0)
    expect(commands.filter(c => c === EMAIL_APPROVAL_COMMAND)).toHaveLength(7)
    expect(settings.hooks.PreToolUse).toContainEqual(unrelated)
    // Same matchers and timeouts as the tracked main-agent entries; only the command differs, and the
    // fail-closed gate carries "onFailure": "block" (HOOKONFAILURE1203).
    expect(settings.hooks.PreToolUse.slice(1)).toEqual(oldEntries.map(e => ({
      ...(e as object), hooks: [{ type: 'command', command: EMAIL_APPROVAL_COMMAND, timeout: 10, onFailure: 'block' }],
    })))
  })
})
