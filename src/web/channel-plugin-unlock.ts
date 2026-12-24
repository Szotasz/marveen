// Post-respawn channel-plugin unlock for in-process tmux respawn-pane paths.
//
// scripts/channels.sh already runs an unlock probe after launching the main
// session (see PR #231 / #232): wait for the bun-poller, and if it never
// appears, the plugin is stuck in a Failed/disabled state and a manual
// /mcp + Up + Enter + Enter sequence is the only known revive. That helper
// covers cold launches (launchd start, manual `launchctl kickstart`).
//
// What it does NOT cover: the in-process respawn-pane recovery paths in
// channel-monitor.ts (resumeMarveenSession and respawnMarveenSessionFresh).
// Those call `tmux respawn-pane` directly with the claude command, completely
// bypassing channels.sh - so the post-init unlock never runs. The
// 2026-06-01 18:55 incident demonstrated this end-to-end: the keep-alive
// staleness watchdog fired respawnMarveenSessionFresh at 18:55:09, the new
// session came up cleanly, but the Telegram plugin landed in `◯ disabled`
// (likely a side-effect of a prior unlock-while-already-running cycle
// disabling it) and stayed there because no unlock probe was scheduled.
// The channel was offline for ~6 minutes until manually rescued via /mcp.
//
// This module is the in-process equivalent of the channels.sh probe.
// schedulePluginUnlockAfterRespawn() is fire-and-forget from the JS respawn
// paths; it waits past the cold-start window, gates on the provider's poller
// being absent under the claude pid (hasPluginPollerChild), and if it needs to act, sends the
// same /mcp + Up + Enter + Enter sequence. The Up wraps to the bottom of the
// MCP server list (where plugin:<provider>:<provider> lives), the first Enter
// opens its action menu, and the second Enter selects whichever first action
// is offered - "Enable" for disabled, "Reconnect" for failed. Both revive
// the plugin; the only failure mode (selecting "View tools" or "Disable" on
// a healthy plugin) is precluded by the poller-absence gate.
//
// Same caveat as channels.sh: while the keystrokes are being delivered the
// session cannot accept other input, but the helper runs in a setTimeout off
// the recovery thread and only fires once per respawn, so the cost is bounded.
//
// UNLOCKASYNCSLEEP1218: the settle waits between keystrokes are awaited timers,
// not a synchronous sleep child. The full sequence waits ~10.5 s in total, and
// as a blocking sleep that froze the whole dashboard event loop for the
// duration (measured 2026-12-17: every unlock run was followed by an
// event-loop-lag BLOCKED window, maxMs 10637-10737). The pane's send lane is
// still held across the whole sequence, so a delivery to the same session waits
// for it (the same as before); every other session and route keeps running.

import { tmuxStderr } from './tmux-stderr.js'
import { execFileSync } from 'node:child_process'
import { resolveFromPath } from '../platform.js'
import { logger } from '../logger.js'
import type { ChannelProviderType } from '../channel-provider.js'
import { tryAcquireSessionSendLane } from './session-send-lock.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { stripAllAnsi, stripGhostSuggestion, idleConsideringDimGhost, liveFooterLine } from '../pane-state.js'
import { PLUGIN_ROOT_NEEDLE } from './channel-poller-reap.js'

const TMUX = resolveFromPath('tmux')

// Mirror of scripts/channels.sh post-init grace. The plugin handshake
// (bun spawn + Telegram getMe + sendMessage) usually completes within 15s
// of the claude TUI being interactive. After scheduleIdentitySetup's
// 8s modal-dismiss + 5s /rename + a ~1s safety buffer, the prompt is ready
// around T+15s. We wait another 20s on top of that so a healthy plugin
// has time to write its bot.pid and spawn the bun child before we read.
// Total: T+35s post-respawn.
const UNLOCK_PROBE_DELAY_MS = 35_000

