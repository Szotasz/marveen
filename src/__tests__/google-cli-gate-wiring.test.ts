// GCALBASHROUTE1219: the Google command line gate (scripts/hooks/google-cli-gate.py) stands on every Bash call of every
// agent, so its hook command looks for a tool's name first. A call without one has to pass even when the gate is
// missing, broken or late; a call with one has to be denied then. What the gate itself allows is tested in
// scripts/__tests__/google-cli-gate.test.py. The commands here are only judged, none of them runs.
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GATE_FAIL_CLOSED_TAG,
  GOOGLE_CLI_GATE_MATCHER,
  agentGetsGovernanceGates,
  agentSettingsPath,
  ensureGovernanceGateCommands,
  gateHookHandler,
  googleCliGateCommand,
  injectGoogleCliGate,
  writeAgentSettingsFromProfile,
} from '../web/agent-scaffold.js'
import { loadProfileTemplate } from '../web/profiles.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'

const SCRIPT = 'google-cli-gate.py'
const GATE = join(PROJECT_ROOT, 'scripts', 'hooks', SCRIPT)
const WRITE = 'gog calendar create primary --summary x'

type Entry = { matcher: string; hooks: Array<{ type: string; command: string; timeout: number; onFailure?: string }> }
type Settings = { hooks: { PreToolUse: Entry[] } }
const gateEntries = (s: Settings) => s.hooks.PreToolUse.filter((e) => JSON.stringify(e).includes(SCRIPT))
const trackedEntries = () => gateEntries(JSON.parse(readFileSync(join(PROJECT_ROOT, '.claude', 'settings.json'), 'utf-8')) as Settings)

const TEST_AGENT = 'google-cli-gate-probe'
const agentRoot = () => join(AGENTS_BASE_DIR, TEST_AGENT)
function cleanup(): void {
  const root = agentRoot()
  if (!existsSync(root)) return
  if (existsSync(join(root, 'CLAUDE.md')) || existsSync(join(root, 'HANDOFF.md'))) throw new Error(`refusing: ${root} looks live`)
  rmSync(root, { recursive: true, force: true })
}
beforeEach(cleanup)
afterEach(cleanup)

const render = (): Settings => {
  mkdirSync(join(agentRoot(), '.claude'), { recursive: true })
  writeAgentSettingsFromProfile(TEST_AGENT, loadProfileTemplate('default'))
  return JSON.parse(readFileSync(agentSettingsPath(TEST_AGENT), 'utf-8'))
}

describe('the wiring', () => {
  it('the main agent\'s tracked entry is the generated command around $CLAUDE_PROJECT_DIR', () => {
    expect(trackedEntries()).toEqual([{
      matcher: GOOGLE_CLI_GATE_MATCHER,
      hooks: [gateHookHandler(googleCliGateCommand(`$CLAUDE_PROJECT_DIR/scripts/hooks/${SCRIPT}`))],
    }])
  })
  it('a sub-agent gets exactly one entry with the absolute gate, and a second render keeps one', () => {
    render()
    expect(gateEntries(render())).toEqual([{ matcher: 'Bash', hooks: [gateHookHandler(googleCliGateCommand(GATE))] }])
  })
  it('the injector replaces an older entry and leaves the calendar gate alone', () => {
    const calendar = { matcher: 'x', hooks: [{ type: 'command', command: 'python3 "/x/scripts/hooks/calendar-invite-gate.py"' }] }
    const s: Record<string, unknown> = { hooks: { PreToolUse: [calendar, { matcher: 'Read', hooks: [{ type: 'command', command: `python3 "/x/scripts/hooks/${SCRIPT}"` }] }] } }
    injectGoogleCliGate(s)
    injectGoogleCliGate(s)
    const all = (s as unknown as Settings).hooks.PreToolUse
    expect(all[0]).toEqual(calendar)
    expect(all).toHaveLength(2)
    expect(all[1].matcher).toBe('Bash')
  })
  it('the main agent is outside the governance gates', () => {
    expect(agentGetsGovernanceGates(MAIN_AGENT_ID)).toBe(false)
  })
  it.each([
    ['adds the gate to a settings file that has none', (s: Settings) => { s.hooks.PreToolUse = s.hooks.PreToolUse.filter((e) => !JSON.stringify(e).includes(SCRIPT)) }],
    ['repairs a narrowed matcher', (s: Settings) => { gateEntries(s)[0].matcher = 'Read' }],
    ['repairs an older command', (s: Settings) => { gateEntries(s)[0].hooks[0].command = `python3 "${GATE}"` }],
  ])('the dashboard-restart pass %s', (_name, edit) => {
    const want = gateEntries(render())
    const path = agentSettingsPath(TEST_AGENT)
    const s = JSON.parse(readFileSync(path, 'utf-8')) as Settings
    edit(s)
    writeFileSync(path, JSON.stringify(s, null, 2))
    expect(ensureGovernanceGateCommands(TEST_AGENT)).toBe(true)
    expect(gateEntries(JSON.parse(readFileSync(path, 'utf-8')) as Settings)).toEqual(want)
    expect(ensureGovernanceGateCommands(TEST_AGENT)).toBe(false)
  })
})

