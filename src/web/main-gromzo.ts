// GROMZOMAINAGENT1106 phase 1: the main agent on Gromzo, through the same owner-consent path as a sub-agent.
//
// The consent itself is gromzo-agents.ts (enable/check, one pending map for every slug). What is different for
// the main agent is what the "flag" and the "restart" mean:
//  - the flag is the gromzo-channel id in .env CHANNEL_PLUGINS_EXTRA, which every main launcher reads
//    (scripts/main-gromzo-launch.sh, main-gromzo-launch.ts). It is written only after mxd added the main agent;
//  - before it, the staged gromzo-local marketplace is registered in the SHARED ~/.claude/plugins (the isolated
//    config dirs are re-seeded from there on every start, agent-process.ts provisionIsolatedConfigDir);
//  - the restart is the main session's own (gateManualRestart + hardRestartMarveenChannels), never the
//    sub-agent restartAgentProcess, which would start a second main session (main-agent.ts).
// The restart waits for mxd to answer again after its reload and for the main slug NOT to be held back
// (Samu 71193 D1: an observable signal, not a timed wait). The state is kept for the panel.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { MAIN_GROMZO_PLUGIN_ID } from './main-gromzo-launch.js'
import { ensureGromzoMarketplace, type GromzoMarketplaceResult } from './gromzo-marketplace.js'
import { resolveFromPath } from '../platform.js'
import { exactTmuxTarget } from '../tmux-target.js'

const KEY = 'CHANNEL_PLUGINS_EXTRA'

export type MainGromzoTokenRead =
  | { ok: true, on: boolean, ids: string[] }
  /** ambiguous: the key appears more than once, or its value is quoted: the launchers (first line, raw) and a
   *  dotenv reader (last line, unquoted) would disagree, so nothing is written (EGM v2 codebase M3). */
  | { ok: false, code: 'env_ambiguous' | 'env_unreadable' }

function keyLines(lines: string[]): number[] {
  const out: number[] = []
  lines.forEach((l, i) => { if (l.startsWith(`${KEY}=`)) out.push(i) })
  return out
}