// If the bun child still hasn't appeared the first time we look, give it
// one more grace window before we conclude the plugin is wedged. Some
// installs see the bun process appear only after the first inbound poll,
// which can be delayed if Telegram's long-poll happens to be quiet.
const UNLOCK_PROBE_RETRY_DELAY_MS = 15_000
const UNLOCK_PROBE_MAX_RETRIES = 2

// Per-keystroke settling delays. Match the channels.sh script: opening /mcp
// renders the server list (~3s), Up scrolls to the bottom of the list (~1s),
// the first Enter opens the menu (~2s), the second Enter activates it (~3s).
const MCP_OPEN_SETTLE_MS = 3000
const KEYSTROKE_SETTLE_MS = 1500
// After the second Enter activates Enable/Reconnect, the plugin handshake
// takes a moment and Claude Code renders an action confirmation toast.
// Wait long enough for the toast to settle before Escape, otherwise the
// first Escape can be swallowed by the toast dismiss instead of backing
// out of the action menu.
const POST_UNLOCK_SETTLE_MS = 3000

// Non-blocking settle wait (UNLOCKASYNCSLEEP1218). Never a synchronous sleep:
// this module runs inside the dashboard process.
const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// Sessions with an unlock keystroke sequence in flight. While the settle waits
// were synchronous nothing else in the dashboard could run mid-sequence; now
// the monitor's menu pass can tick while /mcp is open on purpose, and its
// recovery Escape would close the menu under us -- the next Up would then
// recall the prompt history and Enter would submit it. The menu pass skips a
// session listed here (UNLOCKASYNCSLEEP1218).
const unlockInFlight = new Set<string>()

/** True while an unlock keystroke sequence is being typed into `session`. */
export function isUnlockSequenceInFlight(session: string): boolean {
  return unlockInFlight.has(session)
}

// Sessions whose most recent unlock probe found the channel plugin ABSENT from
// the /mcp list -- i.e. the plugin MCP server never loaded at all (distinct from
// a Failed/disabled plugin, which the /mcp unlock sequence CAN revive). A fresh
// restart cannot fix an absent plugin: it comes up absent again (observed
// 2026-07-01, rocket + mantis looped 5x fresh-restarts, each absent, until the
// watchdog gave up -- every restart cost the agent its whole session context).
// The down-cascade reads this to escalate to the operator after ONE restart
// instead of burning the full AGENT_MAX_RESTART_ATTEMPTS on a condition no
// restart can repair. Keyed by tmux session name; entries are re-stamped by each
// probe and cleared once the plugin is observed healthy again.
const pluginAbsentAt = new Map<string, number>()

function markPluginAbsent(session: string): void {
  pluginAbsentAt.set(session, Date.now())
}

/** Clear the absent mark once the plugin is observed healthy (recovery). */
export function clearPluginAbsent(session: string): void {
  pluginAbsentAt.delete(session)
}

/**
 * True iff an unlock probe confirmed the plugin ABSENT from the /mcp list for
 * this session within the last `withinMs`. The down-cascade uses this to cut the
 * restart budget for the absent case, since fresh-restarting cannot reload a
 * plugin that never registered.
 */
export function wasPluginConfirmedAbsent(session: string, withinMs: number): boolean {
  const at = pluginAbsentAt.get(session)
  return at != null && Date.now() - at <= withinMs
}

