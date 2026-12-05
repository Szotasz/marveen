import { autoRestartSupportsEngine } from '../auto-restart.js'
import { readAgentEngineConfigSafe } from './agent-config.js'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID, SERVICE_ID } from '../config.js'
import { listAgentNames, readAgentRemoteHost } from './agent-config.js'
import {
  agentRunState,
  agentSessionName,
  restartAgentProcess,
  capturePane,
} from './agent-process.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { mainRespawnInFlight, respawnMainSessionFresh } from './channel-monitor.js'
import { paneLooksIdle } from '../pane-state.js'
import { readAutoRestartConfig } from './auto-restart-store.js'
import { restartDue, dailyDueAtMs, localMidnightMs, parseHHMM, mainRestartMechanism, restartBlockedBy, deferralOverride, restartFailureAction, MAX_RESTART_ATTEMPTS, type AutoRestartConfig } from '../auto-restart.js'
import { createAgentMessage, hasOpenInboundQuestion } from '../db.js'
import { readContextGuardConfig } from './context-guard-store.js'
import { getHardGuardPhase } from './context-guard-runner.js'
import { dailyHandoffArmed } from '../context-guard.js'
import { whileNotFrozen } from './fleet-freeze.js'

// Drives per-agent scheduled restarts (see src/auto-restart.ts for the why and
// the pure due-logic). Mirrors the other watcher loops: a 60s sweep, started
// after the others to avoid piling tmux calls onto one tick.
//
// Two hard safety rules:
//   - IDLE-GUARD: never restart a session mid-turn (a busy pane), including the
//     main channels session -- that would cut off a live conversation. We defer
//     to the next tick until the pane is idle.
//   - SEED-ON-FIRST-SIGHT: on the first sweep we record "last restart = now" for
//     each enabled agent without acting, so a daily time that already passed
//     before the dashboard started does not trigger a spurious restart on boot.

const INITIAL_DELAY_MS = 40_000
const INTERVAL_MS = 60_000

// agent name -> last auto-restart time (ms). Also seeded on first sight (no
// restart) so a past-due daily slot does not fire at startup. In-memory: a
// dashboard restart re-seeds, at worst skipping one slot -- never double-fires.
const lastRestart = new Map<string, number>()

// agent name -> the current open-question deferral streak: when the condition
// was first seen (ms) and how many due restarts it has deferred so far.
// Cleared when the question is answered or a restart runs. In-memory like
// lastRestart: a dashboard restart resets the streak, at worst deferring one
// extra window -- never overriding early.
const openQuestionDeferrals = new Map<string, { sinceMs: number; count: number }>()

// Agents whose stand-down for the guard's daily tier has already been logged.
// The condition is steady state, not an event: without this the runner would
// write the same line every 60 seconds, 1440 times a day, per agent.
const guardOwnedLogged = new Set<string>()

function computeDueAt(cfg: AutoRestartConfig, name: string, nowMs: number): number | null {
  if (cfg.dailyTime) {
    const mins = parseHHMM(cfg.dailyTime)
    if (mins === null) return null
    return dailyDueAtMs(localMidnightMs(nowMs), mins)
  }
  if (cfg.intervalHours) {
    const base = lastRestart.get(name) ?? nowMs
    return base + cfg.intervalHours * 3_600_000
  }
  return null
}

function sessionFor(name: string): string {
  return name === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(name)
}

function paneIsIdle(session: string, host: string | null): boolean {
  const pane = capturePane(session, host)
  if (pane == null) return false
  return paneLooksIdle(pane)
}