describe('the wired command, run as Claude Code runs it', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'google-cli-gate-'))
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  const run = (hook: string, command: string, env: NodeJS.ProcessEnv = {}) => spawnSync('/bin/sh', ['-c', hook], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: scratch, session_id: 'probe' }),
    encoding: 'utf8', timeout: 20_000, cwd: scratch, env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_ROOT, ...env },
  })
  // an install of its own with the real launcher and the given gate file; `body` null: the file is missing
  const install = (name: string, body: string | null): string => {
    const root = join(scratch, name)
    mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
    mkdirSync(join(root, 'store'))
    for (const f of ['gate-run.sh', 'gate_verdict.py']) copyFileSync(join(PROJECT_ROOT, 'scripts', 'hooks', f), join(root, 'scripts', 'hooks', f))
    if (body !== null) writeFileSync(join(root, 'scripts', 'hooks', SCRIPT), body)
    return root
  }
  const tracked = () => trackedEntries()[0].hooks[0].command

  it('a write is denied by the gate itself, a read and a call without a name pass', () => {
    for (const hook of [tracked(), googleCliGateCommand(GATE)]) {
      const denied = run(hook, WRITE)
      expect(denied.stderr).toContain('google-cli-gate: a parancs TILTVA')
      expect(denied.stderr).not.toContain(GATE_FAIL_CLOSED_TAG)
      expect(denied.status).toBe(2)
      for (const c of ['ls', 'gog calendar events', 'echo pedagogus']) {
        const r = run(hook, c)
        expect([r.status, r.stdout, r.stderr], c).toEqual([0, '', ''])
      }
    }
  }, 30_000)

  it.each(['g"o"g calendar create x', 'g\'o\'g drive share x', 'g\\og drive share x', 'go\\\ng drive share x', 'GOG drive share x',
    'g""o\'\'g drive share x', 'con"nec"tors google_workspace create_calendar_event', 'g"w"s drive files create'])('a name in pieces starts the gate: %j', (c) => {
    expect(run(tracked(), c).stderr).toContain('google-cli-gate: a parancs TILTVA')
  })

  it.each([
    ['missing', null],
    ['broken', 'def (\n'],
    ['late', 'import time\ntime.sleep(60)\n'],
  ])('a %s gate denies a call with a name and never stops one without', (name, body) => {
    const root = install(name, body)
    const hook = tracked()
    const env = { CLAUDE_PROJECT_DIR: root }
    const started = Date.now()
    for (const c of ['ls', 'git status && npm test', 'echo "google drive"']) {
      const r = run(hook, c, env)
      expect([r.status, r.stderr], c).toEqual([0, ''])
    }
    expect(Date.now() - started).toBeLessThan(5_000) // the late gate was not even started
    for (const c of [WRITE, 'gog calendar events']) expect(run(hook, c, env).status, c).toBe(2)
  }, 45_000)

  it('without python a call without a name passes and a call with one is denied', () => {
    const bin = join(scratch, 'bin')
    mkdirSync(bin)
    for (const tool of ['cat', 'grep']) {
      const real = spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stdout.trim()
      writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${real} "$@"\n`, { mode: 0o755 })
    }
    expect(run(tracked(), 'ls', { PATH: bin }).status).toBe(0)
    expect(run(tracked(), WRITE, { PATH: bin }).status).toBe(2)
    // no grep: the search cannot tell, so the call counts as one with a name
    rmSync(join(bin, 'grep'))
    expect(run(tracked(), WRITE, { PATH: bin }).status).toBe(2)
  })
})
