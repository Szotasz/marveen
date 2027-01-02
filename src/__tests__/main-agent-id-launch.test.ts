// GCALMAINAGENTID1219: every main-session launch exports MARVEEN_MAIN_SESSION_ID with the main agent's own id, so a
// hook can tell the main session from a sub-agent (GCALAUTONOMY1219 builds on it). Measured 2026-12-19 on the owner
// host: the running main session carried no agent id of its own. Not MARVEEN_AGENT_ID: the vault client already reads
// that one as the claimed agent name (vault-dashboard-client.mjs), so the main session keeps not setting it (Dani
// 46973). The four main launch paths are channels.sh (cold start), channel-watchdog.sh and stuck-modal-guard.sh
// (out-of-process respawns) and buildMainSessionRespawnCmd (the in-process respawns). The shell assignments are run
// for real in bash with the script's own quoting function; where they land in the launch command is pinned in the
// source, as the other launch-path tests do. A sub-agent never carries it: both sub-agent launch paths unset it
// (CHANNEL_SCRUB_VARS) and so does the sub-agent respawn (watchdog.sh). Only the launchers and the gate name it.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { buildMainSessionRespawnCmd } from '../web/channel-monitor.js'
import { mainConfigDecisionForTest } from '../web/main-config-decision.js'
import { CHANNEL_SCRUB_VARS, CHANNEL_TOKEN_UNSET } from '../web/agent-engine.js'
import { CODE_RESERVED_ENV_NAMES } from '../web/agent-env-reserved.js'

const REPO = process.cwd()
const read = (rel: string) => readFileSync(join(REPO, rel), 'utf8')

/** The one assignment line after the GCALMAINAGENTID1219 comment, run in bash with the script's sh_single_quote and
 *  the given variables; returns the value of `out`. */