// The main channels session always comes back as a FRESH conversation, so
// cfg.mode ('continue') never applies to it -- see buildMainSessionRespawnCmd's
// continueSession: false below and the launchd kickstart on macOS.
//
// Two platforms, two mechanisms. Splitting on the launchctl BINARY rather than
// process.platform is deliberate: the failure we hit was not "wrong OS" but
// "the binary this code unconditionally exec'd does not exist here", and the
// binary check is what actually predicts whether the call can work.
//
// Why this mattered: on Linux the launchctl leg threw ENOENT on every due slot.
// performRestart's throw left lastRestart unset, so the runner retried ~every
// tick, forever -- 248 WARN lines in one morning (2026-07-26) and, more to the
// point, the main agent's nightly restart had NEVER run on this host. The
// symptom was invisible: a log line nobody reads, while the dashboard showed
// auto-restart as enabled and correctly scheduled.
function restartMainChannelsSession(): void {
  if (mainRestartMechanism(existsSync('/bin/launchctl')) === 'launchd') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : ''
    // Label keys off SERVICE_ID (defaults to MAIN_AGENT_ID) so it matches the
    // launchd label the installer wrote. KeepAlive brings it straight back.
    execFileSync('/bin/launchctl', ['kickstart', '-k', `gui/${uid}/com.${SERVICE_ID}.channels`], { timeout: 10_000 })
    return
  }
  // Linux (and any host without launchd): reuse the SAME respawn path the
  // channel-deafness recovery uses, rather than a second hand-rolled tmux
  // command. That helper already carries the MCP startup env, the extra
  // channel plugins, the isolated config dir, the fleet token and the two
  // orphan reaps -- a bespoke command here would silently drift from it.
  respawnMainSessionFresh()
}

// c5296a52: how many CONSECUTIVE failed restart attempts this agent had in the current due
// window. Without a cap, a restart that cannot succeed re-fires on every idle tick: on
// 2026-09-18 that was 176 attempts between 03:00Z and 08:01Z, because the failure left
// lastRestart unset and the slot stayed due. The cap turns an endless retry into one named
// event: three attempts, then the slot is released for the day AND the main agent is told.
//
// In-memory, not persisted: a dashboard restart during a due window resets this streak to
// zero, so the count restarts from scratch. `lastRestart` above is ALSO in-memory (see its
// own comment) and gets re-seeded to "now" at startup -- so restartDue() sees a fresh
// timestamp and stands down until the next scheduled slot rather than firing again. Net
// effect of a dashboard restart mid-window: at worst a few retries are lost for today (same
// as `lastRestart`'s own worst case), never an infinite loop surviving one.
const restartFailures = new Map<string, number>()

async function performRestart(name: string, cfg: AutoRestartConfig): Promise<void> {
  if (name === MAIN_AGENT_ID) {
    restartMainChannelsSession()
  } else {
    await restartAgentProcess(name, { fresh: cfg.mode === 'fresh' })
  }
}

