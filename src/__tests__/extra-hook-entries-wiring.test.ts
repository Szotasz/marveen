/**
 * Install-local extra hook entries (store/extra-hooks.json) in a sub-agent's
 * generated settings.json, asserted on the FINAL file (same method as
 * credential-gate-wiring.test.ts).
 *
 * The properties this suite exists for:
 *   - no file / a blank file / an empty list renders a settings.json that is
 *     byte-identical to a scaffold that has never heard of extras;
 *   - a valid entry is APPENDED after the built-in gates of its event, and
 *     removing the entry minus nothing else gives back the no-extras bytes;
 *   - an invalid file adds nothing and leaves every built-in gate in place;
 *   - the startup migration adds, updates and removes extras on an existing
 *     agent, and never touches the main agent;
 *   - hook-load-watch probes an extra like any other PreToolUse command, and
 *     boot-hook-prune keeps it while its script exists.
 *
 * Only modules that exist without this change are imported, so the file runs
 * against a base without the feature and shows which cases are new.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as scaffold from '../web/agent-scaffold.js'
import { writeAgentSettingsFromProfile, agentSettingsPath, GATE_FAIL_CLOSED_TAG } from '../web/agent-scaffold.js'
import { loadProfileTemplate, type ProfileTemplate } from '../web/profiles.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { AGENTS_BASE_DIR } from '../web/agent-config.js'
import { logger } from '../logger.js'
import * as notify from '../notify.js'

// MAINEXTRAHOOKS1123 (c): a sync announces a new extras content to the owner. Here no notice may leave the test.
// The change notice always goes to the owner, in both switch states and whatever ALERT_ROUTE says. The relay to the
// main agent's inbox is therefore the REAL implementation behind a spy: a call shows on the spy, and with the route
// on it would also reach the inbox sink a test registers.
vi.mock('../notify.js', async (orig) => {
  const actual = await orig<typeof import('../notify.js')>()
  return {
    ...actual,
    notifySecurityEvent: vi.fn(async () => {}),
    relayAlertToMainAgent: vi.fn(actual.relayAlertToMainAgent),
  }
})

// ALERT_ROUTE and the EXTRA_HOOKS_MAIN_AGENT_WRITE switch come from the settings layer that both notify.ts and
// agent-scaffold.ts read. A key a test pins here wins; every other key (and every key outside such a test) is the
// real value. The Slack targets are pinned empty while a route test runs, so nothing can leave the machine.
const { pinnedSettings } = vi.hoisted(() => ({ pinnedSettings: {} as Record<string, string> }))
vi.mock('../settings-store.js', async (orig) => {
  const actual = await orig<typeof import('../settings-store.js')>()
  return {
    ...actual,
    getEffectiveSettingValue: (key: string) =>
      Object.prototype.hasOwnProperty.call(pinnedSettings, key) ? pinnedSettings[key] : actual.getEffectiveSettingValue(key),
  }
})

const TEST_AGENT = 'extra-hooks-probe'
const MARK = ': extra-hook;'
const agentRoot = join(AGENTS_BASE_DIR, TEST_AGENT)
const settingsPath = () => agentSettingsPath(TEST_AGENT)
const configPath = join(agentRoot, 'extra-hooks.json')
const missingConfig = join(agentRoot, 'no-such-extra-hooks.json')
// Extras live in <root>/local-hooks/ only; the probe files carry the test's name
// and are removed again (the directory too, if this suite created it).
const hooksDir = join(PROJECT_ROOT, 'local-hooks')
const gateRel = `local-hooks/${TEST_AGENT}-post-gate.py`
const logRel = `local-hooks/${TEST_AGENT}-action-log.py`
// A helper the fail-closed probe imports (MAINEXTRAHOOKS1123 (c), -B): its bytecode would land in local-hooks/__pycache__.
const helperMod = 'extra_hooks_probe_helper'
const helperRel = `local-hooks/${helperMod}.py`
const pycacheDir = join(hooksDir, '__pycache__')
const pycacheProbes = (): string[] => (existsSync(pycacheDir) ? readdirSync(pycacheDir).filter((f) => f.startsWith(`${helperMod}.`)) : [])
let createdHooksDir = false

// Through the namespace: a base without the feature has no such export.
const ensureExtra = (name: string, path?: string): boolean =>
  (scaffold as unknown as { ensureExtraHookEntries: (n: string, p?: string) => boolean }).ensureExtraHookEntries(name, path)

function cleanup(): void {
  for (const rel of [gateRel, logRel, helperRel]) rmSync(join(PROJECT_ROOT, rel), { force: true })
  for (const f of pycacheProbes()) rmSync(join(pycacheDir, f), { force: true })
  if (existsSync(pycacheDir) && readdirSync(pycacheDir).length === 0) rmSync(pycacheDir, { recursive: true })
  if (createdHooksDir && existsSync(hooksDir) && readdirSync(hooksDir).length === 0) rmSync(hooksDir, { recursive: true })
  if (!existsSync(agentRoot)) return
  if (!agentRoot.startsWith(join(AGENTS_BASE_DIR, TEST_AGENT))) throw new Error(`refusing: ${agentRoot}`)
  if (existsSync(join(agentRoot, 'CLAUDE.md')) || existsSync(join(agentRoot, 'HANDOFF.md'))) {
    throw new Error(`refusing: ${agentRoot} looks like a live agent, not a test checkout`)
  }
  rmSync(agentRoot, { recursive: true, force: true })
}

function writeScripts(): void {
  if (!existsSync(hooksDir)) { mkdirSync(hooksDir); createdHooksDir = true }
  writeFileSync(join(PROJECT_ROOT, gateRel), 'import sys\nsys.stdin.read()\nsys.exit(0)\n')
  writeFileSync(join(PROJECT_ROOT, logRel), 'import sys\nsys.stdin.read()\n')
}

beforeEach(() => { cleanup(); mkdirSync(join(agentRoot, '.claude'), { recursive: true }); writeScripts() })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const BASE: ProfileTemplate = loadProfileTemplate('default')

function render(extrasPath = missingConfig, fresh = true): string {
  if (fresh && existsSync(settingsPath())) rmSync(settingsPath())
  writeAgentSettingsFromProfile(TEST_AGENT, BASE, extrasPath)
  return readFileSync(settingsPath(), 'utf-8')
}

function config(entries: unknown): string {
  writeFileSync(configPath, JSON.stringify({ entries }))
  return configPath
}

const GATE = { event: 'PreToolUse', matcher: 'Bash', script: gateRel, timeout: 120, failClosed: true }
const LOG = { event: 'PostToolUse', matcher: 'Bash', script: logRel, failClosed: false }

type Group = { matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> }
type Settings = { hooks: Record<string, Group[]> }
const parse = (s: string) => JSON.parse(s) as Settings
const isExtra = (g: Group) => g.hooks.every((h) => h.command.startsWith(MARK))
const extras = (s: string) => Object.entries(parse(s).hooks).flatMap(([ev, gs]) => gs.filter(isExtra).map((g) => ({ ev, g })))
function withoutExtras(s: string): string {
  const o = parse(s)
  for (const ev of Object.keys(o.hooks)) {
    o.hooks[ev] = o.hooks[ev].filter((g) => !isExtra(g))
    if (o.hooks[ev].length === 0) delete o.hooks[ev]
  }
  return JSON.stringify(o, null, 2)
}

describe('absent, blank or empty: byte-identical to a render without extras', () => {
  it('no file, a blank file and {"entries": []} render the same bytes, with no marked entry', () => {
    const absent = render(missingConfig)
    writeFileSync(configPath, '  \n')
    const blank = render(configPath)
    const empty = render(config([]))
    expect(blank).toBe(absent)
    expect(empty).toBe(absent)
    expect(absent).not.toContain(MARK)
  })

  it('the startup migration leaves an agent without extras byte-identical', () => {
    const before = render(missingConfig)
    expect(ensureExtra(TEST_AGENT, missingConfig)).toBe(false)
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(before)
  })
})

describe('a valid entry is appended after the built-ins and changes nothing else', () => {
  it('a fail-closed PreToolUse gate lands LAST in PreToolUse, wrapped like the built-in gates', () => {
    const off = parse(render(missingConfig))
    const on = parse(render(config([GATE])))
    const ptu = on.hooks.PreToolUse
    expect(ptu.slice(0, -1)).toEqual(off.hooks.PreToolUse)
    const last = ptu[ptu.length - 1]
    expect(last.matcher).toBe('Bash')
    expect(last.hooks[0].timeout).toBe(120)
    const cmd = last.hooks[0].command
    expect(cmd.startsWith(MARK)).toBe(true)
    expect(cmd).toContain('command -v python3')
    expect(cmd).toContain(GATE_FAIL_CLOSED_TAG)
    expect(cmd).toContain('timeout -k 1 118 ')
    // MAINEXTRAHOOKS1123 (c), fleet re-review of #3064: isolated like the built-in gates, plus -B (no bytecode)
    expect(cmd).toContain(`python3 -I -S -B "${join(PROJECT_ROOT, gateRel)}"`)
  })

  it('the built-in python gates keep their exact command: -B is only the extras\' (byte-identical builder)', () => {
    expect(scaffold.pythonHookCommand('/x/gate.py')).toContain('python3 -I -S "/x/gate.py"')
    expect(scaffold.pythonHookCommand('/x/gate.py')).not.toContain(' -B ')
    expect(scaffold.pythonHookCommand('/x/gate.py', [], 10, { noBytecode: true }))
      .toBe(scaffold.pythonHookCommand('/x/gate.py').replaceAll('python3 -I -S ', 'python3 -I -S -B '))
  })

  it('end to end: the rendered fail-closed gate imports a local-hooks/ helper and leaves no __pycache__ behind', () => {
    writeFileSync(join(PROJECT_ROOT, helperRel), 'OK = 0\n')
    writeFileSync(join(PROJECT_ROOT, gateRel),
      `import os, sys\nsys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))\nimport ${helperMod} as h\nsys.stdin.read()\nsys.exit(h.OK)\n`)
    const ptu = parse(render(config([GATE]))).hooks.PreToolUse
    const cmd = ptu[ptu.length - 1].hooks[0].command
    const run = (c: string) => spawnSync('sh', ['-c', c], { encoding: 'utf-8', input: '{}' })
    const r = run(cmd)
    expect(r.status, r.stderr).toBe(0)
    expect(pycacheProbes()).toEqual([])
    // NEGATIVE CONTROL: the same command without -B writes the helper's bytecode
    expect(run(cmd.replaceAll('python3 -I -S -B ', 'python3 -I -S ')).status).toBe(0)
    expect(pycacheProbes()).toHaveLength(1)
  })

  it('a non-gate entry is a plain call on its own event, no fail-closed tail', () => {
    const on = render(config([LOG]))
    const found = extras(on)
    expect(found).toHaveLength(1)
    expect(found[0].ev).toBe('PostToolUse')
    expect(found[0].g.hooks[0].command).toBe(`${MARK} python3 -B "${join(PROJECT_ROOT, logRel)}"`)
    expect(found[0].g.hooks[0].timeout).toBe(10)
  })

  it('ON minus the extras equals OFF, byte for byte', () => {
    const off = render(missingConfig)
    const on = render(config([GATE, LOG]))
    expect(withoutExtras(on)).toBe(off)
  })

  it('a re-render keeps exactly one copy of each extra', () => {
    render(config([GATE, LOG]))
    expect(extras(render(configPath, false))).toHaveLength(2)
  })
})

describe('an invalid file never breaks or weakens the built-in hooks', () => {
  it('a file that is not JSON adds nothing, logs at error level, and the built-ins are intact', () => {
    const spy = vi.spyOn(logger, 'error')
    const off = render(missingConfig)
    writeFileSync(configPath, '{ "entries": [ broken')
    expect(render(configPath)).toBe(off)
    expect(spy).toHaveBeenCalled()
    expect(JSON.stringify(spy.mock.calls)).toContain('extra-hooks.json')
  })

  it('an invalid entry is skipped on its own; the valid one is still applied', () => {
    const spy = vi.spyOn(logger, 'error')
    const on = render(config([{ ...GATE, script: '/tmp/x.py' }, LOG]))
    expect(extras(on)).toHaveLength(1)
    expect(extras(on)[0].ev).toBe('PostToolUse')
    expect(JSON.stringify(spy.mock.calls)).toContain('entries[0]')
  })

  it("a script in a sub-agent's own directory is refused (that agent could rewrite it)", () => {
    const off = render(missingConfig)
    writeFileSync(join(agentRoot, 'own.py'), 'import sys\nsys.exit(0)\n')
    expect(render(config([{ ...LOG, script: `agents/${TEST_AGENT}/own.py` }]))).toBe(off)
  })

  it('an entry naming a shipped hook script is refused, so the built-in gate keeps its single entry', () => {
    const off = render(missingConfig)
    const on = render(config([{ ...GATE, script: 'scripts/hooks/egress-gate.mjs', failClosed: false }]))
    expect(on).toBe(off)
    expect(parse(on).hooks.PreToolUse.filter((g) => JSON.stringify(g).includes('egress-gate.mjs'))).toHaveLength(1)
  })
})

describe('the startup migration on an existing sub-agent', () => {
  it('adds the extras, is a no-op on a second pass, and removes them when the file is emptied', () => {
    const before = render(missingConfig)
    config([GATE, LOG])
    expect(ensureExtra(TEST_AGENT, configPath)).toBe(true)
    expect(extras(readFileSync(settingsPath(), 'utf-8'))).toHaveLength(2)
    expect(ensureExtra(TEST_AGENT, configPath)).toBe(false)
    config([])
    expect(ensureExtra(TEST_AGENT, configPath)).toBe(true)
    expect(readFileSync(settingsPath(), 'utf-8')).toBe(before)
  })

  it('moves an extra back behind a built-in gate that a backfill re-appended after it', () => {
    render(config([GATE]))
    const s = parse(readFileSync(settingsPath(), 'utf-8'))
    const ptu = s.hooks.PreToolUse
    const extra = ptu.pop() as Group
    ptu.splice(0, 0, extra) // simulate: the extra now sits BEFORE the built-ins
    writeFileSync(settingsPath(), JSON.stringify(s, null, 2))
    expect(ensureExtra(TEST_AGENT, configPath)).toBe(true)
    const after = parse(readFileSync(settingsPath(), 'utf-8')).hooks.PreToolUse
    expect(isExtra(after[after.length - 1])).toBe(true)
    expect(after.filter(isExtra)).toHaveLength(1)
  })

  it('never writes the main agent', () => {
    config([GATE])
    expect(ensureExtra(MAIN_AGENT_ID, configPath)).toBe(false)
  })
})

describe('the out-of-process watchers treat an extra like any other hook', () => {
  function fixtureRoot(agentSettings: string): string {
    const root = mkdtempSync(join(tmpdir(), 'extra-hooks-watch-'))
    mkdirSync(join(root, '.claude'), { recursive: true })
    writeFileSync(join(root, '.claude', 'settings.json'), '{}')
    mkdirSync(join(root, 'agents', 'agent-a', '.claude'), { recursive: true })
    writeFileSync(join(root, 'agents', 'agent-a', '.claude', 'settings.json'), agentSettings)
    return root
  }

  it('hook-load-watch probes a fail-closed extra: OK when it loads, a finding when it is broken', () => {
    const on = render(config([GATE]))
    const root = fixtureRoot(on)
    try {
      const run = () => spawnSync('python3', [join(PROJECT_ROOT, 'scripts', 'hook-load-watch.py'), '--check'], {
        env: { ...process.env, HOOK_LOAD_WATCH_ROOT: root, HOOK_LOAD_WATCH_STATE_DIR: root }, encoding: 'utf-8', timeout: 120_000,
      })
      const ok = run()
      const line = (ok.stdout + ok.stderr).split('\n').find((l) => l.includes('post-gate.py')) ?? ''
      expect(line).toMatch(/^.*OK\s/)
      writeFileSync(join(PROJECT_ROOT, gateRel), 'def broken(:\n')
      const bad = run()
      expect(bad.status).toBe(1)
      const badLine = (bad.stdout + bad.stderr).split('\n').find((l) => l.includes('post-gate.py')) ?? ''
      expect(badLine).toContain('CLOSED')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('boot-hook-prune keeps an extra whose script exists and prunes it once the script is gone', () => {
    const on = render(config([LOG]))
    const root = fixtureRoot(on)
    const home = mkdtempSync(join(tmpdir(), 'extra-hooks-home-'))
    try {
      const prune = () => spawnSync('python3', [join(PROJECT_ROOT, 'scripts', 'boot-hook-prune.py')], {
        env: { ...process.env, HOME: home, INSTALL_DIR: root }, encoding: 'utf-8',
      })
      const agentFile = join(root, 'agents', 'agent-a', '.claude', 'settings.json')
      prune()
      expect(readFileSync(agentFile, 'utf-8')).toBe(on)
      rmSync(join(PROJECT_ROOT, logRel))
      prune()
      expect(readFileSync(agentFile, 'utf-8')).not.toContain('action-log.py')
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})

// Review #2001 (c): what the self-pace gate cannot see is made visible. Every
// sync logs the sha256 of the file and of each script it names, once per
// distinct content.
describe('the sync logs a sha256 fingerprint of the extras', () => {
  const logExtraDigest = (path?: string) =>
    (scaffold as unknown as { logExtraHooksDigest: (p?: string) => void }).logExtraHooksDigest(path)
  const digestLines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter((c) => String(c[1] ?? '').includes('extra-hooks.json: sha256'))

  it('logs once per content: not again for the same bytes, again after a script changes; no file, no line', () => {
    const spy = vi.spyOn(logger, 'info')
    logExtraDigest(missingConfig) // resets the remembered digest
    expect(digestLines(spy)).toHaveLength(0)
    render(config([GATE]))
    expect(ensureExtra(TEST_AGENT, configPath)).toBe(false) // already in sync: no write, but the line came on the first sync
    const first = digestLines(spy)
    expect(first).toHaveLength(1)
    const fields = first[0][0] as { sha256: string; scripts: Record<string, string> }
    expect(fields.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.keys(fields.scripts)).toEqual([gateRel])
    writeFileSync(join(PROJECT_ROOT, gateRel), 'import sys\nsys.exit(0)  # changed\n')
    ensureExtra(TEST_AGENT, configPath)
    const second = digestLines(spy)
    expect(second).toHaveLength(2)
    expect((second[1][0] as { scripts: Record<string, string> }).scripts[gateRel]).not.toBe(fields.scripts[gateRel])
  })
})

// Review condition (c) of #3064: the owner is told, not only dashboard.log. The record sits next to the config file
// (store/.extra-hooks-digest.json in production; here the probe agent's directory, removed with it).
describe('(c) the sync announces a change to the owner through notifySecurityEvent', () => {
  const sent = () => vi.mocked(notify.notifySecurityEvent).mock.calls.map((c) => String(c[0]))
  const flush = () => new Promise((r) => setTimeout(r, 50))
  const statePath = join(agentRoot, '.extra-hooks-digest.json')
  // Forgets the in-process digest the way a dashboard restart does; its own (absent) record dir is elsewhere.
  const restart = () => (scaffold as unknown as { logExtraHooksDigest: (p?: string) => void })
    .logExtraHooksDigest(join(agentRoot, 'elsewhere', 'none.json'))
  beforeEach(() => { vi.mocked(notify.notifySecurityEvent).mockClear() })

  it('first sync: one notice and a 0600 record; many spawns and a restart with the same files: none; a changed script: one more', async () => {
    restart()
    render(config([GATE]))
    ensureExtra(TEST_AGENT, configPath)
    render(config([GATE]))
    await flush()
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('[Biztonság]')
    expect(sent()[0]).toContain(`${gateRel} új`)
    expect(statSync(statePath).mode & 0o777).toBe(0o600)
    restart()
    render(config([GATE]))
    ensureExtra(TEST_AGENT, configPath)
    await flush()
    expect(sent()).toHaveLength(1)
    writeFileSync(join(PROJECT_ROOT, gateRel), 'import sys\nsys.exit(0)  # changed\n')
    ensureExtra(TEST_AGENT, configPath)
    ensureExtra(TEST_AGENT, configPath)
    await flush()
    expect(sent()).toHaveLength(2)
    expect(sent()[1]).toContain(`${gateRel} módosult`)
  })

  it('the main-scope sync at dashboard start announces too', async () => {
    restart()
    const ensureMain = (scaffold as unknown as { ensureMainScopeExtraHookEntries: (p?: string, s?: string) => boolean }).ensureMainScopeExtraHookEntries
    ensureMain(config([GATE]), join(agentRoot, 'main-settings.local.json'))
    await flush()
    expect(sent()).toHaveLength(1)
    expect(existsSync(statePath)).toBe(true)
  })
})

// The change notice reports a write that got past the gate, so it goes to the owner through notifySecurityEvent in
// BOTH switch states, even with ALERT_ROUTE=main-agent and an inbox sink registered: it is never relayed to the main
// agent's inbox. The route is switched on the real way (the settings layer, plus a recorded inbox sink), and the relay
// is the real one behind a spy, so a call to it fails these tests twice: on the spy and in the inbox.
describe('the change notice goes to the owner in both switch states, never to the main agent inbox', () => {
  const SWITCH = 'EXTRA_HOOKS_MAIN_AGENT_WRITE'
  const inbox: string[] = []
  const owner = () => vi.mocked(notify.notifySecurityEvent).mock.calls.map((c) => String(c[0]))
  const relayed = () => vi.mocked(notify.relayAlertToMainAgent).mock.calls
  const flush = () => new Promise((r) => setTimeout(r, 50))
  // Forgets the in-process digest the way a dashboard restart does (the same as in the (c) block above).
  const restart = () => (scaffold as unknown as { logExtraHooksDigest: (p?: string) => void })
    .logExtraHooksDigest(join(agentRoot, 'elsewhere', 'none.json'))
  const switchOn = () => scaffold.extraHooksMainAgentWriteOn()

  beforeEach(() => {
    Object.assign(pinnedSettings, { ALERT_ROUTE: 'main-agent', NOTIFY_SLACK_TARGET: '', NOTIFY_SLACK_ALERT_TARGET: '' })
    inbox.length = 0
    notify.setAlertInboxSink((text) => { inbox.push(text) })
    vi.mocked(notify.notifySecurityEvent).mockClear()
    vi.mocked(notify.relayAlertToMainAgent).mockClear()
  })
  afterEach(() => {
    notify.setAlertInboxSink(null)
    for (const k of Object.keys(pinnedSettings)) delete pinnedSettings[k]
  })

  // First sync (a new file) and a changed script: two notices. The first is let out before the script changes, as in
  // the (c) block: two notices fired in the same tick were measured to reach the mocked module only once under the
  // test runner. Then waits until both are routed somewhere, and a bit more, so a late relay call would still be seen.
  async function syncTwice(): Promise<void> {
    restart()
    render(config([GATE]))
    await flush()
    writeFileSync(join(PROJECT_ROOT, gateRel), 'import sys\nsys.exit(0)  # changed for the route test\n')
    ensureExtra(TEST_AGENT, configPath)
    await vi.waitFor(() => { expect(owner().length + relayed().length).toBeGreaterThanOrEqual(2) }, { timeout: 5000, interval: 10 })
    await flush()
  }

  function expectOwnerOnly(): void {
    expect(owner()).toHaveLength(2)
    for (const text of owner()) expect(text).toContain(gateRel)
    expect(relayed()).toEqual([])
    expect(inbox).toEqual([])
  }

  it('control: with this setup the real relay does take an ordinary alert to the inbox', async () => {
    expect(await notify.relayAlertToMainAgent('probe alert', { kind: 'probe' })).toBe(true)
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toContain('probe alert')
  })

  it('switch off (the default): the owner gets both notices, the relay is never called, the inbox stays empty', async () => {
    pinnedSettings[SWITCH] = 'off'
    expect(switchOn()).toBe(false)
    await syncTwice()
    expectOwnerOnly()
  })

  it('switch on: the owner gets both notices, the relay is never called, the inbox stays empty', async () => {
    pinnedSettings[SWITCH] = 'on'
    expect(switchOn()).toBe(true)
    await syncTwice()
    expectOwnerOnly()
  })
})