function runAssignment(rel: string, out: string, vars: Record<string, string | null>): string {
  const sh = read(rel)
  const quote = sh.split('\n').find((l) => l.startsWith('sh_single_quote() '))
  expect(quote, `${rel}: sh_single_quote`).toBeDefined()
  const at = sh.indexOf('GCALMAINAGENTID1219')
  expect(at, `${rel}: GCALMAINAGENTID1219`).toBeGreaterThan(-1)
  const line = sh.slice(at).split('\n').map((l) => l.trim()).find((l) => l.startsWith(`${out}=`) && l.includes('MARVEEN_MAIN_SESSION_ID'))
  expect(line, `${rel}: the ${out} assignment`).toBeDefined()
  const set = Object.entries(vars).map(([k, v]) => (v === null ? `unset ${k}` : `${k}=${JSON.stringify(v)}`)).join('; ')
  const r = spawnSync('bash', ['-c', `${quote}\n${out}=""\n${set}\n${line}\nprintf '%s' "$${out}"`], { encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

/** What a bash pane does with an export prefix: the value MARVEEN_MAIN_SESSION_ID ends up with. */
function exported(prefix: string, env: Record<string, string> = {}): string {
  const r = spawnSync('bash', ['-c', `${prefix} printf '%s' "\${MARVEEN_MAIN_SESSION_ID-<unset>}"`], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

describe('channels.sh (cold start)', () => {
  const rel = 'scripts/channels.sh'
  it('exports the raw .env id; unset or empty is marveen; an odd value stays one quoted word', () => {
    expect(exported(runAssignment(rel, 'STATE_DIR_ENV', { MAIN_AGENT_ID: 'alfa' }))).toBe('alfa')
    expect(exported(runAssignment(rel, 'STATE_DIR_ENV', { MAIN_AGENT_ID: null }))).toBe('marveen')
    expect(exported(runAssignment(rel, 'STATE_DIR_ENV', { MAIN_AGENT_ID: '' }))).toBe('marveen')
    expect(exported(runAssignment(rel, 'STATE_DIR_ENV', { MAIN_AGENT_ID: "a'b; touch x" }))).toBe("a'b; touch x")
  })

  it('after the gromzo reset of STATE_DIR_ENV, never cleared again, and both launch commands carry STATE_DIR_ENV', () => {
    const sh = read(rel)
    const reset = sh.indexOf('[ "$CHANNEL_PROVIDER" = "gromzo" ] && STATE_DIR_ENV=""')
    const add = sh.indexOf('STATE_DIR_ENV="${STATE_DIR_ENV}export MARVEEN_MAIN_SESSION_ID=')
    expect(reset).toBeGreaterThan(-1)
    expect(add).toBeGreaterThan(reset)
    expect(sh.slice(add)).not.toMatch(/^\s*STATE_DIR_ENV=""/m)
    const launches = sh.slice(add).split('\n').filter((l) => l.includes('$CLAUDE --dangerously-skip-permissions'))
    expect(launches).toHaveLength(2)
    for (const l of launches) expect(l).toContain('${STATE_DIR_ENV}')
  })

  it('inside the pane command only: the script itself neither exports it nor puts it in the tmux server env', () => {
    const sh = read(rel)
    expect(sh).not.toMatch(/^\s*export MARVEEN_MAIN_SESSION_ID/m)
    expect(sh).not.toMatch(/set-environment[^\n]*MARVEEN_MAIN_SESSION_ID/)
  })
})

describe('channel-watchdog.sh (out-of-process respawn)', () => {
  const rel = 'scripts/channel-watchdog.sh'
  it('exports the raw .env id (not the session-name form); unset or empty is marveen', () => {
    expect(exported(runAssignment(rel, 'STATE_DIR_ENV', { _GZ_MAIN_ID: 'alfa' }))).toBe('alfa')
    expect(exported(runAssignment(rel, 'STATE_DIR_ENV', { _GZ_MAIN_ID: '' }))).toBe('marveen')
  })

  it('after the state-dir assignment, never cleared again, and the respawn command carries STATE_DIR_ENV', () => {
    const sh = read(rel)
    const base = sh.indexOf('[ -f "$MAIN_CHAN_DIR/.env" ] && STATE_DIR_ENV=')
    const add = sh.indexOf('STATE_DIR_ENV="${STATE_DIR_ENV}export MARVEEN_MAIN_SESSION_ID=')
    expect(base).toBeGreaterThan(-1)
    expect(add).toBeGreaterThan(base)
    expect(sh.slice(add)).not.toMatch(/^\s*STATE_DIR_ENV=""/m)
    const respawn = sh.slice(add).split('\n').find((l) => l.startsWith('RESPAWN_CMD='))
    expect(respawn).toContain('${STATE_DIR_ENV}')
    expect(respawn!.indexOf('${STATE_DIR_ENV}')).toBeLessThan(respawn!.indexOf('$CLAUDE --dangerously'))
  })
})

describe('stuck-modal-guard.sh (out-of-process respawn)', () => {
  const rel = 'scripts/stuck-modal-guard.sh'
  it('exports the raw .env id; unset or empty is marveen', () => {
    expect(exported(runAssignment(rel, 'MAIN_ID_ENV', { _gz_main: 'alfa' }))).toBe('alfa')
    expect(exported(runAssignment(rel, 'MAIN_ID_ENV', { _gz_main: '' }))).toBe('marveen')
  })

  it('the respawn command carries MAIN_ID_ENV before claude, and the raw id is read before it', () => {
    const sh = read(rel)
    const raw = sh.indexOf(`_gz_main="$(grep -E '^MAIN_AGENT_ID='`)
    const add = sh.indexOf('MAIN_ID_ENV="export MARVEEN_MAIN_SESSION_ID=')
    expect(raw).toBeGreaterThan(-1)
    expect(add).toBeGreaterThan(raw)
    const respawn = sh.slice(add).split('\n').find((l) => l.trim().startsWith('local RESPAWN_CMD='))
    expect(respawn).toContain('${MAIN_ID_ENV}')
    expect(respawn!.indexOf('${MAIN_ID_ENV}')).toBeLessThan(respawn!.indexOf('$CLAUDE_Q --dangerously'))
  })
})

describe('buildMainSessionRespawnCmd (in-process respawns)', () => {
  const build = (mainAgentId?: string) => buildMainSessionRespawnCmd({
    claudePath: '/usr/local/bin/claude',
    pluginId: 'telegram@claude-plugins-official',
    model: 'claude-opus-4-8[1m]',
    config: mainConfigDecisionForTest(),
    channelStateEnv: { name: 'TELEGRAM_STATE_DIR', dir: '/opt/marveen/.claude/channels/telegram' },
    continueSession: false,
    ...(mainAgentId !== undefined ? { mainAgentId } : {}),
  })

  it('exports the given raw id before claude', () => {
    const cmd = build('alfa')
    expect(cmd).toContain(`&& export MARVEEN_MAIN_SESSION_ID='alfa'`)
    expect(cmd.indexOf('MARVEEN_MAIN_SESSION_ID=')).toBeLessThan(cmd.indexOf('/usr/local/bin/claude'))
  })

  it('an empty raw id falls back to a non-empty id, as the shell launchers do', () => {
    expect(build('')).toMatch(/&& export MARVEEN_MAIN_SESSION_ID='[^']+'/)
    expect(build()).toMatch(/&& export MARVEEN_MAIN_SESSION_ID='[^']+'/)
  })
})

describe('a sub-agent never carries it', () => {
  it('both sub-agent launch paths unset it, also when the dashboard inherited it', () => {
    expect(CHANNEL_SCRUB_VARS).toContain('MARVEEN_MAIN_SESSION_ID')
    expect(exported(`${CHANNEL_TOKEN_UNSET} &&`, { MARVEEN_MAIN_SESSION_ID: 'marveen' })).toBe('<unset>')
    const ap = read('src/web/agent-process.ts')
    expect(ap).toContain('const unsetTokens = CHANNEL_TOKEN_UNSET')
    expect(ap).toMatch(/const buildLaunchCmd = [^\n]*&& \$\{unsetTokens\} && /)
    expect(ap).toContain('const command = `${CHANNEL_TOKEN_UNSET} && ')
  })

  it('the heartbeat workers (agent-worker.ts) unset it before claude (GCALAUTONOMY1219, Dani 47021)', () => {
    const src = read('src/web/agent-worker.ts')
    const launch = src.slice(src.indexOf('const launch ='), src.indexOf("execFileSync(TMUX, ['new-session'"))
    expect(launch).toContain('`unset MARVEEN_MAIN_SESSION_ID; ` +')
    expect(launch.indexOf('unset MARVEEN_MAIN_SESSION_ID')).toBeLessThan(launch.indexOf('shArg(claudeLaunchBin)'))
    expect(exported('unset MARVEEN_MAIN_SESSION_ID;', { MARVEEN_MAIN_SESSION_ID: 'marveen' })).toBe('<unset>')
  })

  it('the sub-agent respawn (watchdog.sh) unsets it before claude', () => {
    const sh = read('scripts/watchdog.sh')
    const cmd = sh.split('\n').find((l) => l.trim().startsWith('CMD="${ISO_ENV}'))
    expect(cmd).toMatch(/&& unset [^&]*\bMARVEEN_MAIN_SESSION_ID\b[^&]*&& /)
    expect(sh).not.toMatch(/export MARVEEN_MAIN_SESSION_ID/)
  })
})

describe('the name has no other reader, and the main session still does not set MARVEEN_AGENT_ID (Dani 46973)', () => {
  const ALLOWED = new Set([
    'scripts/channels.sh', 'scripts/channel-watchdog.sh', 'scripts/stuck-modal-guard.sh', 'scripts/watchdog.sh',
    'src/web/channel-monitor.ts', 'src/web/agent-engine.ts', 'src/web/agent-worker.ts',
    // the gate that will compare it with the main agent id (GCALAUTONOMY1219)
    'scripts/hooks/calendar-invite-gate.py',
    // the gate launcher only hands it on to that gate and decides nothing from it (HOOKFAILCLOSED1202, pinned below)
    'scripts/hooks/gate-run.sh',
    // the names an agent's "env" field refuses: a list of texts, it reads no variable (pinned below)
    'src/web/agent-env-reserved.ts',
  ])

  it('only the launchers and the gate name it in src/ and scripts/ (the vault client, vault-resolve and the header helper do not)', () => {
    const r = spawnSync('git', ['grep', '-l', 'MARVEEN_MAIN_SESSION_ID', '--', 'src', 'scripts', ':!src/__tests__', ':!scripts/__tests__'], { cwd: REPO, encoding: 'utf8' })
    const files = r.stdout.split('\n').filter(Boolean)
    expect(files.filter((f) => !ALLOWED.has(f))).toEqual([])
    for (const f of ['scripts/vault-dashboard-client.mjs', 'scripts/vault-resolve.mjs', 'scripts/vault-headers-helper.mjs']) {
      expect(read(f)).not.toContain('MARVEEN_MAIN_SESSION_ID')
    }
  })

  it('the gate launcher only hands it on: one line of its env list, no assignment and no comparison', () => {
    const lines = read('scripts/hooks/gate-run.sh').split('\n').filter((l) => l.includes('MARVEEN_MAIN_SESSION_ID'))
    expect(lines.map((l) => l.trim())).toEqual(['${MARVEEN_MAIN_SESSION_ID+"MARVEEN_MAIN_SESSION_ID=$MARVEEN_MAIN_SESSION_ID"} \\'])
  })

  it('the reserved list only names it, so that no agent\'s "env" field can set it', () => {
    const list = read('src/web/agent-env-reserved.ts')
    expect(list.split('MARVEEN_MAIN_SESSION_ID')).toHaveLength(2)
    expect(list).toContain("'MARVEEN_MAIN_SESSION_ID',")
    expect(list).not.toMatch(/process|import|require/)
    expect(CODE_RESERVED_ENV_NAMES).toContain('MARVEEN_MAIN_SESSION_ID')
  })

  it('no main launch path exports MARVEEN_AGENT_ID', () => {
    for (const f of ['scripts/channels.sh', 'scripts/channel-watchdog.sh', 'scripts/stuck-modal-guard.sh']) {
      expect(read(f)).not.toMatch(/export MARVEEN_AGENT_ID=/)
    }
    expect(read('src/web/channel-monitor.ts')).not.toContain('MARVEEN_AGENT_ID=')
  })
})