// UNLOCKPANEPID1217: the claude process of a pane, from a `ps -A -o pid=,ppid=,comm=`
// table. tmux's #{pane_pid} is the pane LEADER, and on this install every
// channel session is launched as `sh -c 'export PATH=...; claude ...'`, so the
// leader is `sh` and claude is its child. hasPluginPollerChild() looks for the
// poller as a DIRECT child of the pid it is given; handed the `sh` pid it never
// saw the bun poller (a grandchild), read every healthy plugin as absent, and
// typed the /mcp unlock sequence after every respawn (measured 2026-12-17:
// 120 "poller child absent" vs 0 "present" in dashboard.log, and each of the
// day's 20 menu-escape alerts 1-4 min after such an unlock on the same
// session). Same rule as claudePidOfPane (orphan-poll-loop.ts) and
// findClaudePidInTree (context-restart-gate-runner.ts): the leader itself when
// it is claude (direct shape), otherwise its child named claude (wrapper
// shape). comm is compared by basename because macOS ps prints the full path.
// null when no claude is found: the probe then skips, it never types blind.
export function claudePidFromPsTable(panePid: number, psTable: string): number | null {
  const rows: Array<{ pid: number; ppid: number; comm: string }> = []
  for (const line of psTable.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
    if (m) rows.push({ pid: parseInt(m[1], 10), ppid: parseInt(m[2], 10), comm: m[3] })
  }
  const isClaude = (comm: string) => (comm.split('/').pop() ?? '') === 'claude'
  const leader = rows.find(r => r.pid === panePid)
  if (leader && isClaude(leader.comm)) return panePid
  const child = rows.find(r => r.ppid === panePid && isClaude(r.comm))
  return child ? child.pid : null
}