/** Whether .env lists the main agent's gromzo-channel id, read the way the launchers read it. */
export function readMainGromzoToken(projectRoot: string): MainGromzoTokenRead {
  const path = join(projectRoot, '.env')
  let text = ''
  try { text = existsSync(path) ? readFileSync(path, 'utf-8') : '' } catch { return { ok: false, code: 'env_unreadable' } }
  const lines = text.split('\n')
  const at = keyLines(lines)
  if (at.length > 1) return { ok: false, code: 'env_ambiguous' }
  if (at.length === 0) return { ok: true, on: false, ids: [] }
  const value = lines[at[0]].slice(KEY.length + 1)
  if (/["']/.test(value)) return { ok: false, code: 'env_ambiguous' }
  const ids = value.trim().split(/\s+/).filter(Boolean)
  return { ok: true, on: ids.includes(MAIN_GROMZO_PLUGIN_ID), ids }
}

/**
 * Adds or removes ONLY the gromzo-channel id; every other id and every other line stays as it is. Atomic
 * (temp + rename), the file's mode kept. Removing the last id drops the line (updateEnvFile cannot write an
 * empty value, EGM v2 codebase B2). Idempotent.
 */
export function setMainGromzoToken(projectRoot: string, on: boolean): { ok: true, changed: boolean } | { ok: false, code: 'env_ambiguous' | 'env_unreadable' } {
  const cur = readMainGromzoToken(projectRoot)
  if (!cur.ok) return cur
  if (cur.on === on) return { ok: true, changed: false }
  const path = join(projectRoot, '.env')
  let text = ''
  let mode = 0o600
  try {
    if (existsSync(path)) { text = readFileSync(path, 'utf-8'); mode = statSync(path).mode & 0o777 }
  } catch { return { ok: false, code: 'env_unreadable' } }
  const lines = text === '' ? [] : text.split('\n')
  const at = keyLines(lines)
  const ids = on ? [...cur.ids, MAIN_GROMZO_PLUGIN_ID] : cur.ids.filter((i) => i !== MAIN_GROMZO_PLUGIN_ID)
  const line = `${KEY}=${ids.join(' ')}`
  if (at.length === 1) {
    if (ids.length === 0) lines.splice(at[0], 1)
    else lines[at[0]] = line
  } else {
    // No line yet: append before a trailing empty line, so the file keeps ending in one newline.
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.splice(lines.length - 1, 0, line)
    else lines.push(line, '')
  }
  const tmp = `${path}.main-gromzo.${process.pid}.tmp`
  try {
    writeFileSync(tmp, lines.join('\n'), { mode })
    renameSync(tmp, path)
  } catch { return { ok: false, code: 'env_unreadable' } }
  return { ok: true, changed: true }
}

/** The staged gromzo-local marketplace in the SHARED ~/.claude/plugins, with the same arguments as the sub-agent path. */
export function registerMainGromzoMarketplace(projectRoot: string, home: string = homedir()): GromzoMarketplaceResult {
  return ensureGromzoMarketplace({
    pluginsDir: join(home, '.claude', 'plugins'),
    pluginRoot: join(home, 'marveen-local-plugins', 'gromzo'),
    projectRoot,
  })
}

/** What the panel shows for the main agent's launch side (the consent side is the shared pending map). */
export type MainGromzoLaunchState =
  | 'idle'
  | 'waiting_mxd'        // switched on; waiting for mxd to answer again after its reload and to run the main agent
  | 'restart_waiting'    // the main pane is busy (gateManualRestart): the owner restarts it from the panel
  | 'restarted'
  | 'held'               // mxd holds the main agent back (no consent it can use): no restart
  | 'marketplace_failed' // the plugin could not be registered: nothing written, no restart
  | 'env_failed'         // .env could not be written safely (ambiguous or unreadable): no restart
  | 'restart_failed'

let launchState: MainGromzoLaunchState = 'idle'
export function mainGromzoLaunchState(): MainGromzoLaunchState { return launchState }
/** Test seam. */
export function resetMainGromzoLaunchState(): void { launchState = 'idle' }

/** mxd's dash status, as far as the main agent's launch side reads it. */
export interface MainGromzoStatus { ok?: unknown, running?: unknown, held_agents?: unknown, agents?: unknown }

/** Where the main agent stands in mxd: whether mxd runs it (null: mxd has not started its agents yet), and whether its
 *  last start held it back. */
export interface MainInMxd { running: boolean | null, held: boolean }

/** The main agent in one dash status answer; null when mxd does not say (an mxd without agents.running, or no usable
 *  answer). The top-level `running` only says that mxd itself is up. */
export function mainInMxdOf(r: MainGromzoStatus, mainSlug: string): MainInMxd | null {
  if (r.ok !== true || r.running !== true) return null
  const running = (r.agents as { running?: unknown } | null | undefined)?.running
  if (running !== null && !Array.isArray(running)) return null
  return { running: running === null ? null : running.includes(mainSlug), held: isHeld(r, mainSlug) }
}

function isHeld(r: MainGromzoStatus, mainSlug: string): boolean {
  return Array.isArray(r.held_agents) && r.held_agents.includes(mainSlug)
}

export interface MainGromzoRestartDeps {
  /** dash status (or throws while mxd reloads). */
  status: () => Promise<MainGromzoStatus>
  gate: () => Promise<{ allow: boolean }>
  restart: () => Promise<{ ok: boolean }>
  sleep: (ms: number) => Promise<void>
  mainSlug: string
}

/** Counts the restarts asked for: a wait that a later one overtook (switched off meanwhile, "restart now") stops. */
let restartRun = 0

/**
 * After mxd added the main agent: wait until dash status answers again (it reloads ~0.5 s after an add) and says where
 * the main agent stands, then restart the main session if mxd runs it. While mxd still starts its agents its held list
 * is the one from before, so it decides only once they are up, or at the end of the wait. An mxd that does not say
 * which agents it runs: its first answer decides. A busy pane is not a failure: the state says the restart is waiting,
 * and the panel offers it (restartMainForGromzoNow).
 */
export async function restartMainAfterMxdReload(deps: MainGromzoRestartDeps): Promise<MainGromzoLaunchState> {
  const mine = ++restartRun
  launchState = 'waiting_mxd'
  await deps.sleep(2_000)
  let last: { held: boolean, main: MainInMxd | null } | null = null
  for (let i = 0; i < 30 && mine === restartRun; i++) {
    try {
      const r = await deps.status()
      if (r.ok === true && r.running === true) {
        last = { held: isHeld(r, deps.mainSlug), main: mainInMxdOf(r, deps.mainSlug) }
        if (last.main === null || last.main.running === true || (last.main.running === false && last.held)) break
      }
    } catch { /* still reloading */ }
    await deps.sleep(2_000)
  }
  if (mine !== restartRun) return launchState
  if (!last) { launchState = 'restart_failed'; return launchState }
  if (last.held && last.main?.running !== true) { launchState = 'held'; return launchState }
  // mxd started its agents without the main one: a restart changes nothing, and the panel says what mxd says.
  if (last.main?.running === false) { launchState = 'idle'; return launchState }
  // Still starting (null): the plugin keeps trying until mxd takes it, so the owner need not press anything later.
  return restartMainForGromzoNow(deps)
}

/** The panel's "restart now" (and the tail of the reload wait): the main pane gate first, never forced. */
export async function restartMainForGromzoNow(deps: Pick<MainGromzoRestartDeps, 'gate' | 'restart'>): Promise<MainGromzoLaunchState> {
  restartRun++
  const gate = await deps.gate()
  if (!gate.allow) { launchState = 'restart_waiting'; return launchState }
  launchState = (await deps.restart()).ok ? 'restarted' : 'restart_failed'
  return launchState
}

/**
 * The main agent's "flag on", after mxd added it: the marketplace first, then the .env id. Returns the state
 * that stops the run, or null when both are in place (the caller then schedules the restart).
 */
export function switchMainGromzoOn(projectRoot: string, home: string = homedir()): MainGromzoLaunchState | null {
  launchState = 'idle'
  const reg = registerMainGromzoMarketplace(projectRoot, home)
  if (reg !== 'present' && reg !== 'registered') { launchState = 'marketplace_failed'; return launchState }
  const w = setMainGromzoToken(projectRoot, true)
  if (!w.ok) { launchState = 'env_failed'; return launchState }
  return null
}

/** The main agent's "flag off": the .env id only. mxd keeps the agent (phase 1 never removes the main agent). */
export function switchMainGromzoOff(projectRoot: string): MainGromzoLaunchState | null {
  launchState = 'idle'
  const w = setMainGromzoToken(projectRoot, false)
  if (!w.ok) { launchState = 'env_failed'; return launchState }
  return null
}

/**
 * Whether the RUNNING main session was launched with the gromzo plugin: its pane's start command (channels.sh
 * new-session and every respawn set it) lists plugin:<gromzo id>. This is what the panel's "on, running" rests
 * on, not the .env id: on the owner's VPS the id was there and the session had never restarted (2026-11-06).
 * Only a yes/no leaves this function: the start command can carry secrets and is never returned or logged.
 * null: the pane could not be read.
 */
export function mainSessionLoadsGromzo(session: string, read: (session: string) => string = readPaneStartCommand): boolean | null {
  let cmd: string
  try { cmd = read(session) } catch { return null }
  if (!cmd.trim()) return null
  return cmd.includes(`plugin:${MAIN_GROMZO_PLUGIN_ID}`)
}

function readPaneStartCommand(session: string): string {
  return execFileSync(resolveFromPath('tmux'), ['display-message', '-p', '-t', exactTmuxTarget(session), '#{pane_start_command}'], {
    timeout: 3000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
  })
}

/**
 * The main row's launch state as the panel shows it. The in-memory run state wins while it says something
 * (a failure, a wait, held); otherwise the observable pair decides: the .env id against what the running
 * session loaded. "loaded" with the id on is "on, running"; the id on and not loaded is "restart_waiting"
 * (exactly the VPS case); the id off and still loaded is "restart_waiting" too (switched off, not restarted).
 * With the id on, mxd's own answer (`mxd`, null when it gives none) comes in too: held there is "held", also after a
 * dashboard restart, and a "held" kept from an earlier run ends with it; not running there is never "on, running".
 */
export function mainGromzoPanelState(flagOn: boolean, loaded: boolean | null, run: MainGromzoLaunchState = launchState, mxd: MainInMxd | null = null): string {
  const inMxd = flagOn ? mxd : null
  // In progress, or stopped before anything was written / restarted: say so.
  if (run === 'waiting_mxd' || run === 'marketplace_failed' || run === 'env_failed') return run
  if (run === 'held' && !inMxd) return run
  // A failed restart stays visible until the pane shows the plugin after all (the owner restarted it).
  if (run === 'restart_failed' && !(flagOn && loaded === true)) return run
  if (inMxd?.held && inMxd.running !== true) return 'held'
  if (loaded === null) return flagOn ? 'on_unknown' : 'idle'
  if (inMxd && inMxd.running !== true) return 'waiting_mxd'
  if (flagOn) return loaded ? 'running' : 'restart_waiting'
  return loaded ? 'restart_waiting' : 'idle'
}
