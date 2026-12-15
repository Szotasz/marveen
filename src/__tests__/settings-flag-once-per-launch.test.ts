// SETTINGSDUP1213: with two --settings flags Claude Code loads only the LAST one; the first is dropped without a word
// (measured by Samu on claude 2.1.346 with two SessionStart hooks: A then B fired only B, B then A only A; card comment
// 41972). Every launcher of ours passes at most one today, and nothing kept it so: this guard does. A second source of
// settings for a launch goes INTO the one file (see docs/en/channels.md, Architecture), never beside it as a second flag.
//
// What is counted, and where the count stops:
// - EXECUTED: the main session's flag variable as channels.sh, channel-watchdog.sh and stuck-modal-guard.sh assemble
//   it (their own assignment lines, run in bash with the real helpers); the watchdog's agent_sandbox_flag through its
//   --sandbox-flag hook; channel-monitor's buildMainSessionRespawnCmd.
// - FROM THE SOURCE: the launch lines themselves (a tmux command string or a here-launched command), because running
//   them starts a session. For each line the count is its literal --settings plus, for every variable it expands, every
//   --settings or flag-helper call in that variable's assignments in the same file, followed through the variables
//   those assignments expand. A flag helper counts with the weight its executed output has (FLAG_HELPERS, checked
//   below). The limit: a value that reaches the line from outside its file (an environment variable, a sourced file
//   other than the helpers) is not followed.
import { describe, it, expect, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'
import { mainConfigDecisionForTest } from '../web/main-config-decision.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { originalMainLaunch, originalShellLaunches } from './helpers/launch-contract.js'

const ROOT = join(__dirname, '..', '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf-8')
const settingsFlags = (s: string) => (s.match(/--settings\b/g) ?? []).length
const tmp = mkdtempSync(join(tmpdir(), 'settings-once-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

/** The shell helpers a launch line may call, and how many --settings each prints at most (executed below). */
const FLAG_HELPERS: Record<string, number> = { main_extra_settings_flag: 1, agent_sandbox_flag: 1, main_disallowed_tools_flag: 0 }

/** The logical line holding [anchor]: the physical line, joined with the lines a trailing backslash continues it to. */
function logicalLine(src: string, anchor: string): string {
  const lines = src.split('\n')
  const i = lines.findIndex(l => l.includes(anchor))
  expect(i, anchor).toBeGreaterThan(-1)
  let out = lines[i]
  for (let j = i; lines[j].endsWith('\\') && j + 1 < lines.length; j++) out = out.slice(0, -1) + ' ' + lines[j + 1]
  return out
}

/** --settings a piece of shell text can produce: literals, flag-helper calls, and the variables it expands. */
function shSources(src: string, text: string, seen: Set<string>): number {
  let n = settingsFlags(text)
  for (const [helper, weight] of Object.entries(FLAG_HELPERS)) n += weight * (text.split(`$(${helper} `).length - 1)
  for (const m of text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const v = m[1]
    if (seen.has(v)) continue
    const assign = new RegExp(`(?:^|[\\s!;&|(])(?:local\\s+|export\\s+)?${v}=(.*)$`, 'gm')
    // An assignment inside the text itself (the launch line's own `export PATH=...`) is that text, already counted.
    for (const a of src.matchAll(assign)) if (!text.includes(a[1].replace(/\\$/, ''))) n += shSources(src, a[1], new Set([...seen, v]))
  }
  return n
}

/** The same for a TypeScript template: literals, and every ${name} / ${name()} followed to its assignments. */
function tsSources(src: string, text: string, seen: Set<string>): number {
  let n = settingsFlags(text)
  for (const m of text.matchAll(/\$\{\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const v = m[1]
    if (seen.has(v)) continue
    const assign = new RegExp(`(?:\\b(?:const|let|var)\\s+)?\\b${v}\\s*=(?!=)(.*)$`, 'gm')
    for (const a of src.matchAll(assign)) n += tsSources(src, a[1], new Set([...seen, v]))
  }
  return n
}

describe('the flag helpers print what FLAG_HELPERS says (executed)', () => {
  const install = join(tmp, 'install')
  mkdirSync(join(install, 'store'), { recursive: true })
  writeFileSync(join(install, 'store', 'config-overrides.json'), JSON.stringify({ AGENT_DISALLOWED_TOOLS: 'Workflow,Artifact' }))
  const helper = (call: string) => execFileSync('bash', ['-c', `. "${ROOT}/scripts/main-extra-plugins-settings.sh"; ${call}`], { encoding: 'utf-8' })

  it('main_extra_settings_flag prints one --settings, main_disallowed_tools_flag none', () => {
    expect(settingsFlags(helper(`main_extra_settings_flag "${install}" telegram@claude-plugins-official slack-channel@marveen-marketplace`))).toBe(1)
    const disallowed = helper(`main_disallowed_tools_flag "${install}"`)
    expect(disallowed).toContain('--disallowedTools')
    expect(settingsFlags(disallowed)).toBe(0)
  })

  it('watchdog.sh agent_sandbox_flag prints one --settings (its --sandbox-flag hook, a stand-in sync helper)', () => {
    const fx = join(tmp, 'wd')
    mkdirSync(join(fx, 'scripts'), { recursive: true })
    mkdirSync(join(fx, 'store', 'bash-sandbox'), { recursive: true })
    writeFileSync(join(fx, 'scripts', 'watchdog.sh'), read('scripts/watchdog.sh'))
    const file = join(fx, 'store', 'bash-sandbox', 'soma.settings.json')
    writeFileSync(file, '{}')
    writeFileSync(join(fx, 'scripts', 'bash-sandbox-sync.mjs'), `process.stdout.write(${JSON.stringify(`settings=${file}\n`)})\n`)
    const out = execFileSync('bash', [join(fx, 'scripts', 'watchdog.sh'), '--sandbox-flag', 'soma'], { encoding: 'utf-8' })
    expect(out.trim()).toBe(`flag= --settings '${file}'`)
    expect(settingsFlags(out)).toBe(FLAG_HELPERS.agent_sandbox_flag)
  })
})

describe('the main session flag variable, assembled as each launcher assembles it (executed)', () => {
  // Every assignment line of the variable, in file order, run in bash after the helpers, with the extras and a
  // disallowed-tools override set, so each helper prints its flag.
  const cases: [string, string][] = [
    ['scripts/channels.sh', 'EXTRA_SETTINGS_FLAG'],
    ['scripts/channel-watchdog.sh', 'EXTRA_SETTINGS_FLAG'],
    ['scripts/stuck-modal-guard.sh', 'SETTINGS_FLAG'],
  ]
  for (const [file, v] of cases) {
    it(`${file}: ${v} carries exactly one --settings`, () => {
      const install = join(tmp, `assemble-${v}-${file.replace(/\W/g, '_')}`)
      mkdirSync(join(install, 'store'), { recursive: true })
      writeFileSync(join(install, 'store', 'config-overrides.json'), JSON.stringify({ AGENT_DISALLOWED_TOOLS: 'Workflow' }))
      const lines = read(file).split('\n').map(l => l.trim()).filter(l => new RegExp(`^(?:local\\s+)?${v}=`).test(l))
      expect(lines.length, file).toBeGreaterThan(1)
      const script = [
        `. "${ROOT}/scripts/main-extra-plugins-settings.sh"`,
        `INSTALL_DIR="${install}"; PLUGIN_ID=telegram@claude-plugins-official; PRIMARY_PLUGIN_ID="$PLUGIN_ID"; _primary_id="$PLUGIN_ID"`,
        'CHANNEL_PLUGINS_EXTRA=slack-channel@marveen-marketplace; _extra="$CHANNEL_PLUGINS_EXTRA"',
        ...lines.map(l => l.replace(/^local\s+/, '')),
        `printf '%s' "$${v}"`,
      ].join('\n')
      const value = execFileSync('bash', ['-c', script], { encoding: 'utf-8' })
      expect(value).toContain('--disallowedTools')
      expect(settingsFlags(value)).toBe(1)
    })
  }
})

describe('channel-monitor: the main session respawn (executed)', () => {
  const base = {
    claudePath: '/usr/local/bin/claude', pluginId: 'telegram@claude-plugins-official', model: 'claude-opus-5',
    continueSession: false, config: mainConfigDecisionForTest(),
    channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/opt/m/.claude/channels/telegram' },
  }
  it('one --settings with the extras file, none without', () => {
    const withFile = buildMainSessionRespawnCmd({ ...base, extraPluginIds: ['slack-channel@marveen-marketplace'], extraSettingsPath: '/opt/m/store/.main-extra-plugins.settings.json' })
    // PR 3497: the api-helper preflight (a node script, not Claude Code) gets a copy of the CLI's flags to parse.
    // originalMainLaunch checks that copy against the CLI's flags and returns the command without it.
    const cli = (cmd: string) => originalMainLaunch(cmd, PROJECT_ROOT, MAIN_AGENT_ID, base.claudePath)
    expect(settingsFlags(cli(withFile))).toBe(1)
    expect(settingsFlags(cli(buildMainSessionRespawnCmd(base)))).toBe(0)
  })
})

describe('every claude launch line: at most one --settings (from the source)', () => {
  // [file, an anchor on the launch line, the count today]. The rule is "at most one"; the exact count pins that the
  // counter still sees the flag it should (a count that fell to 0 would hide a broken counter).
  const sh: [string, string, number][] = [
    ['scripts/channels.sh', '"${AUTH_PANE_ENV}${STATE_DIR_ENV}', 1],
    ['scripts/channel-watchdog.sh', 'RESPAWN_CMD="export PATH=', 1],
    ['scripts/stuck-modal-guard.sh', 'local RESPAWN_CMD="export PATH=', 1],
    ['scripts/watchdog.sh', 'CMD="${ISO_ENV}export PATH=', 1],
    ['scripts/morning-briefing.sh', '$CLAUDE --dangerously-skip-permissions', 1],
  ]
  // PR 3497: these launch lines run the api-helper preflight first, with a copy of the CLI's flags. The preflight is
  // a node script, not Claude Code; originalShellLaunches checks the copy and returns each line without it.
  const preflight: Record<string, number> = { 'scripts/channels.sh': 2, 'scripts/channel-watchdog.sh': 1, 'scripts/stuck-modal-guard.sh': 1 }
  for (const [file, anchor, today] of sh) {
    it(`${file}`, () => {
      const src = preflight[file] ? originalShellLaunches(read(file), preflight[file]) : read(file)
      // channels.sh has the launch twice (the first start and the restart loop): both are counted.
      const lines = src.split('\n').filter(l => l.includes(anchor))
      expect(lines.length, file).toBeGreaterThan(0)
      for (const l of lines) {
        const n = shSources(src, logicalLine(src, l), new Set())
        expect(n, `${file}: ${l.trim().slice(0, 80)}`).toBeLessThanOrEqual(1)
        expect(n).toBe(today)
      }
    })
  }
  it('scripts/channels.sh: both launch lines are found', () => {
    expect(read('scripts/channels.sh').split('\n').filter(l => l.includes('"${AUTH_PANE_ENV}${STATE_DIR_ENV}')).length).toBe(2)
  })

  it('src/web/agent-process.ts: the sub-agent launch (buildLaunchCmd)', () => {
    const src = read('src/web/agent-process.ts')
    const line = logicalLine(src, 'const buildLaunchCmd = (launchCwd: string) =>')
    const n = tsSources(src, line, new Set())
    expect(n).toBeLessThanOrEqual(1)
    expect(n).toBe(1)
  })

  it('src/web/ssh-tmux.ts: the remote launch has none (a remote agent cannot be sandboxed)', () => {
    const src = read('src/web/ssh-tmux.ts')
    expect(tsSources(src, logicalLine(src, '--dangerously-skip-permissions --model'), new Set())).toBe(0)
  })

  it('src/web/channel-monitor.ts: the respawn argv has one --settings entry', () => {
    const src = read('src/web/channel-monitor.ts')
    const fn = src.slice(src.indexOf('export function buildMainSessionRespawnCmd('))
    // Comments aside: the options' doc comment names the flag too.
    const code = fn.slice(0, fn.indexOf('\n}\n')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    // PR 3497: helperFlags is the preflight's copy of the CLI flags (the executed test above checks the bytes).
    const copy = code.split('\n').filter(l => l.includes('const helperFlags = '))
    expect(copy).toHaveLength(1)
    expect(settingsFlags(copy[0])).toBe(1)
    expect(settingsFlags(code.replace(copy[0], ''))).toBe(1)
  })
})

describe('no new place passes --settings unseen', () => {
  // Every tracked source file (tests aside) that says --settings, and why it is not one more launcher. A new file here
  // fails until it is classified; a new launcher also goes into the counts above.
  const known: Record<string, string> = {
    'scripts/channels.sh': 'launcher, counted',
    'scripts/channel-watchdog.sh': 'launcher, counted',
    'scripts/stuck-modal-guard.sh': 'launcher, counted',
    'scripts/watchdog.sh': 'launcher, counted',
    'scripts/morning-briefing.sh': 'launcher, counted',
    'src/web/agent-process.ts': 'launcher, counted',
    'src/web/channel-monitor.ts': 'launcher, counted (executed)',
    'scripts/main-extra-plugins-settings.sh': 'the flag helper, executed',
    'src/web/main-extra-plugins-settings.ts': 'writes the file; comments only',
    'src/web/bash-sandbox.ts': 'writes the sandbox file; comments only',
    'scripts/bash-sandbox-e2e.sh': 'an e2e probe with one flag, not a launcher of the install',
    'src/web/agent-scaffold.ts': 'a comment',
    'src/config-registry.ts': 'a setting description',
    'scripts/hooks/db-write-gate.mjs': 'reads a --settings argument, launches nothing',
    'scripts/hook-metadata.py': "its own CLI option, not Claude Code's",
    'scripts/install-drift-repair.py': 'a comment',
    'src/web/api-helper-launch.ts': "the preflight: parses a copy of the CLI's arguments; runs the CLI only as --version",
  }
  it('the files that mention --settings are exactly the classified ones', () => {
    const files = execFileSync('git', ['grep', '-l', '-e', '--settings', '--', 'src', 'scripts', ':!src/__tests__', ':!scripts/__tests__'],
      { cwd: ROOT, encoding: 'utf-8' }).trim().split('\n').sort()
    expect(files).toEqual(Object.keys(known).sort())
  })
})