function getSessionClaudePid(session: string): number | null {
  let panePid: number
  try {
    const raw = execFileSync(TMUX, ['list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid}'], {
      timeout: 3000,
      encoding: 'utf-8',
      // TMUXWINDOWATTR920: piped, so tmux's one-line error is logged below with
      // the site instead of being copied undated onto dashboard.error.log.
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n')[0]
    panePid = parseInt(raw ?? '', 10)
    if (!Number.isFinite(panePid) || panePid <= 1) return null
  } catch (err) {
    logger.warn({ site: 'channel-plugin-unlock.getSessionClaudePid', session, tmux: tmuxStderr(err) }, 'channel-plugin-unlock: failed to read session claude pid')
    return null
  }
  try {
    // PORTABILITY: `ps --ppid` is GNU-only; the whole table filtered on ppid
    // works on Linux and macOS alike.
    const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,comm='], { timeout: 5000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    const claudePid = claudePidFromPsTable(panePid, table)
    if (claudePid === null) {
      logger.warn({ site: 'channel-plugin-unlock.getSessionClaudePid', session, panePid }, 'channel-plugin-unlock: no claude process at or under the pane leader')
    }
    return claudePid
  } catch (err) {
    logger.warn({ site: 'channel-plugin-unlock.getSessionClaudePid', session, panePid, err }, 'channel-plugin-unlock: ps failed while resolving the claude pid')
    return null
  }
}

// True iff the provider's channel poller runs as a direct child of the claude
// pid -- the plugin spawns its poller as a subprocess of the claude main loop,
// so its presence under the claude pid is the most reliable liveness signal we
// have. Two shapes, either one counts:
//   - a `bun` child (the telegram plugin runs on bun);
//   - a child whose argv carries the provider's plugin cache dir
//     (`.../plugins/cache/<marketplace>/slack-channel/<ver>/...`). The
//     slack-channel plugin runs on node (tsx), so a bun-only probe never saw
//     it and fired the /mcp sequence after EVERY respawn of a healthy Slack
//     agent, parking the pane in /mcp until the menu-recovery Escape
//     (PLUGINNODEPOLLER1023, 15 measured incidents 2026-10-16..23).
// Matches the channels.sh plugin_poller_child check so the two paths agree on
// what "plugin running" means.
export function pluginPollerArgvPattern(provider: ChannelProviderType): string {
  return `/plugins/cache/[^/]+${PLUGIN_ROOT_NEEDLE[provider]}/`
}

function pgrepHit(args: string[]): boolean {
  try {
    const out = execFileSync('/usr/bin/pgrep', args, {
      timeout: 3000,
      encoding: 'utf-8',
    }).trim()
    return out.length > 0
  } catch {
    // pgrep exits 1 when there are no matches; treat as "no such child"
    return false
  }
}

function hasPluginPollerChild(claudePid: number, provider: ChannelProviderType): boolean {
  return pgrepHit(['-P', String(claudePid), 'bun'])
    || pgrepHit(['-P', String(claudePid), '-f', pluginPollerArgvPattern(provider)])
}

// Captured pane lines we use to refuse the keystrokes. Two safety gates:
// (a) the session must be at the bypass-permissions footer (the TUI's idle
// state). If we still see the modal/dialog prompt or the Resume-from-summary
// screen, the unlock keystrokes would land in the wrong context. (b) we
// never send keystrokes if `bun` *is* running - that would risk toggling
// the plugin into Disable, exactly the 2026-06-01 18:55 root cause.
function isSessionReadyForUnlock(session: string): boolean {
  try {
    const pane = execFileSync(TMUX, ['capture-pane', '-t', exactTmuxTarget(session), '-p'], {
      timeout: 3000,
      encoding: 'utf-8',
    })
    return unlockPaneReady(pane)
  } catch (err) {
    logger.warn({ err, session }, 'channel-plugin-unlock: capture-pane failed')
    return false
  }
}

/**
 * The readiness rule of isSessionReadyForUnlock over a plain capture, pure so
 * it is testable. Idle footer: claude renders it once the TUI is ready for
 * input. PANEFOOTEROUTSIDE1114: read on the LIVE footer line only
 * (liveFooterLine, the anchor detectPaneState uses). Searching the whole pane
 * let a line that merely quoted the footer -- in a message, or in an open
 * permission dialog's command -- mark a dialog as ready, and the unlock then
 * typed `/mcp` and Enter into it.
 */
export function unlockPaneReady(pane: string): boolean {
  const footer = liveFooterLine(pane)
  if (footer === null || !/bypass permissions on/.test(footer)) return false
  // Refuse if any modal is visible.
  if (/Resume from summary/.test(pane)) return false
  if (/Open System Settings/.test(pane)) return false
  return true
}

// Same verdict as channels.sh probe_pane_input_state == "idle": a COLOURED
// capture, judged by the readiness rule over both the plain view and the
// dim-stripped view (a dim placeholder in an empty box is not text). Pure over
// the capture so the decision is unit-testable; null (unreadable) is not idle.
export function unlockPaneInputIdle(colouredPane: string | null): boolean {
  if (colouredPane == null) return false
  return idleConsideringDimGhost(stripAllAnsi(colouredPane), stripGhostSuggestion(colouredPane))
}

function captureColouredPane(session: string): string | null {
  try {
    return execFileSync(TMUX, ['capture-pane', '-t', exactTmuxTarget(session), '-e', '-p'], {
      timeout: 3000,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    logger.warn({ site: 'channel-plugin-unlock.captureColouredPane', session, tmux: tmuxStderr(err) }, 'channel-plugin-unlock: coloured capture-pane failed')
    return null
  }
}

// UNLOCKPIDRECHECK1219: the claude process the probe judged is the only one the
// keystrokes are meant for. Now that the settle waits are awaited timers, the
// session can be respawned or exit between two keystrokes (a watchdog restart,
// a context-guard handoff); the next key would then land in a fresh claude --
// Up recalls its prompt history and Enter submits it. After every settle the
// pane's claude pid is read again; changed or gone -> log and stop, with no
// further key (not even an Escape: the pane now belongs to another process).
// What is left is the window between this check and the send-keys that follows
// it: two short child processes, milliseconds, not the ~10 s of the sequence.
function claudeStillSame(session: string, expectedClaudePid: number, step: string): boolean {
  const claudePid = getSessionClaudePid(session)
  if (claudePid === expectedClaudePid) return true
  logger.warn(
    { site: 'channel-plugin-unlock.sendUnlockKeystrokes', session, expectedClaudePid, claudePid, step },
    'channel-plugin-unlock: claude pid changed mid-sequence (respawn or exit) -- stopping, no further keys',
  )
  return false
}

async function sendUnlockKeystrokes(session: string, provider: ChannelProviderType, claudePid: number): Promise<void> {
  try {
    // Open the MCP dialog. Claude renders the server list within ~2s; the
    // 3s settle ensures the cursor is on the first item before we move.
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), '/mcp', 'Enter'], { timeout: 5000 })
    await settle(MCP_OPEN_SETTLE_MS)
    if (!claudeStillSame(session, claudePid, 'after /mcp open')) return

    // Safety gate: check whether the channel plugin appears in the /mcp list
    // before navigating to it. When the CC regression prevents the plugin from
    // loading at all, the list only shows google-workspace / spotify / computer-use
    // -- the Up key would select the wrong entry and Enable/Reconnect an unrelated
    // MCP server. If the provider slug is absent, bail out with Escape.
    let paneAfterOpen = ''
    try {
      paneAfterOpen = execFileSync(TMUX, ['capture-pane', '-t', exactTmuxTarget(session), '-p'], {
        timeout: 3000,
        encoding: 'utf-8',
      })
    } catch (err) {
      logger.warn({ err, session }, 'channel-plugin-unlock: capture-pane after /mcp open failed -- aborting')
      try { execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000 }) } catch { /* ignore */ }
      return
    }
    if (!paneAfterOpen.includes(provider)) {
      // Plugin is not in the MCP list (never loaded, not Failed/disabled) --
      // the unlock sequence cannot help and would target the wrong entry.
      logger.warn({ session, provider }, 'channel-plugin-unlock: provider plugin absent from /mcp list -- skipping unlock (plugin never loaded, not recoverable via /mcp)')
      // Record the absent verdict so the down-cascade escalates to the operator
      // after one restart instead of looping fresh-restarts that cannot help.
      markPluginAbsent(session)
      try { execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000 }) } catch { /* ignore */ }
      // RELOADPLUGINSABSENT1032: an absent (never-loaded) plugin is not what
      // Enable/Reconnect fixes -- there is no menu entry for it -- but a manual
      // `/reload-plugins` reliably brought it back (measured 2026-10-31, after
      // channels-respawn.log showed 157 consecutive never-started cycles that no
      // soft-reconnect/resume/hard-restart stage repaired on its own). Send the
      // same command here: it reloads skills+agents+hooks+MCP servers in one
      // shot from the main prompt, so there is no list position to get wrong.
      //
      // Only into a pane PROVEN back at an empty idle prompt: if the single
      // Escape above left a menu level open (the other branch below needs two
      // to get out), the command would be typed into the menu. Re-probe after
      // the Escape; if not idle, send ONE more Escape and re-probe again. The
      // second Escape is conditional on purpose: at an already idle prompt a
      // double Escape is not a no-op in Claude Code. Still not idle -> skip,
      // never type blind.
      try {
        await settle(KEYSTROKE_SETTLE_MS)
        if (!claudeStillSame(session, claudePid, 'after absent-plugin Escape')) return
        let idle = unlockPaneInputIdle(captureColouredPane(session))
        if (!idle) {
          execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
          await settle(KEYSTROKE_SETTLE_MS)
          if (!claudeStillSame(session, claudePid, 'after second absent-plugin Escape')) return
          idle = unlockPaneInputIdle(captureColouredPane(session))
        }
        if (!idle) {
          logger.warn({ session, provider }, 'channel-plugin-unlock: pane not back at an empty idle prompt after leaving /mcp -- skipping /reload-plugins after confirmed-absent plugin')
        } else {
          execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), '/reload-plugins', 'Enter'], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
          logger.warn({ session, provider }, 'channel-plugin-unlock: sent /reload-plugins after confirmed-absent plugin')
        }
      } catch (err) {
        logger.error({ site: 'channel-plugin-unlock.reloadAfterAbsent', err, session, tmux: tmuxStderr(err) }, 'channel-plugin-unlock: failed to send /reload-plugins after confirmed-absent plugin')
      }
      return
    }

    // Up wraps to the bottom of the list, where the plugin servers live
    // (claude lists them last). Built-in MCPs are above Plugin MCPs in the
    // sort order, so the bottommost entry is the channel plugin we want.
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Up'], { timeout: 5000 })
    await settle(KEYSTROKE_SETTLE_MS)
    if (!claudeStillSame(session, claudePid, 'after Up')) return
    // First Enter opens the action menu for the selected MCP server.
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    await settle(KEYSTROKE_SETTLE_MS)
    if (!claudeStillSame(session, claudePid, 'after first Enter')) return
    // Second Enter activates the first action - "Enable" for disabled,
    // "Reconnect" for failed. Both revive the plugin.
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
    // After activation, the pane stays in the MCP server list (Claude Code
    // does NOT auto-dismiss to the prompt). detectPaneState reads that as
    // non-idle, every scheduled tick + inter-agent msg piles up with
    // "Schedule target session busy" until someone manually presses Esc.
    // 2026-06-01 19:25 incident: the unlock probe recovered the plugin at
    // 19:27:16, but the pane stayed wedged in the MCP list until manual
    // Escape at 19:40 -- 13 minutes of dropped traffic. Escape twice to
    // back out of both menu levels (action menu -> server list -> idle
    // prompt), with a settle between so the first Escape lands before
    // the second arrives.
    await settle(POST_UNLOCK_SETTLE_MS)
    if (!claudeStillSame(session, claudePid, 'after second Enter')) return
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000 })
    await settle(KEYSTROKE_SETTLE_MS)
    if (!claudeStillSame(session, claudePid, 'after first Escape')) return
    execFileSync(TMUX, ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000 })
    logger.warn({ session }, 'channel-plugin-unlock: sent /mcp+Up+Enter+Enter+Esc+Esc unlock sequence')
  } catch (err) {
    logger.error({ err, session }, 'channel-plugin-unlock: failed to deliver unlock keystrokes')
  }
}

