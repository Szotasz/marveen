// GINSTALLNAME1229: can the main agent be reached over Gromzo? The dashboard's "no channel configured" banner looked only
// at the CHANNEL_PROVIDER token, so an install that uses Gromzo alone was told that nobody can message its main agent.
// Display only: the launch rule and the restart rules (main-channel-configured.ts) do not read this.
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { agentStopsOf } from './gromzo-agents.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { mainSessionLoadsGromzo, readMainGromzoToken } from './main-gromzo.js'
import { mxdDashCall } from './mxd-dash.js'
import { paneSignalsNow } from './routes/gromzo.js'

/** off: not on Gromzo. ok: reachable there. down: switched on, but something on the way does not work now. */
export type MainGromzoReach = 'off' | 'ok' | 'down'

export interface MainGromzoReachDeps {
  /** The .env switch. */
  flagOn: () => boolean
  /** Whether the running session was started with the Gromzo plugin; null = unknown. */
  loaded: () => boolean | null
  /** The session's pane shows a sign-in failure or channels that never started; null = unknown. */
  pane: () => { needsReauth: boolean, channelDown: boolean } | null
  /** mxd's dash status (throws when mxd does not answer). */
  status: () => Promise<Record<string, unknown>>
  mainSlug: string
}

/** The overview waits for this answer, so mxd gets less time than on its own card. */
const STATUS_TIMEOUT_MS = 2_000

const defaultDeps: MainGromzoReachDeps = {
  flagOn: () => { const t = readMainGromzoToken(PROJECT_ROOT); return t.ok && t.on },
  loaded: () => mainSessionLoadsGromzo(MAIN_CHANNELS_SESSION),
  pane: () => paneSignalsNow(MAIN_AGENT_ID),
  status: () => mxdDashCall({ verb: 'status' }, { timeoutMs: STATUS_TIMEOUT_MS }),
  mainSlug: MAIN_AGENT_ID,
}

export async function mainGromzoReach(deps: MainGromzoReachDeps = defaultDeps): Promise<MainGromzoReach> {
  // A session that still has the plugin is on Gromzo until its restart, whatever the switch says by now.
  const loaded = deps.loaded()
  if (!deps.flagOn() && loaded !== true) return 'off'
  if (loaded === false) return 'down'
  const pane = deps.pane()
  if (pane && (pane.needsReauth || pane.channelDown)) return 'down'
  let s: Record<string, unknown>
  try { s = await deps.status() } catch { return 'down' }
  if (s.ok !== true || s.running !== true || s.linked !== true) return 'down'
  if (Array.isArray(s.held_agents) && s.held_agents.includes(deps.mainSlug)) return 'down'
  // The reason decides, never the list below: it stays null for as long as mxd can start no agent.
  if (agentStopsOf(s).some((x) => x.all || x.slug === deps.mainSlug)) return 'down'
  // Absent from an older mxd, and while mxd still starts its agents: unknown, not down.
  const agents = s.agents as { running?: unknown } | null | undefined
  if (Array.isArray(agents?.running) && !agents.running.includes(deps.mainSlug)) return 'down'
  return 'ok'
}