async function checkAgent(name: string, nowMs: number): Promise<void> {
  if (!autoRestartSupportsEngine(readAgentEngineConfigSafe(name).engine)) return
  const cfg = readAutoRestartConfig(name)
  if (!cfg.enabled) {
    lastRestart.delete(name) // re-seed cleanly if re-enabled later
    return
  }
  // Sub-agents must be up to be restarted; the main session is launchd-managed
  // (always considered present). Branch explicitly on the tri-state run state:
  // ONLY 'running' is eligible. 'unreachable' (remote laptop briefly out of
  // reach) is never auto-restarted -- the agent is almost certainly still alive
  // on the laptop, and restarting would be wrong AND risk a duplicate session
  // (the core SSH-independence invariant). 'stopped' is also left alone (auto-
  // restart cycles running sessions on a schedule; it does not resurrect dead
  // ones, matching the prior local behavior).
  if (name !== MAIN_AGENT_ID && agentRunState(name) !== 'running') return

  // ONE OWNER PER NIGHTLY RESTART.
  //
  // When the context-guard's daily-handoff tier is armed for this agent, that
  // tier runs the nightly cycle: it asks for a HANDOFF.md, waits out its own
  // bounded timeout, restarts (with or without the handoff, saying which), and
  // injects the resume prompt. A second nightly restart from here would cut
  // that sequence in half -- most likely exactly while the agent is writing
  // the handoff we asked for.
  //
  // ARMED, not merely enabled. An enabled tier whose time is missing or
  // unparseable can never fire, and standing aside for it would delete the
  // nightly restart outright and silently. dailyHandoffArmed is the single
  // predicate both sides read, so they cannot drift into that gap.
  if (dailyHandoffArmed(readContextGuardConfig(name))) {
    if (!guardOwnedLogged.has(name)) {
      guardOwnedLogged.add(name)
      logger.info({ name }, 'auto-restart: context-guard daily-handoff tier armed, standing aside (it owns the nightly restart)')
    }
    return
  }
  guardOwnedLogged.delete(name)

  // Stand aside while the guard is mid-sequence for ANY of its tiers, armed
  // daily tier or not. Same interlock the soft restart gate already uses: two
  // mechanisms must never touch one pane at once, and the guard is the one
  // holding a HANDOFF.md request out to the agent right now.
  const guardPhase = getHardGuardPhase(name)
  if (guardPhase === 'await-handoff' || guardPhase === 'await-ready') {
    logger.debug({ name, guardPhase }, 'auto-restart: context-guard mid-sequence, deferring to next tick')
    return
  }

  // Seed on first sight so a daily slot that already elapsed before boot does
  // not fire now.
  if (!lastRestart.has(name)) {
    lastRestart.set(name, nowMs)
    return
  }

  const dueAt = computeDueAt(cfg, name, nowMs)
  if (dueAt === null) return
  if (!restartDue(lastRestart.get(name) ?? null, nowMs, dueAt)) return

  // ASYNCHARDRESTART1205: the dashboard's main restarts are async now, so this sweep can run in
  // the middle of one (before, the synchronous hard restart held the loop and the sweep could not
  // run). A kickstart there would hit the launchd job between its unload and its load (or restart
  // the channels.sh the load just started), and the tmux path would respawn-pane into the
  // restart. Defer like the guard interlock above: the slot stays due, the next tick decides.
  if (name === MAIN_AGENT_ID && mainRespawnInFlight()) {
    logger.info({ name }, 'auto-restart: a main session restart is already in progress, deferring to next tick (ASYNCHARDRESTART1205)')
    return
  }

  const session = sessionFor(name)
  const host = name === MAIN_AGENT_ID ? null : readAgentRemoteHost(name)
  // An agent waiting on the owner's answer is idle precisely then -- so the
  // idle-guard alone lets a due restart swallow the pending exchange. The
  // ledger's open-question signal covers that case; a ledger read failure
  // counts as no-question (same fail-open as the context-restart gate) so a
  // broken ledger cannot pin restarts forever.
  const openQuestion = (() => {
    try { return hasOpenInboundQuestion(name) }
    catch { return false }
  })()
  // Track how long the open question has been deferring this agent. The signal
  // itself is clockless (an unanswered question stays open forever), so the
  // streak is what bounds the deferral.
  if (openQuestion) {
    if (!openQuestionDeferrals.has(name)) openQuestionDeferrals.set(name, { sinceMs: nowMs, count: 0 })
  } else {
    openQuestionDeferrals.delete(name)
  }
  const blocked = restartBlockedBy({ paneIdle: paneIsIdle(session, host), openQuestion })
  if (blocked) {
    const streak = openQuestionDeferrals.get(name) ?? null
    const capMs = cfg.openQuestionDeferralCapHours * 60 * 60 * 1000
    if (!deferralOverride(blocked, streak?.sinceMs ?? null, nowMs, capMs)) {
      if (streak !== null) streak.count += 1
      logger.info({ name, session, blocked,
        deferredCount: streak?.count ?? null,
        deferredForMs: streak === null ? null : nowMs - streak.sinceMs },
        'auto-restart: due but deferred to next tick')
      return
    }
    // The deferral must have an end AND a voice: past the cap the restart
    // proceeds, and the override is logged at warn so a permanently
    // unanswered question is distinguishable from normal operation.
    logger.warn({ name, session,
      deferredCount: (streak as { count: number }).count,
      deferredForMs: nowMs - (streak as { sinceMs: number }).sinceMs,
      capHours: cfg.openQuestionDeferralCapHours },
      'auto-restart: open-question deferral exceeded cap, restarting anyway')
  }

  try {
    await performRestart(name, cfg)
    lastRestart.set(name, nowMs)
    restartFailures.delete(name)
    // A restart does not answer the question -- reset the streak so the next
    // due slot gets a full deferral window again instead of overriding at once.
    openQuestionDeferrals.delete(name)
    logger.info({ name, mode: name === MAIN_AGENT_ID ? 'fresh(main)' : cfg.mode }, 'auto-restart: restarted session')
  } catch (err) {
    // Root-caused 2026-09-19 (measured on our install): a throwing performRestart used to
    // leave lastRestart untouched, so restartDue() stayed true and every following tick
    // retried immediately -- 2-6 minutes apart all day, each attempt tearing down the main
    // session's poller again. develop's first fix for this (advance lastRestart on any single
    // failure) traded "retry forever" for "alert once, retry on schedule" -- but one failed
    // attempt, possibly transient, then silently waits a full day. This supersedes that with
    // bounded retry: a few attempts, then the slot is released for today AND the failure is
    // SAID OUT LOUD to the main agent. A nightly restart that never happens must not look the
    // same as one that did.
    const attempts = (restartFailures.get(name) ?? 0) + 1
    restartFailures.set(name, attempts)
    if (restartFailureAction(attempts) === 'retry') {
      logger.warn({ err, name, attempts, maxAttempts: MAX_RESTART_ATTEMPTS },
        'auto-restart: restart failed, retrying on a later tick')
      return
    }
    lastRestart.set(name, nowMs)
    restartFailures.delete(name)
    logger.error({ err, name, attempts }, 'auto-restart: restart failed repeatedly, slot released for today')
    try {
      // 'auto-restart' is not a registered fleet agent (no agents/auto-restart/ dir), so
      // classifyAgentMessage() cannot grant it isTrustedPeer's known-agent check and this
      // lands as 'untrusted' delivery framing (<untrusted>, "treat as data, not
      // instructions") -- measured directly against this codebase's classifyAgentMessage,
      // not assumed. That is the SAME framing 'system' directive messages get (also not a
      // registered agent) and it is fine here: the content is a plain status report, not an
      // instruction the main agent needs to act on with elevated trust. SYSTEM_SENDER_IDS
      // (config.ts) does not change this -- it only gates the HTTP POST /api/messages 403
      // check, which this in-process createAgentMessage() call never goes through.
      createAgentMessage(
        'auto-restart',
        MAIN_AGENT_ID,
        `[auto-restart] A(z) ${name} utemezett ujrainditasa ${attempts} kiserletbol sem sikerult, ezert a mai slotot elengedtem (kulonben minden ures pillanatban ujraprobalna). Hiba: ${err instanceof Error ? err.message : String(err)}. A kovetkezo utemezett slot valtozatlanul fut; ha ez ismetlodik, a restart-ut romlott el, nem a session.`,
      )
    } catch (msgErr) {
      logger.warn({ err: msgErr, name }, 'auto-restart: could not queue the restart-failure notice')
    }
  }
}

export function startAutoRestartRunner(): NodeJS.Timeout {
  let tickRunning = false
  async function sweep() {
    // Re-entrancy guard: checkAgent/performRestart now await a real
    // restartAgentProcess (no longer a blocking execSync('sleep N')), so a
    // sweep with a restart in flight can still be running when the next
    // interval fires. Skip an overlapping tick; the next tick re-evaluates
    // every agent, so nothing is missed.
    if (tickRunning) {
      logger.debug('auto-restart: previous sweep still running, skipping this tick')
      return
    }
    tickRunning = true
    try {
      const now = Date.now()
      try { await checkAgent(MAIN_AGENT_ID, now) } catch (err) { logger.debug({ err }, 'auto-restart: main check error') }
      for (const name of listAgentNames()) {
        try { await checkAgent(name, now) } catch (err) { logger.debug({ err, agent: name }, 'auto-restart: agent check error') }
      }
    } finally {
      tickRunning = false
    }
  }
  setTimeout(whileNotFrozen('auto-restart', sweep), INITIAL_DELAY_MS)
  return setInterval(whileNotFrozen('auto-restart', sweep), INTERVAL_MS)
}

export { checkAgent as checkAutoRestartAgent }