interface UnlockProbeState {
  session: string
  provider: ChannelProviderType
  retriesLeft: number
}

function runUnlockProbe(state: UnlockProbeState): void {
  const claudePid = getSessionClaudePid(state.session)
  if (!claudePid) {
    logger.warn({ session: state.session }, 'channel-plugin-unlock: no claude pid; skipping unlock probe')
    return
  }

  if (hasPluginPollerChild(claudePid, state.provider)) {
    // Plugin is up again -- retire any stale absent verdict so a future
    // down-spell starts from a clean restart budget.
    clearPluginAbsent(state.session)
    logger.info(
      { session: state.session, claudePid, provider: state.provider },
      'channel-plugin-unlock: plugin poller child present, plugin healthy - no unlock needed',
    )
    return
  }

  if (!isSessionReadyForUnlock(state.session)) {
    if (state.retriesLeft > 0) {
      logger.info(
        { session: state.session, retriesLeft: state.retriesLeft },
        'channel-plugin-unlock: pane not idle yet, retrying',
      )
      setTimeout(() => runUnlockProbe({ ...state, retriesLeft: state.retriesLeft - 1 }), UNLOCK_PROBE_RETRY_DELAY_MS)
      return
    }
    logger.warn({ session: state.session }, 'channel-plugin-unlock: pane never reached idle state, abandoning')
    return
  }

  // UNLOCKSTUCKENTER1219: the idle footer says the TUI takes input, not that the
  // input box is empty. With text parked in the box (a draft, a paste the
  // stuck-input pass has not cleared) the sequence would type "/mcp" after it
  // and submit both. A non-empty box holds the unlock on the same not-idle
  // ladder: no lane, no key, a retry every UNLOCK_PROBE_RETRY_DELAY_MS, and the
  // ladder's end is logged. The ladder bounds the log to one line per probe.
  if (!unlockPaneInputIdle(captureColouredPane(state.session))) {
    if (state.retriesLeft > 0) {
      logger.info(
        { session: state.session, retriesLeft: state.retriesLeft },
        'channel-plugin-unlock: parked input in the box, retrying',
      )
      setTimeout(() => runUnlockProbe({ ...state, retriesLeft: state.retriesLeft - 1 }), UNLOCK_PROBE_RETRY_DELAY_MS)
      return
    }
    logger.warn({ session: state.session }, 'channel-plugin-unlock: parked input never cleared, abandoning')
    return
  }

  // PANEWRITERS805: the unlock sequence is direct keystrokes (/mcp, Up, Enter)
  // into a pane that also receives locked deliveries. Fail-closed on a busy
  // send lane, reusing the existing not-idle retry ladder: a delivery finishes
  // within seconds, well inside the ladder's budget.
  const releaseLane = tryAcquireSessionSendLane(state.session, null)
  if (!releaseLane) {
    if (state.retriesLeft > 0) {
      logger.info(
        { session: state.session, retriesLeft: state.retriesLeft },
        'channel-plugin-unlock: pane send lane busy (delivery in flight), retrying',
      )
      setTimeout(() => runUnlockProbe({ ...state, retriesLeft: state.retriesLeft - 1 }), UNLOCK_PROBE_RETRY_DELAY_MS)
      return
    }
    logger.warn({ session: state.session }, 'channel-plugin-unlock: pane send lane never freed up, abandoning')
    return
  }

  logger.warn(
    { session: state.session, claudePid, provider: state.provider },
    'channel-plugin-unlock: plugin poller child absent after cold-start window, firing /mcp unlock sequence',
  )
  // The lane stays held until the whole keystroke sequence has settled, then is
  // released however it ended. sendUnlockKeystrokes logs its own failures; the
  // catch only keeps a surprise rejection from going unhandled.
  unlockInFlight.add(state.session)
  sendUnlockKeystrokes(state.session, state.provider, claudePid)
    .catch(err => logger.error({ err, session: state.session }, 'channel-plugin-unlock: unlock sequence rejected'))
    .finally(() => {
      unlockInFlight.delete(state.session)
      releaseLane()
    })
}

/**
 * Schedule a post-respawn unlock probe for the main channels session.
 *
 * Call this fire-and-forget right after `tmux respawn-pane` in any in-process
 * recovery path (resumeMarveenSession, respawnMarveenSessionFresh, etc.).
 * The probe waits for the new claude session to finish cold-starting, then
 * checks for the provider's poller under the claude pid (hasPluginPollerChild):
 *   - poller child present: plugin healthy, do nothing.
 *   - poller child absent + idle pane: send /mcp + Up + Enter + Enter to
 *     enable or reconnect whichever channel plugin is at the bottom of
 *     the MCP list.
 *   - poller child absent + non-idle pane: retry up to UNLOCK_PROBE_MAX_RETRIES
 *     times every UNLOCK_PROBE_RETRY_DELAY_MS before giving up.
 *
 * Idempotent across multiple respawns - each call schedules its own setTimeout
 * and the unlock-keystrokes path is itself gated on poller absence, so a stale
 * probe from a previous respawn cannot toggle a healthy plugin to Disable.
 */
export function schedulePluginUnlockAfterRespawn(session: string, provider: ChannelProviderType): void {
  setTimeout(
    () => runUnlockProbe({ session, provider, retriesLeft: UNLOCK_PROBE_MAX_RETRIES }),
    UNLOCK_PROBE_DELAY_MS,
  )
  logger.info(
    { session, provider, delayMs: UNLOCK_PROBE_DELAY_MS },
    'channel-plugin-unlock: probe scheduled after respawn',
  )
}
