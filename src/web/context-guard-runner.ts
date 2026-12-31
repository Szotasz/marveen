import { contextGuardSupportsEngine } from '../context-guard.js'
import { readAgentEngineConfigSafe } from './agent-config.js'
import { statSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { logger } from '../logger.js'
import { BOT_NAME, MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { hardRestartMarveenChannels, lastMainRespawnAt, MARVEEN_POST_RESPAWN_GRACE_MS, markAgentRestartPending, readConfiguredMainModel } from './channel-monitor.js'
import { shouldDeferForRecentRespawn } from './stuck-tool-call-watcher.js'
import { listAgentNames, listAllAgentNames, agentDir, readAgentModel, readAgentRemoteHost, readAgentWorksourceChannel, readAgentCustomProvider, readAgentCustomProviderContextTokens, readAgentRunAsUser } from './agent-config.js'
import { paneSessionId } from './pane-session.js'
import { configDirFor } from './main-transcript-root.js'
import {
  agentRunState,
  agentSessionName,
  restartAgentProcess,
  capturePane,
  tmuxInvocationFor,
  isSessionReadyForPrompt,
  noteSaturationBannerUntrusted,
  clearSaturationBannerOverride,
} from './agent-process.js'
import { sendSystemDirective } from './system-directive.js'
import { sendResumeWithDrain } from './resume-queue-drain.js'
import { deliverWhenReady, RESUME_DELIVERY_OPTIONS } from './resume-delivery.js'
import { notifyChannel } from '../notify.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { detectBackgroundWork, detectPaneState, hasBackgroundWork, paneShowsContextSaturation, paneShowsContextSaturationHardError } from '../pane-state.js'
import { readContextTokensFromProjectDir, readAutoCompactPointFromProjectDir, readActiveModelFromProjectDir, readTranscriptMtimeFromProjectDir, readTranscriptTailFromProjectDir, readLastTurnActivityMs, readTranscriptSessionFromProjectDir, readLastCompactionFromProjectDir } from './active-model.js'
import { readContextGuardConfig } from './context-guard-store.js'
import { agentHeavyJobs, backgroundShellsOnlyWait, gateAlive, heavyJobPaths, liveHeavyJobDeps, sessionPanePids, type GatedJob } from './heavy-job-owner.js'
import {
  aliveBeforeRestart,
  continuesHoldEpisode,
  holdStorePath,
  jobKey,
  markReported,
  planRestart,
  quoteLabel,
  sessionReplaced,
  unreportedKilled,
  readHoldStore,
  settleRestart,
  writeHoldStore,
  type Episode,
  type HeavyJobNote,
  type HoldEntry,
  type HoldStore,
} from './heavy-job-hold.js'
import { setDeliveryHoldProbe, type DeliveryHold } from './delivery-hold.js'
import {
  readPendingResumes,
  writePendingResumes,
  restorableResumeStates,
  PENDING_RESUME_TTL_MS,
  type PendingResume,
  type PendingResumeMap,
} from './context-guard-resume-store.js'
import { readOpenRequests, requestDropReason, SESSION_NOT_READABLE, writeOpenRequests, type OpenRequestMap } from './context-guard-request-store.js'
import { localMidnightMs } from '../auto-restart.js'
import { ownerQuestionHolds } from './open-question.js'
import { recordRescueFailure, clearRescueFailures } from './rescue-failure-tracker.js'
import { createAgentMessage, countRestartQueueState, listKanbanCards, hasOpenInboundQuestion } from '../db.js'
import {
  decideGuard,
  contextLimitForModel,
  withLaunchWindowMarker,
  isKnownContextModel,
  calibrateLimit,
  capAtCompaction,
  defaultCompactPoint,
  parseAutoCompactWindow,
  compactPointForWindow,
  handoffStaleMinutes,
  applyDailyHandoffSkipSweep,
  applyPeriodicHandoffSkipSweep,
  applyTaskCloseSkipSweep,
  DAILY_HANDOFF_REASON_PREFIX,
  PERIODIC_HANDOFF_REASON_PREFIX,
  TASK_CLOSE_REASON_PREFIX,
  HANDOFF_RESEND_REASON_PREFIX,
  HANDOFF_RETRY_REASON_PREFIX,
  IDLE_FLUSH_REASON_PREFIX,
  INITIAL_GUARD_STATE,
  READY_TIMEOUT_MS,
  RESUME_GIVE_UP_REASON,
  RESUME_LAPSED_PANE_REASON,
  RESUME_LAPSED_TURN_REASON,
  RESUME_WORKING_REASON,
  BUSY_OVERDUE_REASON_PREFIX,
  SIZE_STAND_DOWN_REASON_PREFIX,
  SIZE_STAND_DOWN_PENDING_REASON_PREFIX,
  compactedSinceRequest,
  type RecordedCompaction,
  BACKGROUND_WORK_CAP_REASON_MARKER,
  BACKGROUND_WAIT_REASON_MARKER,
  handoffWrittenSinceRequest,
  STALE_REFRESH_REASON_PREFIX,
  SATURATION_CREDIBLE_MIN_PCT,
  saturationBannerCredible,
  usageLimitEvidenceFromTranscript,
  usageLimitVerdict,
  USAGE_LIMIT_MAX_PARK_MS,
  type GuardState,
  type HandoffStaleness,
  type GuardInputs,
  type PeriodicHandoffRecord,
} from '../context-guard.js'
import { whileNotFrozen } from './fleet-freeze.js'

// Fleet context guard (kanban #81): acts BEFORE a session drowns in its own
// context. Sweep every agent (main included) every five minutes; at actPct ask the
// agent to write HANDOFF.md, then fresh-restart it and inject a resume prompt
// pointing at the handoff. The always-on saturation net additionally rescues a
// pane already showing "100% context used" -- unreachable by prompt dispatch,
// so nothing else can recover it (samu stall, 2026-07-18). See
// src/context-guard.ts for the why and the pure state machine; this module is
// only the I/O, mirroring auto-restart-runner.
//
// Remote-host agents are skipped: their transcripts live on the remote machine,
// so the context size cannot be measured here (v1 limitation, logged once).

const INITIAL_DELAY_MS = 270_000
const INTERVAL_MS = 300_000
/** A whole fraction of INTERVAL_MS: every fifth tick is the full sweep. */
const HANDOFF_CHECK_MS = 60_000

// How long the dispatch gate honours one sweep's "this banner is not
// credible" verdict. Expressed in SWEEPS, not minutes, so it cannot silently
// drift under the refresh rate if INTERVAL_MS ever changes: the entry has to
// outlive one missed or slow sweep, AND it has to lapse on its own if this
// runner stops (webOnly mode, guard disabled, crash) so the gate falls back to
// today's "refuse and wait for the rescue" rather than staying open.
const SATURATION_OVERRIDE_TTL_MS = 3 * INTERVAL_MS

// agent name -> guard state. In-memory: a dashboard restart re-arms every
// agent at 'idle', which is safe for the phases that owe the agent nothing.
//
// TWO exceptions. 'await-handoff': the agent was told to stop, so the request
// must end in a restart or in its withdrawal. Every write to this map mirrors
// it, once the directive landed, to store/context-guard-open-requests.json (context-guard-request-store.ts),
// and restoreOpenRequests() takes it up again when the runner starts.
//
// And 'await-ready' is NOT safe to lose. It is the
// only record that a fresh session is still owed its resume prompt, and
// nothing else will ever send it -- the agent just sits at an empty prompt.
// That obligation is mirrored to store/context-guard-pending-resume.json
// (context-guard-resume-store.ts) and re-armed by restorePendingResumes() when
// the runner starts.
class GuardStates extends Map<string, GuardState> {
  override set(name: string, state: GuardState): this {
    super.set(name, state)
    mirrorOpenRequest(name, state)
    return this
  }

  override delete(name: string): boolean {
    mirrorOpenRequest(name, null)
    return super.delete(name)
  }
}
const guardStates = new GuardStates()

// What the open-requests file holds; it is written only when an entry changes.
let openRequests: OpenRequestMap = {}

// The phase whose directive to the agent has not landed. While the agent stays in it, the file keeps what it said
// before: a request that never arrived must not end in a restart after a dashboard restart, and a request must not be
// forgotten before its withdrawal arrived.
const undelivered = new Map<string, GuardState['phase']>()

/** The directive landed: the file may follow the state again. */
function directiveLanded(name: string): void {
  undelivered.delete(name)
  mirrorOpenRequest(name, guardStates.get(name) ?? null)
}

/** The request did not reach the session: the next sweep sends it again, until the first attempt's own deadline. */
function requestFailed(name: string, before: GuardState, asked: GuardState, why: string): void {
  const now = guardStates.get(name)
  // Ended or replaced while the send ran: nothing to repeat.
  if (now?.phase !== 'await-handoff' || now.requestedAtMs !== asked.requestedAtMs) return
  const deadlineMs = before.requestUnsent ? before.deadlineMs : now.deadlineMs
  guardStates.set(name, { ...now, requestUnsent: true, deadlineMs })
  logger.warn({ name, outcome: why, deadlineMs }, 'context-guard: handoff request did not reach the session -- the next sweep sends it again')
}

function panesOf(session: string): number[] | null {
  return sessionPanePids(session, (args) => tmuxInvocationFor(args))
}

function mirrorOpenRequest(name: string, state: GuardState | null): void {
  if (undelivered.has(name)) {
    if (undelivered.get(name) === state?.phase) return
    undelivered.delete(name)
  }
  const kept = openRequests[name]
  if (state?.phase !== 'await-handoff') {
    if (!kept) return
    const { [name]: _ended, ...rest } = openRequests
    openRequests = rest
  } else {
    if (kept && JSON.stringify(kept.state) === JSON.stringify(state)) return
    // The session is the one the sequence started in, whatever runs there later.
    const panes = kept?.panes ?? panesOf(sessionFor(name))
    if (!panes) {
      logger.info({ name }, 'context-guard: session not readable, this handoff request would not survive a dashboard restart')
      return
    }
    openRequests = { ...openRequests, [name]: { panes, state } }
  }
  persistOpenRequests()
}

function persistOpenRequests(): void {
  try { writeOpenRequests(openRequests) }
  catch (err) { logger.warn({ err }, 'context-guard: open-requests persist failed') }
}

/**
 * Take up the handoff requests a previous dashboard process left open, each only
 * while the session it went to still runs and the request is recent. The next
 * sweep decides on it the way the old process would have. A resume obligation of
 * the same agent is the later state and wins, so this runs after its restore.
 */
export function restoreOpenRequests(nowMs: number): string[] {
  openRequests = readOpenRequests()
  return takeUpOpenRequests(Object.keys(openRequests), nowMs, false)
}

// Agents whose session could not be read at start (one slow tmux call is enough): the first sweep tries them once more.
let unreadableAtStart: string[] = []

function takeUpOpenRequests(names: string[], nowMs: number, lastTry: boolean): string[] {
  const restored: string[] = []
  unreadableAtStart = []
  for (const name of names) {
    const req = openRequests[name]
    if (!req) continue
    const why = !contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine) ? 'engine not guarded'
      : guardStates.has(name) ? 'a later state is known'
      : requestDropReason(req, panesOf(sessionFor(name)), nowMs)
    if (why === null) {
      guardStates.set(name, req.state)
      restored.push(name)
      continue
    }
    if (why === SESSION_NOT_READABLE && !lastTry) {
      unreadableAtStart.push(name)
      continue
    }
    logger.warn({ name, why, deadlineMs: req.state.deadlineMs, reason: req.state.handoffRequestReason }, 'context-guard: handoff request of a previous dashboard run dropped')
    mirrorOpenRequest(name, null)
  }
  if (restored.length > 0) logger.info({ agents: restored }, 'context-guard: took up open handoff request(s) from a previous dashboard run')
  return restored
}

// Write-through mirror of the persisted resume obligations. Held in memory so
// the per-sweep "drop if present" checks cost no I/O; the file is written only
// when an entry is actually added or removed.
let pendingResumes: PendingResumeMap = {}

function persistPendingResumes(): void {
  try { writePendingResumes(pendingResumes) }
  catch (err) { logger.warn({ err }, 'context-guard: pending-resume persist failed') }
}

function recordPendingResume(name: string, entry: PendingResume): void {
  pendingResumes = { ...pendingResumes, [name]: entry }
  persistPendingResumes()
}

function dropPendingResume(name: string, why: string): void {
  if (!(name in pendingResumes)) return
  const { [name]: _dropped, ...rest } = pendingResumes
  pendingResumes = rest
  persistPendingResumes()
  logger.info({ name, why }, 'context-guard: pending resume cleared')
}

/**
 * Re-arm every resume obligation a previous dashboard process left behind.
 * Live entries (younger than PENDING_RESUME_TTL_MS) put the agent back in
 * 'await-ready', so the first sweep delivers the resume prompt exactly as the
 * old process would have; expired ones are dropped with a WARN, because a
 * resume that never arrived is a fact the operator should be able to find.
 * Returns the re-armed agent names. Exported for the regression test.
 */
export function restorePendingResumes(nowMs: number): string[] {
  pendingResumes = Object.fromEntries(Object.entries(readPendingResumes()).filter(([name]) =>
    contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)))
  const { live, expired } = restorableResumeStates(pendingResumes, nowMs)
  let clamped = false
  for (const [name, st] of live) {
    if (!guardStates.has(name)) guardStates.set(name, st)
    // Clamp a future restartedAtMs ONCE, here, with the same rule
    // restorableResumeStates applied to the deadline, and persist it. Clamping
    // per sweep instead would slide the TTL edge forward on every sweep while
    // the clock stays behind the stamp, so the in-memory park would outlive the
    // deadline this restore just set.
    const entry = pendingResumes[name]
    if (entry && entry.restartedAtMs > nowMs) {
      pendingResumes = { ...pendingResumes, [name]: { ...entry, restartedAtMs: nowMs } }
      clamped = true
    }
  }
  if (clamped && expired.length === 0) persistPendingResumes()
  if (expired.length > 0) {
    for (const name of expired) {
      logger.warn(
        { name, restartedAtMs: pendingResumes[name]?.restartedAtMs, reason: pendingResumes[name]?.reason },
        'context-guard: pending resume EXPIRED across a dashboard restart -- the fresh session never got its resume prompt',
      )
      const { [name]: _expired, ...rest } = pendingResumes
      pendingResumes = rest
    }
    persistPendingResumes()
  }
  if (live.size > 0) {
    logger.info({ agents: [...live.keys()] }, 'context-guard: re-armed pending resume(s) from a previous dashboard run')
  }
  return [...live.keys()]
}

// agent name -> when the daily-handoff tier last fired (ms). Seeded on first
// sight WITHOUT firing, so a slot that already passed before the dashboard
// started does not trigger a handoff cycle at boot -- the same seed rule, for
// the same reason, as the nightly auto-restart's lastRestart map. In-memory
// like that one: a dashboard restart re-seeds and at worst skips one slot,
// which is the safe direction (a missed daily handoff costs one day of
// context; a spurious one ends a live conversation).
const lastDailyHandoff = new Map<string, number>()
// Agents whose last due daily slot was skipped for an open inbound question;
// their next due slot fires regardless (see dailyHandoffSkipSweep). In-memory
// like lastDailyHandoff: a dashboard restart forgets it, which can allow one
// more skip in a row.
const dailySkipped = new Set<string>()

/** Does the owner's open question hold this agent back (the /clear gate's rule)? undefined = unreadable. */
function dailyQuestionOpen(name: string): boolean | undefined {
  try { return ownerQuestionHolds(name) }
  catch { return undefined }
}

// agent name -> the periodic-handoff tier's last-run record (when, and the
// context size at that time). Same in-memory discipline as lastDailyHandoff:
// a dashboard restart re-seeds and at worst delays one cycle.
const lastPeriodicHandoff = new Map<string, PeriodicHandoffRecord>()
// Agents whose due periodic slot is currently HELD for an open inbound
// question (see periodicHandoffSkipSweep: held until the question clears, so
// onSkip logs once per hold). In-memory: a dashboard restart only re-logs.
const periodicSkipped = new Set<string>()

// agent name -> whether the task-close tier is currently ARMED (a card is, or
// was, open since the tier last served). In-memory: a dashboard restart
// forgets it, which at worst drops one close-to-empty edge that happened
// entirely during the outage -- the safe direction, same as every other
// in-memory record here.
const taskCloseArmed = new Map<string, boolean>()

/** Open (in_progress/waiting) kanban card count for the task-close tier, or
 *  null when unreadable. A read failure must NOT read as "queue empty" --
 *  that would fire the tier on a DB hiccup -- so the caller treats null as
 *  "still open" (taskCloseQueueOpen below), the fail-closed direction every
 *  other optional measurement in this file already takes.
 *
 *  The main agent's cards may carry either its id or its display name as the
 *  assignee (kanban-dispatch.ts canonicalAgentId accepts both), so both are
 *  counted; the SQL match is already case-insensitive. */
function openKanbanCardCount(name: string): number | null {
  try {
    const assignees = name === MAIN_AGENT_ID && BOT_NAME.toLowerCase() !== name.toLowerCase() ? [name, BOT_NAME] : [name]
    return assignees.reduce((n, agent) => n + listKanbanCards({ agent, statuses: ['in_progress', 'waiting'] }).length, 0)
  } catch { return null }
}

/** The task-close tier's "queue still open" input: an unreadable board counts as open. */
function taskCloseQueueOpen(name: string): boolean {
  const n = openKanbanCardCount(name)
  return n === null || n > 0
}

/**
 * Does anything inbound still wait for this agent, for the task-close tier?
 * Three signals, any of which holds the tier back:
 *   - the owner's open question by the /clear gate's rule (ownerQuestionHolds,
 *     the same hold the daily and periodic tiers respect);
 *   - the owner's last inbound having no outbound after it at all
 *     (hasOpenInboundQuestion), even once the drain has surfaced it: a queue
 *     that just drained while the owner's message is still unanswered is not
 *     a natural pause, it is the agent about to answer;
 *   - inter-agent messages addressed to it still pending delivery
 *     (countRestartQueueState): work is about to arrive.
 * Unlike the daily tier's read (fail-open), a failed read here counts as
 * "something waits": the tier is an optional refresh with no slot to lose,
 * and an armed edge simply retries on the next sweep.
 */
function taskCloseInboundOpen(name: string): boolean {
  try {
    if (ownerQuestionHolds(name)) return true
    if (hasOpenInboundQuestion(name)) return true
    return countRestartQueueState(name, 0).pending > 0
  } catch { return true }
}
const remoteSkipLogged = new Set<string>()
// Agents currently in the banner-vs-measurement mismatch state. The
// condition holds on EVERY sweep while a mis-tagged agent keeps running, so
// the WARN below is emitted on the state CHANGE only -- per-sweep it would be
// ~1150 lines a day into a log nobody then reads. Same idiom as
// remoteSkipLogged above.
const bannerMismatchLogged = new Set<string>()
// Usage-limit parking state per agent: 'limited' while
// parked, or 'expired:<sinceMs>' once an episode outlived
// USAGE_LIMIT_MAX_PARK_MS. A limited session stays limited for hours and the
// sweep sees it every five minutes, so the log lines are emitted on the state
// change only, like bannerMismatchLogged above.
const usageLimitLogged = new Map<string, string>()

// Heavy-job gate restart holds (scripts/heavy-job-gate.sh): one hold EPISODE
// per agent, see heavy-job-hold.ts for the invariant. Write-through mirror of
// store/context-guard-heavy-holds.json, loaded once; a failed write is logged
// and the in-memory copy still carries the invariant for this process.
let heavyEpisodes: HoldStore | null = null

function loadEpisodes(): HoldStore {
  if (heavyEpisodes !== null) return heavyEpisodes
  try {
    heavyEpisodes = readHoldStore(holdStorePath(PROJECT_ROOT))
  } catch (err) {
    // Loud, not silent: the open episodes start over from here, so a job may
    // be held for a second full bound and alerted a second time.
    logger.error({ err, path: holdStorePath(PROJECT_ROOT) },
      'context-guard: heavy-job hold store unreadable or corrupt -- starting empty (open episodes reset)')
    heavyEpisodes = {}
  }
  return heavyEpisodes
}

function episodeFor(name: string): Episode | null {
  return loadEpisodes()[name] ?? null
}

function saveEpisode(name: string, episode: Episode | null): void {
  const store = loadEpisodes()
  const before = JSON.stringify(store[name] ?? null)
  if (episode) store[name] = episode
  else delete store[name]
  if (JSON.stringify(store[name] ?? null) === before) return
  try { writeHoldStore(holdStorePath(PROJECT_ROOT), store) }
  catch (err) { logger.warn({ err }, 'context-guard: heavy-job hold persist failed') }
}

// The agents whose decision in the CURRENT sweep keeps their hold episode
// open (continuesHoldEpisode). The sweep closes every other agent's episode
// when it ends (closeEpisodesAfterSweep), so no path through checkAgent -- an
// early return, a throw, a disabled guard, a stopped agent, a cooldown -- can
// leave an episode open.
let episodeContinuesThisSweep = new Set<string>()

/** End of a sweep: an episode is one UNBROKEN run of restarting sweeps. An
 *  episode still holding an unreported 'killed' fact reports it first. */
async function closeEpisodesAfterSweep(checked?: string): Promise<void> {
  const continuing = episodeContinuesThisSweep
  episodeContinuesThisSweep = new Set()
  for (const name of Object.keys(loadEpisodes())) {
    // A single-agent check says nothing about the other agents' episodes.
    if (checked !== undefined && name !== checked) continue
    if (continuing.has(name)) continue
    await reportKilledFacts(name, episodeFor(name), 'the restart need is over')
    logger.info({ name }, 'context-guard: heavy-job hold episode closed -- the restart need is over')
    saveEpisode(name, null)
  }
}

/**
 * A gated job the guard's restart stopped is reported where that becomes
 * known (heavy-job-hold.ts unreportedKilled): a log line with the labels and
 * a message to the main agent on the same path as the pre-restart alert.
 * Marked reported only once the message went out; a failed send is logged
 * and retried by whoever drops the episode. Never throws; returns the
 * episode as saved.
 */
async function reportKilledFacts(name: string, episode: Episode | null, why: string): Promise<Episode | null> {
  const facts = unreportedKilled(episode)
  if (!episode || facts.length === 0) return episode
  const labels = facts.map((e) => `${quoteLabel(e.label)} (${e.state === 'running' ? 'futott, félbeszakadt' : 'sorban várt, el sem indult'})`)
  logger.error({ name, why, jobs: facts.map((e) => ({ label: e.label, state: e.state, pid: e.pid })) },
    'context-guard: a restart of this agent STOPPED its heavy-job gate job(s)')
  const text =
    `[CONTEXT-GUARD] A(z) "${name}" ágens restartja (${why}) LEÁLLÍTOTTA a nehéz-feladat kapus feladata(i)t: ${labels.join(', ')}. ` +
    `Az eredményük nincs meg; a kilépési kódot a ${heavyJobLogForPrompt()} adja. Ha a feladat még kell, indítsd újra a kapun át.`
  try {
    if (name === MAIN_AGENT_ID) {
      const delivered: unknown = await notifyChannel(text)
      if (delivered === false) throw new Error('operator channel send skipped or failed')
    } else {
      const msg = createAgentMessage(name, MAIN_AGENT_ID, text, 'context-guard heavy-job stopped report')
      if (!msg?.id) throw new Error('createAgentMessage returned no id')
    }
    const marked = markReported(episode, facts)
    if (episodeFor(name)) saveEpisode(name, marked)
    return marked
  } catch (err) {
    logger.error({ err, name }, 'context-guard: FAILED TO REPORT the stopped heavy-job gate job(s)')
    return episode
  }
}

// An unreadable /proc entry (EACCES under hidepid, an unparsable stat, ...) is
// not "gone": the job counts as alive, so it is never reported ended or killed.
const livenessWarned = new Set<string>()
const heavyAlive = (pid: number, start: string): boolean => {
  try {
    return gateAlive(pid, start, liveHeavyJobDeps)
  } catch (err) {
    const k = `${pid}:${start}`
    if (!livenessWarned.has(k)) {
      livenessWarned.add(k)
      logger.warn({ err, pid }, 'context-guard: heavy-job gate liveness unreadable -- counted as alive')
    }
    return true
  }
}

// A stopped gate does not vanish at once: heavy-job-gate.py forwards the signal,
// waits for its job, then tears the scope down (5 s stop timeout + up to 10 s
// emptiness wait + 3 s after cgroup.kill). The restart call itself returns
// sooner (respawn-pane -k: no wait; sub-agent stop: 2 s). So "gone after the
// restart" is read only after the gates that were alive before it had this
// long to exit; one still alive then really survived.
export const HEAVY_EXIT_WAIT_MS = 30_000
const HEAVY_EXIT_POLL_MS = 500

async function waitForGatesToExit(holds: Episode['jobs'], keys: Set<string>): Promise<void> {
  const deadline = Date.now() + HEAVY_EXIT_WAIT_MS
  const pending = () => [...keys].filter((k) => holds[k] && heavyAlive(holds[k]!.pid, holds[k]!.start))
  while (pending().length > 0 && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, HEAVY_EXIT_POLL_MS))
  }
}

/** The agent's live gated jobs and its pane pids, or null when that cannot be
 *  measured (pane pid, lock, queue or /proc unreadable). Never throws. */
function probeAgentJobs(name: string, session: string): { jobs: GatedJob[]; panes: number[] } | null {
  // A remote agent's pane pids belong to another host: matching them against
  // the local /proc could claim a stranger's job. Unmeasurable, not "none".
  // (checkAgent skips remote sub-agents before deciding today; this keeps the
  // probe honest if that ever changes.)
  if (name !== MAIN_AGENT_ID && readAgentRemoteHost(name)) {
    logger.warn({ name, session }, 'context-guard: remote-host agent, heavy-job ownership not measurable here')
    return null
  }
  try {
    const panes = sessionPanePids(session, (args) => tmuxInvocationFor(args))
    if (panes === null) return null
    return { jobs: agentHeavyJobs(panes, liveHeavyJobDeps, heavyJobPaths(PROJECT_ROOT)), panes }
  } catch (err) {
    logger.warn({ err, name, session }, 'context-guard: heavy-job gate probe failed')
    return null
  }
}

/** BGWAIT1222: the idle pane's background shells and Monitors all only wait.
 *  Sub-agents are work, and so is anything that cannot be measured. */
function backgroundOnlyWaits(name: string, session: string, pane: string): boolean {
  const w = detectBackgroundWork(pane)
  if (!w || w.agents > 0) return false
  const probe = probeAgentJobs(name, session)
  if (!probe) return false
  try {
    const queued = new Set(probe.jobs.filter((j) => j.state === 'queued').map((j) => j.pid))
    return backgroundShellsOnlyWait(probe.panes, w.shells + w.monitors, queued, liveHeavyJobDeps)
  } catch (err) {
    logger.warn({ err, name, session }, 'context-guard: background shells unmeasurable -- counted as work')
    return false
  }
}

// BGWAIT1222: a finished handoff whose restart is held this long while messages
// wait for the agent is reported to the main agent, once per handoff sequence.
const HANDOFF_STALL_ALERT_MS = 5 * 60_000
const handoffStallAlerted = new Set<string>()

function alertHandoffStall(name: string, state: GuardState, inputs: GuardInputs, why: string): void {
  if (state.phase !== 'await-handoff') {
    handoffStallAlerted.delete(name)
    return
  }
  if (handoffStallAlerted.has(name) || !inputs.paneIdle || !handoffWrittenSinceRequest(state, inputs.handoffMtime)) return
  const stalledMs = Math.min(inputs.nowMs - inputs.handoffMtime, inputs.idleMs ?? Infinity)
  if (stalledMs < HANDOFF_STALL_ALERT_MS) return
  const pending = restartQueueAtRestart(name)?.pending ?? 0
  if (pending === 0) return
  handoffStallAlerted.add(name)
  logger.warn({ name, stalledMs, pending, why }, 'context-guard: handoff finished, restart still held while messages wait')
  // The main agent's own queue is the one that stands still: the log line has to do.
  if (name === MAIN_AGENT_ID) return
  try {
    createAgentMessage(
      name,
      MAIN_AGENT_ID,
      `[CONTEXT-GUARD] A(z) "${name}" ágens ${Math.floor(stalledMs / 60_000)} perce kész az átadóval és áll, de az újraindítása vár, ` +
        `közben ${pending} üzenet vár rá. Ok: ${why}. Magától újraindul, amint az ok megszűnik vagy letelik a felső határ; ha addig nem várhat, indítsd újra kézzel.`,
      'context-guard handoff stall alert',
    )
  } catch (err) {
    logger.error({ err, name }, 'context-guard: FAILED TO RAISE the handoff stall alert')
  }
}

/**
 * A restart was decided: hold it while the agent owns a live gated job and
 * the agent's episode is younger than capMinutes (heavy-job-hold.ts
 * planRestart). Returns null to hold, else the jobs the restart will stop
 * that still need their one alert.
 */
async function heavyJobGate(name: string, session: string, nowMs: number, capMinutes: number): Promise<HoldEntry[] | null> {
  const probe = probeAgentJobs(name, session)
  if (probe === null) {
    logger.warn({ name, session }, 'context-guard: heavy-job ownership unmeasurable -- not holding the restart')
  }
  const prior = episodeFor(name)
  if (prior && probe && sessionReplaced(prior.panes, probe.panes)) {
    // the episode is dropped by planRestart: what it still owes is said now
    await reportKilledFacts(name, prior, 'the session was replaced')
  }
  const plan = planRestart(episodeFor(name), probe?.jobs ?? null, probe?.panes ?? null, nowMs, capMinutes, heavyAlive)
  saveEpisode(name, plan.episode)
  if (plan.capReached) {
    logger.warn({ name, session, episodeStartMs: plan.episode?.startMs, capMin: capMinutes },
      'context-guard: this run of restart decisions was already held for the whole bound -- not holding any longer')
  }
  const view = (e: HoldEntry) => ({ label: e.label, state: e.state, pid: e.pid, heldMin: Math.round((nowMs - e.firstSeenMs) / 60_000) })
  if (plan.firstSeen.length > 0) {
    logger.info({ name, session, jobs: plan.firstSeen.map(view), capMin: capMinutes },
      'context-guard: first sighting of a live heavy-job gate job of this agent -- its restart hold starts now')
  }
  if (plan.hold) return null
  if (plan.toAlert.length > 0) {
    logger.error({ name, session, jobs: plan.toAlert.map(view), capMin: capMinutes },
      'context-guard: restarting while the agent owns a live heavy-job gate job -- the restart will stop it')
  }
  return plan.toAlert
}

// Per-agent observed-context high-water mark, persisted across dashboard
// restarts. calibrateLimit alone is memoryless: the moment the guard
// restarts an agent, the fresh session's observation shrinks back below the
// tier step-up point, the denominator falls back to the base guess, and a
// miscalibrated agent gets restarted at the same false "over-full" reading
// every cycle -- the evidence that would have corrected the limit is
// destroyed by the very restart it triggered. Persisting the per-(agent,
// model) maximum breaks that loop: once a session has proven the window is
// bigger, the proof survives restarts. Keyed by model so a real model
// downgrade (e.g. fable-5 -> haiku) does not inherit a 1M denominator.
const HIGHWATER_PATH = join(PROJECT_ROOT, 'store', 'context-guard-highwater.json')
type HighwaterMap = Record<string, { model: string; tokens: number }>

function readHighwater(): HighwaterMap {
  try {
    const parsed = JSON.parse(readFileSync(HIGHWATER_PATH, 'utf-8'))
    return (parsed && typeof parsed === 'object') ? parsed as HighwaterMap : {}
  } catch { return {} }
}

let highwater: HighwaterMap | null = null

// `learn` false reads the stored mark without raising it: a status read must
// not change the thing it reports on, so only the guard's sweep writes.
function observedHighwater(name: string, model: string, observedNow: number, learn: boolean): number {
  if (highwater === null) highwater = readHighwater()
  const entry = highwater[name]
  const prior = entry && entry.model === model ? entry.tokens : 0
  if (learn && observedNow > prior) {
    highwater[name] = { model, tokens: observedNow }
    try { writeFileSync(HIGHWATER_PATH, JSON.stringify(highwater, null, 2)) }
    catch (err) { logger.warn({ err }, 'context-guard: highwater persist failed') }
  }
  return Math.max(observedNow, prior)
}

function sessionFor(name: string): string {
  return name === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(name)
}

function workingDirFor(name: string): string {
  return name === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(name)
}

function handoffPathFor(name: string): string {
  return join(workingDirFor(name), 'HANDOFF.md')
}

function handoffMtime(name: string): number | null {
  try { return statSync(handoffPathFor(name)).mtimeMs } catch { return null }
}

// A plain sleep counts as work (backgroundShellsOnlyWait), so a forgotten watcher holds the restart up to the busy cap.
// Only the agent knows which of its shells just wait.
export const STOP_WAITING_SHELLS = 'Ha van háttér-shelled, ami csak vár (sleep, figyelő), írd az átadóba, mire vár, és állítsd le; futó munkát ne állíts le. '

// The handoff is written and read back at every restart, so its length is paid for twice each time.
export const HANDOFF_SIZE_LIMIT = 'Az átadó legfeljebb 5000 bájt legyen (wc -c): minden szakasz röviden, az állandó korlátok és az, hogy kire vagy milyen jelre vársz, maradjanak benne, a lezárt tételből elég az azonosítója; a hosszabb részlet menjen külön fájlba, az útja az átadóba. '

export function handoffPrompt(pctRound: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] A munkakontextusod ~${pctRound}%-on van -- kritikus. ` +
    `NE folytasd a feladatot. EGYETLEN dolgod ebben a körben: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(purpose: a folyamatban lévő feladat folytatása friss kontextusban; Goal / Current Progress / What Worked / What Didn't Work / Next Steps szekciók, ` +
    `konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal; a Next Steps MINDEN tétele mellé írd a kártyája azonosítóját, vagy ha nincs kártyája, azt, hogy "KÁRTYA NÉLKÜL"). Ha nincs aktív feladatod, írd bele hogy nincs. ` +
    `${HANDOFF_SIZE_LIMIT}${STOP_WAITING_SHELLS}Utána ÁLLJ MEG -- a rendszer friss kontextussal újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * CGUARDSTANDDOWN1221: the size handoff request is withdrawn. The request told
 * the agent to stop working and wait for the restart; when the context has
 * since dropped well below the threshold (a compaction) the guard stands down,
 * and the agent has to hear that, or it keeps waiting for a restart that will
 * not come. No restart means no resume prompt either, so the shells it stopped
 * on the request (STOP_WAITING_SHELLS) are named here.
 */
export function sizeStandDownPrompt(pctRound: number): string {
  return (
    `[CONTEXT-GUARD] Az átadás-kérés visszavonva: a kontextusod közben ~${pctRound}%-ra esett (tömörítés után), újraindítás nem lesz. ` +
    `Folytasd a munkát onnan, ahol abbahagytad; a megírt HANDOFF.md maradhat. ` +
    `Amit a kérésre leállítottál (figyelő, várakozó shell), indítsd újra; az átadóban áll, mire vártál.`
  )
}

/**
 * Handoff request for the idle-flush tier.
 *
 * Separate wording from handoffPrompt on purpose. That one tells an agent its
 * context is critical and to drop what it is doing, which is true at 90% of the
 * window and false here: this tier only ever fires on a session that has been
 * quiet for the configured idle period, so there is nothing in flight to drop.
 * Reusing the alarming text would push an idle agent into treating a routine
 * housekeeping restart as an emergency.
 */
export function idleFlushHandoffPrompt(tokens: number, idleMinutes: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] Rutin karbantartás, nem vészhelyzet. A sessionöd kontextusa ~${Math.round(tokens / 1000)}k token, ` +
    `és ${idleMinutes} perce nincs benne aktivitás, ezért friss kontextussal indítalak újra -- így olcsóbb és gyorsabb lesz a következő kör. ` +
    `EGYETLEN dolgod: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(Goal / Current Progress / What Worked / What Didn't Work / Next Steps, konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal; a Next Steps MINDEN tétele mellé írd a kártyája azonosítóját, vagy ha nincs kártyája, azt, hogy "KÁRTYA NÉLKÜL"). ` +
    `Ha nincs félbehagyott feladatod, írd bele hogy nincs -- az is teljes értékű válasz. ` +
    `${HANDOFF_SIZE_LIMIT}${STOP_WAITING_SHELLS}Utána ÁLLJ MEG; a rendszer újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * Handoff request for the daily tier.
 *
 * A fourth wording, for the same reason the idle tier needed a third: this
 * agent's context is not critical (the act tier would have fired) and not
 * expensive (the idle tier would have), so both of those texts would state
 * something untrue about its session. What IS true is the only thing this
 * prompt claims: the scheduled restart is about to happen, and whatever is
 * not written down will not survive it.
 */
export function dailyHandoffPrompt(atTime: string, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] Ütemezett napi újraindítás (${atTime}), nem vészhelyzet és nem hiba. ` +
    `A sessionöd hamarosan friss kontextussal indul újra, és ami nincs leírva, az nem éli túl. ` +
    `EGYETLEN dolgod ebben a körben: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(Goal / Current Progress / What Worked / What Didn't Work / Next Steps, konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal; a Next Steps MINDEN tétele mellé írd a kártyája azonosítóját, vagy ha nincs kártyája, azt, hogy "KÁRTYA NÉLKÜL"). ` +
    `Ha nincs félbehagyott feladatod, írd bele hogy nincs -- az is teljes értékű válasz. ` +
    `${HANDOFF_SIZE_LIMIT}${STOP_WAITING_SHELLS}Utána ÁLLJ MEG; a rendszer újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * Handoff request for the periodic tier. Same honesty rule as the daily
 * prompt: pct is null for a periodic-only agent, so the only true claim is
 * that the clock slot came round and the session is about to be refreshed.
 */
export function periodicHandoffPrompt(everyMinutes: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] Ütemezett, ${everyMinutes} percenkénti frissítés, nem vészhelyzet és nem hiba. ` +
    `A sessionöd hamarosan friss kontextussal indul újra, és ami nincs leírva, az nem éli túl. ` +
    `EGYETLEN dolgod ebben a körben: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(Goal / Current Progress / What Worked / What Didn't Work / Next Steps, konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal; a Next Steps MINDEN tétele mellé írd a kártyája azonosítóját, vagy ha nincs kártyája, azt, hogy "KÁRTYA NÉLKÜL"). ` +
    `Ha nincs félbehagyott feladatod, írd bele hogy nincs -- az is teljes értékű válasz. ` +
    `${HANDOFF_SIZE_LIMIT}${STOP_WAITING_SHELLS}Utána ÁLLJ MEG; a rendszer újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * Handoff request for the task-close tier: the agent's kanban queue just
 * drained, so the prompt says exactly that and nothing about context size.
 */
export function taskCloseHandoffPrompt(handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] Lezárult az utolsó nyitott kanban-kártyád, és nincs megválaszolatlan bejövő üzeneted: ` +
    `ez természetes szünet, a sessionöd most friss kontextussal indul újra. Nem vészhelyzet és nem hiba. ` +
    `EGYETLEN dolgod ebben a körben: írj HANDOFF.md-t a /handoff skill struktúrája szerint ide: ${handoffPath} ` +
    `(Goal / Current Progress / What Worked / What Didn't Work / Next Steps, konkrét fájl-útvonalakkal és kanban kártya-azonosítókkal; a Next Steps MINDEN tétele mellé írd a kártyája azonosítóját, vagy ha nincs kártyája, azt, hogy "KÁRTYA NÉLKÜL"). ` +
    `Ha nincs félbehagyott feladatod, írd bele hogy nincs -- az is teljes értékű válasz. ` +
    `${HANDOFF_SIZE_LIMIT}${STOP_WAITING_SHELLS}Utána ÁLLJ MEG; a rendszer újraindít és a HANDOFF.md-ből folytatod.`
  )
}

/**
 * A handoff refresh request: the agent DID write a handoff, then kept working,
 * so the artifact no longer covers the session. Distinct wording from both
 * other requests -- "write a handoff" would read as a bug ("I already did"),
 * and the critical-context alarm may be false here.
 */
export function staleRefreshHandoffPrompt(staleMinutes: number, handoffPath: string): string {
  return (
    `[CONTEXT-GUARD] A HANDOFF.md-d megvan, de az írása óta ~${staleMinutes} perc érdemi munka történt, ` +
    `tehát a mostani állapotot MÁR NEM fedi (döntések, verdiktek, üzenetváltások hiányoznak belőle). ` +
    `EGYETLEN dolgod ebben a körben: frissítsd a HANDOFF.md-t itt: ${handoffPath} úgy, hogy a legutóbbi munkát is tartalmazza ` +
    `(mi dőlt el, mi került leadásra, mi a következő lépés). ${HANDOFF_SIZE_LIMIT}${STOP_WAITING_SHELLS}Utána ÁLLJ MEG -- a rendszer friss kontextussal újraindít és ebből folytatod.`
  )
}

/**
 * The resume-prompt lines about heavy-job gate jobs, from the facts
 * measured around the restart. Empty when there were none. The fresh session
 * is the only reader that can re-run a killed job, and nothing else tells it:
 * the Bash output went to the old session.
 */
export function heavyJobResumeText(note: HeavyJobNote | null | undefined, logPath: string = heavyJobLogForPrompt()): string {
  if (!note) return ''
  let out = ''
  const running = note.killed.filter((k) => k.state === 'running').map((k) => k.label)
  const queued = note.killed.filter((k) => k.state === 'queued').map((k) => k.label)
  if (running.length > 0 || queued.length > 0) {
    out +=
      `NEHÉZ FELADAT: a restart LEÁLLÍTOTTA a nehéz-feladat kapun (scripts/heavy-job-gate.sh) futó feladatodat` +
      (running.length > 0 ? ` (futott, félbeszakadt: ${running.map(quoteLabel).join(', ')})` : '') +
      (queued.length > 0 ? ` (sorban várt, EL SEM INDULT: ${queued.map(quoteLabel).join(', ')})` : '') +
      ` -- a restartot legfeljebb ~${note.heldMinutes} percig tartottam miatta. Az eredménye NINCS meg: ` +
      `nézd meg a ${logPath} utolsó sorait ezekre a label-ekre, és ha a feladat még kell, indítsd újra a kapun át. `
  }
  if (note.ended.length > 0) {
    out +=
      `NEHÉZ FELADAT: ez(ek) a kapus feladatod a restart előtt véget ért: ${note.ended.map(quoteLabel).join(', ')}. ` +
      `A kimenetét az előző session kapta, nem te: a kilépési kódot a ${logPath} "finish" (vagy "refuse") sora adja, ` +
      `az eredményt a feladat saját kimeneti fájljai. `
  }
  return out
}

/**
 * BGWORKDEFER1219: the restart-notice line for a restart that went ahead while
 * the pane still ran background work, because the sequence had already held it
 * for backgroundWorkDeferMaxMinutes. Empty for every other restart. The counts
 * come from the pane captured on this sweep (the live footer), so the
 * supervisor knows what died with the session and can have it re-run.
 */
export function backgroundWorkKilledLine(reason: string, pane: string | null, capMinutes: number): string {
  if (!reason.includes(BACKGROUND_WORK_CAP_REASON_MARKER)) return ''
  const w = detectBackgroundWork(pane)
  const agents = w && w.agents > 0 ? `${w.agents} sub-agent/workflow` : ''
  const parts = w
    ? [
        w.shells > 0 ? `${w.shells} shell` : '',
        w.monitors > 0 ? `${w.monitors} monitor` : '',
        // The shared counter already includes the rows under the footer.
        w.tasks ? `${w.tasks} background task${agents && `, koztuk ${agents}`}` : agents,
      ].filter(Boolean)
    : []
  return (
    ` FIGYELEM: a restart LEALLITOTTA a futo HATTERMUNKAT` +
    (parts.length > 0 ? ` (${parts.join(', ')})` : '') +
    `: ${capMinutes} percig tartottam vissza miatta, tovabb nem. Az eredmenye NINCS meg; ha a futas meg kell, inditsatok ujra.`
  )
}

/** The gate's JSONL log as the prompt names it: relative to the install root
 *  when it lives under it (the usual store/heavy-job-log.jsonl), else absolute. */
function heavyJobLogForPrompt(): string {
  const log = heavyJobPaths(PROJECT_ROOT).log
  const rel = relative(PROJECT_ROOT, log)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : log
}

/**
 * The queue sentence of the restart notice. The notice used to tell the main
 * agent that messages sent to the old session "may have been lost -- check and
 * resend them", without measuring anything. Resending is usually wrong: pending
 * rows are delivered into the fresh session once it is ready, and the resume
 * prompt tells the fresh session to re-read the restart window itself, so a
 * resend lands as a duplicate in the very session that was just restarted to
 * get its context down. The sentence now carries the counts instead; the rows
 * the router will not retry are the failed ones. Exported so a test pins it.
 */
export function restartNoticeQueueText(queue: { pending: number; failed: number } | null): string {
  if (queue === null) {
    return ' A sor allapotat NEM tudtam megmerni -- ellenorizd kezzel, mielott barmit ujrakuldenel.'
  }
  return ` A sor a restart pillanataban: ${queue.pending} pending, ${queue.failed} failed (utolso ora).` +
    (queue.failed > 0
      ? ` A ${queue.failed} failed sort a router mar NEM probalja ujra -- ezeket nezd meg (a 'result' mezo mondja meg, miert buktak).`
      : '') +
    (queue.pending > 0
      ? ` A ${queue.pending} pending sort a router a friss sessionbe kezbesiti, amint az kesz -- NE kuldd ujra, mert duplikalodik.`
      : '') +
    ' A regi sessionbe az utolso percekben kezbesitett uzeneteket a resume prompt alapjan a friss session maga olvassa vissza -- ezeket se kuldd ujra.' +
    // Both promises need the resume to happen; a ready-timeout gives it up, and then nothing re-reads.
    ' Mindez akkor all, ha a friss session elindul es megkapja a resume promptot; ha nem, a sort es ezeket az uzeneteket kezzel nezd meg.'
}

/** Counts the queue for the restart notice; a failed count yields null, not a guess. */
export function restartQueueAtRestart(name: string): { pending: number; failed: number } | null {
  try {
    return countRestartQueueState(name, Math.floor(Date.now() / 1000) - 3600)
  } catch (err) {
    logger.warn({ err, name }, 'context-guard: queue count for the restart notice failed')
    return null
  }
}

export function resumePrompt(
  name: string,
  handoffPath: string,
  hadHandoff: boolean,
  staleMinutes: HandoffStaleness = null,
  heavyJobs: HeavyJobNote | null = null,
  restartReason = '',
): string {
  const base =
    // Wording covers both tiers that lead here: "grew too large" is true at the
    // act threshold and true of an idle-flush, where the context was heavy but
    // the window was nowhere near full. "megtelt" would be false in that case.
    `[CONTEXT-GUARD] Friss kontextussal indultál, mert az előző session kontextusa túl nagyra nőtt (auto-handoff). `
  const source = !hadHandoff
    ? `HANDOFF.md nem készült el időben, ezért az élő forrásokból dolgozz. `
    : staleMinutes === 'unknown'
      // A missing measurement must not impersonate a fresh one: say that the
      // freshness was unverifiable, so the agent cross-checks instead of
      // trusting the artifact blindly.
      ? `Első lépés: olvasd be ${handoffPath} -- ez az előző session átadója, de a FRISSESSÉGÉT NEM TUDTAM MEGMÉRNI. ` +
        `Kezeld óvatosan: vesd össze a kanban-kommentekkel és az inter-agent üzenetekkel, mielőtt a Next Steps-e szerint cselekednél. `
      : typeof staleMinutes === 'number' 
      // A stale handoff presented as current re-opens already-decided
      // questions; say the gap out loud and route the agent to the live
      // sources FIRST for the uncovered window.
      ? `Első lépés: olvasd be ${handoffPath} -- ez az előző session átadója, DE ELAVULT: az utolsó ~${staleMinutes} perc munkája NINCS benne. ` +
        `A hiányzó szakaszt az élő forrásokból pótold (kanban-kommentek, inter-agent üzenetek, hot memóriák), MIELŐTT a handoff Next Steps-e szerint cselekednél. `
      : `Első lépés: olvasd be ${handoffPath} -- ez az előző session átadója. `
  return (
    base + source + heavyJobResumeText(heavyJobs) +
    (restartReason.includes(BACKGROUND_WAIT_REASON_MARKER)
      ? `HÁTTÉR-VÁRAKOZÁS: a restart leállította a háttérben várakozó figyelőidet. Amire az átadó szerint még vársz, arra indíts új figyelőt. `
      : '') +
    `Utána ellenőrizd a kanban tábládat (in_progress kártyák, assignee=${name}) és a hot memóriáidat, ` +
    `és FOLYTASD a megkezdett munkát magadtól. Ne kezdd elölről ami a handoff szerint már kész. ` +
    // HANDOFFKARTYA1118: a fresh session that continued from the kanban alone
    // dropped an agreed handoff item that had no card. Only when a handoff exists.
    (hadHandoff
      ? `A HANDOFF Next Steps MINDEN tétele teendő akkor is, ha nincs kártyája: ebben az első körben minden kártya nélküli tételre hozz létre kártyát ` +
        `(vagy írd a tétel mellé, miért nem kell). A kanban NEM a teljes teendőlista. `
      : '') +
    // ORSICTX912: msg 23670 was delivered SEVEN SECONDS after the guard kill
    // started, into the dying session -- the queue marked it delivered, the
    // fresh session had no reason to look, and completed_at is unused (0/37
    // measured), so the loss is invisible from the queue. The re-read must
    // ride in the resume prompt (the fresh session's only context). The OBSERVABLE
    // trace is the closed row, not an ack message: every ack woke its sender for a
    // full-context turn (24h, one install: 50 turns, 3.1% of the fleet's usage).
    `RESTART-ABLAK: az előző session utolsó ~15 percében kézbesített inter-agent üzenet elveszhetett. ` +
    `Olvasd vissza a saját sorodat erre az ablakra (GET /api/messages?agent=${name}, created_at szerint szűrve), ` +
    `és minden ott talált, még el nem intézett kérést kezelj újként. KÖTELEZŐ MEGFIGYELHETŐ NYOM: a lezárt sor. ` +
    `Ha egy visszaolvasott tételből van teendő, a valódi válasz vagy eredmény a nyom: azzal zárd le a szokásos módon. ` +
    `Ha nincs belőle teendő, zárd le értesítés nélkül (PUT /api/messages/<id> {"status":"done","notify":false}, ` +
    `a CLAUDE.md-d üzenet-lezárási receptje szerint). A feladónak külön nyugtát NE küldj: minden nyugta felébreszti, ` +
    `és nála egy teljes kontextusú kört visz el. ` +
    // RESPAWNZAJ822/PRODFAAG822: a fresh session acting on a resume goal is
    // exactly the actor that branch-switched and committed on the live prod
    // tree (2026-08-22 10:10, PR #1036 duplicate). The constraint must ride in
    // the resume prompt itself -- it is the ONLY context the fresh session has.
    `KORLÁT: a futó prod fán (a repo fő checkoutján) NE válts ágat, NE commitolj és NE nyiss belőle PR-t ` +
    `-- ha repo-munka kell, használj worktree-t (git worktree add). ` +
    // The main agent's channel is the OWNER's channel (Telegram), and session
    // meta must never go there (standing owner preference; a 3am status
    // notice measured on 2026-08-05, review msg 14197). Sub-agents' channel
    // is the inter-agent queue. Owner request 2026-10-21: sub-agents with their
    // own bot have the owner's Telegram as channel, so NO agent notifies a
    // channel about the fresh context; only a faulty handoff is reported, to
    // the main agent via the queue. This prompt is the fresh session's ONLY
    // rule set, so the rule must live here.
    (name === MAIN_AGENT_ID
      ? `Zárásul egyetlen transzkript-sorban rögzítsd, hogy friss kontextussal folytatod -- a csatornádra (a gazda csatornájára) session-meta NEM mehet ki. ` +
        `Ha az átadás hibás volt (nincs HANDOFF, olvashatatlan, vagy elveszett egy kérés), azt is ebben a transzkript-sorban rögzítsd, a gazdának ne küldj üzenetet.`
      : `A friss kontextusról a csatornádra NE küldj üzenetet. ` +
        `Csak ha az átadás hibás volt (nincs HANDOFF, olvashatatlan, vagy elveszett egy kérés), azt jelezd inter-agent üzenetben a fő ügynöknek (${MAIN_AGENT_ID}), a gazdának ne.`)
  )
}

/** Operator notice for a resume give-up. Exported so the wording is pinned by a test. */
export function resumeGiveUpNotice(name: string, handoffPath: string, waitedMs: number = READY_TIMEOUT_MS): string {
  return `[CONTEXT-GUARD] A(z) "${name}" agent restartja utan a session ${Math.round(waitedMs / 60_000)} percen belul nem lett kesz, ` +
    'ezert a folytatasi (resume) prompt NEM ment ki. Az agent vagy nem fut, vagy nem fogad promptot, vagy a handoff nelkul indult el. ' +
    `Nezd meg a pane-t; ha all, add be neki kezzel a handoffot: ${handoffPath}`
}

/**
 * The resume give-up is decided as action 'none', and the none-branch logs
 * nothing, so the restarted agent could sit without its handoff pointer while
 * nobody knew the resume path had failed. Warn, and tell a human through the
 * same sinks as the rescue-failure alert: the main agent's own inbox is not a
 * sink for an alert about the main agent.
 */
export async function reportResumeGiveUp(name: string, waitedMs?: number): Promise<void> {
  logger.warn({ name, waitedMs }, 'context-guard: resume give-up -- the restarted session never became ready, resume prompt not sent')
  await raiseResumeNotice(name, resumeGiveUpNotice(name, handoffPathFor(name), waitedMs))
}

async function raiseResumeNotice(name: string, text: string): Promise<void> {
  try {
    if (name === MAIN_AGENT_ID) await notifyChannel(text)
    else createAgentMessage(name, MAIN_AGENT_ID, text, 'context-guard resume give-up notice')
  } catch (err) {
    logger.error({ err, name }, 'context-guard: FAILED TO RAISE the resume give-up notice')
  }
}

/** ISSUE3930RESUMEBUSY: notice for a resume that lapsed while the pane read busy and the transcript stood still. */
export function resumeLapsedBusyNotice(name: string, handoffPath: string, waitedMs: number, turnAgoMs: number | null): string {
  return `[CONTEXT-GUARD] A(z) "${name}" ágens az újraindítása után ${Math.round(waitedMs / 60_000)} perccel is foglaltnak látszik, ` +
    (turnAgoMs === null ? 'de a naplójában nem találtam friss munkát. ' : `de a naplójába ${Math.floor(turnAgoMs / 60_000)} perce nem írt. `) +
    'A folytatási (resume) prompt NEM ment ki, és már nem is megy ki. Lehet egy hosszú parancs, és lehet beragadás: kívülről nem dönthető el. ' +
    `Nézd meg a pane-t; ha áll, add be neki kézzel az átadót: ${handoffPath}`
}

/** How recent a turn line has to be for the restarted session to count as working at the ready deadline: one sweep. */
const RESUME_TURN_FRESH_MS = INTERVAL_MS

/**
 * ISSUE3930RESUMEBUSY: does the restarted session work? Positive signs only: a fresh turn line in the transcript of the
 * session that runs in the pane, or a pane that reads busy. An unknown pane and an unreadable transcript show nothing,
 * and the newest file of the folder is not asked: it can be the replaced session's, or another process's.
 */
function measureResumeWork(name: string, session: string, nowMs: number): { work: 'turn' | 'pane' | null; turnAgoMs: number | null } {
  let turnAgoMs: number | null = null
  try {
    const id = paneSessionId(session, (args) => tmuxInvocationFor(args), configDirFor(name), readAgentRunAsUser(name) != null)
    // 0 = the session never had a turn.
    const at = id === null ? null : readLastTurnActivityMs(workingDirFor(name), configDirFor(name), id)
    if (at) turnAgoMs = Math.max(0, nowMs - at)
  } catch (err) {
    logger.debug({ err, name }, 'context-guard: the restarted session\'s own transcript cannot be told')
  }
  if (turnAgoMs !== null && turnAgoMs < RESUME_TURN_FRESH_MS) return { work: 'turn', turnAgoMs }
  const pane = capturePane(session)
  return { work: pane !== null && detectPaneState(pane) === 'busy' ? 'pane' : null, turnAgoMs }
}

/** Raw observed context size (tokens) for the idle-flush tier's absolute threshold. */
export function measureContextTokens(name: string): number | null {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return null
  const tokens = readContextTokensFromProjectDir(workingDirFor(name), configDirFor(name))
  return tokens !== null && tokens > 0 ? tokens : null
}

/**
 * How long the session's transcript has been untouched (ms), or null when
 * unmeasurable. A negative reading (transcript mtime in the future, e.g. after
 * a clock change) is treated as "just now" rather than as a large idle time --
 * a wrong clock must not be able to trigger a flush.
 */
export function measureIdleMs(name: string, nowMs: number): number | null {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return null
  const mtime = readTranscriptMtimeFromProjectDir(workingDirFor(name), configDirFor(name))
  if (mtime === null) return null
  return Math.max(0, nowMs - mtime)
}

/** The model id the guard sizes the window for. Same root as the token read: the model decides the context LIMIT, so a
 *  model read from a stale root produces a wrong pct from a right token count -- and pct is what the handoff threshold
 *  compares. */
function guardModelFor(name: string): string {
  if (name !== MAIN_AGENT_ID) return readAgentModel(name) ?? ''
  // The main agent's model is read from its transcript, where the "[1m]" marker of the launch id is lost; a sub-agent's
  // comes from its config and keeps it. withLaunchWindowMarker puts it back from the configured launch model.
  // shortcut: a temporary /model switch to another "[1m]" id is not seen (it is sized as the bare id until the
  // calibration learns the window), upgrade when the hold flow needs it: main-model.ts knows the id it sent.
  let launched: string | null = null
  try { launched = readConfiguredMainModel(PROJECT_ROOT) } catch { /* no launch id: the transcript's id as it is */ }
  return withLaunchWindowMarker(readActiveModelFromProjectDir(PROJECT_ROOT, undefined, configDirFor(name)), launched) ?? ''
}

/** CTXUNKNOWNMODEL1122: true when the pct is measured against the 200k fallback of a model id the guard does not know
 *  (no limitTokens pinned). The dashboard badge says so. */
export function contextWindowAssumed(name: string, cfgLimit: number | null): boolean {
  return !cfgLimit && customProviderWindow(name) === null && !isKnownContextModel(guardModelFor(name))
}

/**
 * SPLASHCTX1206: the window a custom-provider agent's launch tells Claude Code (customProviderContextTokens, exported
 * as CLAUDE_CODE_MAX_CONTEXT_TOKENS by agent-process.ts customProviderContextExport and the main agent's helper): the
 * guard measures against the same number, so the tiers fire for the window the session really has. Null when the
 * agent has no custom provider or no window set. A pinned limitTokens still wins.
 */
export function customProviderWindow(name: string): number | null {
  return readAgentCustomProvider(name) !== null ? readAgentCustomProviderContextTokens(name) : null
}

/**
 * CGCOMPACT1212: where Claude Code auto-compacts this agent's session, in tokens, or null when nothing says. The
 * smallest of: CLAUDE_CODE_AUTO_COMPACT_WINDOW, an `autoCompactWindow` in the settings files the session reads (the
 * project root's, the agent's working dir's, and its config root's), and the measured point, the session's own last
 * automatic compaction while working (the largest of its last three, see readAutoCompactPointFromProjectDir). The smallest, because a
 * too-small window makes a handoff early and loud, while a too-large one leaves the guard blind (the calibrateLimit
 * rule). Per-model `modelSettings` windows are not read; the measured point covers them once the session has
 * compacted once. The env is the DASHBOARD process's, not the session's launch environment: a value set only where an
 * agent is launched is seen through its settings files or its measured point, not here.
 */
export function compactionPoint(name: string): number | null {
  const found: number[] = []
  const add = (v: number | null): void => { if (v !== null) found.push(v) }
  // A configured value is a WINDOW, not the point: the CLI compacts below it (compactPointForWindow).
  const addWindow = (w: number | null): void => add(w === null ? null : compactPointForWindow(w))
  addWindow(parseAutoCompactWindow(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW))
  const configRoot = configDirFor(name) ?? join(homedir(), '.claude')
  const files = new Set([
    join(PROJECT_ROOT, '.claude', 'settings.json'), join(PROJECT_ROOT, '.claude', 'settings.local.json'),
    join(workingDirFor(name), '.claude', 'settings.json'), join(workingDirFor(name), '.claude', 'settings.local.json'),
    join(configRoot, 'settings.json'),
  ])
  for (const f of files) {
    try { addWindow(parseAutoCompactWindow(JSON.parse(readFileSync(f, 'utf-8'))?.autoCompactWindow)) } catch { /* absent or unreadable */ }
  }
  add(readAutoCompactPointFromProjectDir(workingDirFor(name), configDirFor(name)))
  return found.length > 0 ? Math.min(...found) : null
}

/** Agent -> model already warned about, so the unknown-model WARN is logged once per agent and model. */
const unknownModelWarned = new Map<string, string>()

export function measurePct(name: string, cfgLimit: number | null, opts: { learn?: boolean } = {}): number | null {
  const m = measureContext(name, cfgLimit, opts)
  return m === null ? null : m.tokens / m.limit
}

/** CGUARDDENOMLOW1221: the live session's newest compaction, its size against the limit measurePct uses. */
function measureCompaction(name: string, cfgLimit: number | null): RecordedCompaction | null {
  const last = readLastCompactionFromProjectDir(workingDirFor(name), configDirFor(name))
  if (last === null) return null
  const m = last.postTokens === null ? null : measureContext(name, cfgLimit, { learn: false })
  return { session: last.session, atMs: last.atMs, pct: m === null || last.postTokens === null ? null : last.postTokens / m.limit }
}

function measureContext(name: string, cfgLimit: number | null, opts: { learn?: boolean }): { tokens: number; limit: number } | null {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return null
  const workingDir = workingDirFor(name)
  const configDir = configDirFor(name)
  const tokens = readContextTokensFromProjectDir(workingDir, configDir)
  if (tokens === null || tokens <= 0) return null
  let limit: number
  const declared = cfgLimit ? null : customProviderWindow(name)
  if (cfgLimit) {
    limit = cfgLimit
  } else if (declared !== null) {
    // The window the launch declared: a stated number, so no calibration and no unknown-model warning.
    limit = declared
  } else {
    const model = guardModelFor(name)
    if (!isKnownContextModel(model) && unknownModelWarned.get(name) !== model) {
      unknownModelWarned.set(name, model)
      logger.warn({ name, model, assumedLimit: contextLimitForModel(model) },
        'context-guard: unknown model, the context window is ASSUMED (200k fallback); a smaller real window makes the ' +
        'handoff tiers late. Pin it with limitTokens in the agent\'s context-guard config; the guard does not read ' +
        'CLAUDE_CODE_MAX_CONTEXT_TOKENS')
    }
    // Calibrate against the persisted per-(agent, model) maximum, not just
    // the live reading: a fresh post-restart session must not un-learn a
    // window the previous session already proved (see HighwaterMap above).
    limit = calibrateLimit(observedHighwater(name, model, tokens, opts.learn !== false), contextLimitForModel(model))
  }
  // CGCOMPACT1212: a declared or inferred window is capped where the CLI compacts; a pinned limitTokens is not. With
  // nothing set or measured, an Anthropic 1M model takes the documented default point (an inferred window only).
  if (!cfgLimit) limit = capAtCompaction(limit, compactionPoint(name) ?? (declared === null ? defaultCompactPoint(guardModelFor(name)) : null))
  return { tokens, limit }
}

// ---------------------------------------------------------------------------
// Immediate resume delivery
// ---------------------------------------------------------------------------
//
// The sweep ran every 300 s and was the only thing that looked at a restarted
// pane, so the resume landed 4.8-5.1 minutes after the restart although the
// pane is ready ~11 s after the start (measured on a live install). The
// restart now starts a deliverWhenReady loop (first look 25 s, then 10/20/30 s
// backoff, sends only to an idle pane and aborts on a busy one). The sweep
// stays as the backstop: a dashboard that restarts re-arms the loop from the
// persisted obligation, and a loop that ran out of its deadline leaves the rest
// to the sweep.
//
// Exactly one prompt per restart: `resumeSending` is claimed synchronously by
// whichever of the two (loop, sweep) reaches its send first, and a delivered
// resume drops the obligation, which ends the other.

/** Agents with a resume send in flight (loop or sweep). */
const resumeSending = new Set<string>()
/** agent -> restartedAtMs of the obligation its running loop serves. */
const resumeLoops = new Map<string, number>()

function resumeTargetRunning(name: string): boolean {
  return name === MAIN_AGENT_ID ? capturePane(sessionFor(name)) !== null : agentRunState(name) === 'running'
}

/** A prompt typed into a usage-limited session is answered by the limit and
 *  lost. Only the NEW session's refusals count (`restartedAtMs`, as in the
 *  sweep's await-ready verdict): the newest transcript can still be the
 *  replaced session's until the fresh one writes its first entry. */
function resumeTargetLimited(name: string, nowMs: number, restartedAtMs: number): boolean {
  const tail = readTranscriptTailFromProjectDir(workingDirFor(name), configDirFor(name))
  return usageLimitVerdict(usageLimitEvidenceFromTranscript(tail ?? ''), nowMs, restartedAtMs).limited
}

/** Same state decideGuard hands back on inject-resume. */
function cooldownStateAfterResume(name: string, nowMs: number): GuardState {
  return {
    phase: 'cooldown',
    handoffMtimeAtRequest: null,
    deadlineMs: 0,
    cooldownUntilMs: nowMs + readContextGuardConfig(name).cooldownMinutes * 60_000,
    saturatedStreak: 0,
    staleRefreshCount: 0,
    handoffStaleMinutes: null,
  }
}

/** Settle the obligation this loop served: cooldown state first (it can throw
 *  on a config read), then drop. Only while the obligation is still THIS one and
 *  the machine still waits for it -- anything else moved on without us. */
function settleResumeLoop(name: string, token: number, why: string): void {
  if (pendingResumes[name]?.restartedAtMs !== token) return
  const next = guardStates.get(name)?.phase === 'await-ready' ? cooldownStateAfterResume(name, Date.now()) : null
  dropPendingResume(name, why)
  if (next) guardStates.set(name, next)
}

/**
 * Start the delivery loop for the agent's persisted resume obligation.
 * Idempotent per obligation. Fire-and-forget; every outcome is logged.
 */
function startResumeDelivery(name: string): void {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return
  const entry = pendingResumes[name]
  if (!entry || resumeLoops.get(name) === entry.restartedAtMs) return
  const token = entry.restartedAtMs
  resumeLoops.set(name, token)
  const session = sessionFor(name)
  // Time already spent since the restart (a dashboard restart re-arms an old
  // obligation) counts toward the first look and toward the TTL edge, where the
  // loop ends: the sweep may wait that long for a working session, and a short
  // free moment between two sweeps is only seen here. A sweep that gives up
  // earlier ends the loop through stillOwed.
  const spentMs = Math.max(0, Date.now() - token)
  void deliverWhenReady(
    name,
    session,
    () => {
      const e = pendingResumes[name] ?? entry
      return resumePrompt(name, handoffPathFor(name), handoffMtime(name) !== null, e.handoffStaleMinutes, e.heavyJobs ?? null, e.reason)
    },
    { ...RESUME_DELIVERY_OPTIONS, firstMs: Math.max(0, RESUME_DELIVERY_OPTIONS.firstMs - spentMs), deadlineMs: Math.max(0, PENDING_RESUME_TTL_MS - spentMs) },
    {
      // Cheapest probe first: the transcript tail is read only for a pane that
      // already reads ready, so a long busy spell costs captures, not file reads.
      isReady: async (target) =>
        resumeTargetRunning(name) && await isSessionReadyForPrompt(target) && !resumeTargetLimited(name, Date.now(), token),
      send: async (target, text) => {
        if (resumeSending.has(name)) return 'skipped-locked'
        resumeSending.add(name)
        try {
          // GUARDHITELES903 anchor, and 'abort': a busy pane gets nothing.
          // Card 2e1a5659: the drain delivers the pending rows held through
          // the restart in THIS injection -- after it the fresh session is
          // busy for its whole first turn (measured 2026-11-08: rows waited
          // 67 min and outlived two restart cycles), so a resume without the
          // drain re-opens exactly that wait.
          const outcome = await sendResumeWithDrain(name, target, text, null, { onBusyTimeout: 'abort' })
          // Settle BEFORE the claim is released: the loop's .then runs a few
          // microtasks later, and a sweep in that gap would see no claim and a
          // still-owed obligation in await-ready, and send a second resume.
          if (outcome === 'sent') settleResumeLoop(name, token, `resume delivered ${Math.round((Date.now() - token) / 1000)}s after the restart`)
          return outcome
        } finally {
          resumeSending.delete(name)
        }
      },
      stillOwed: () => contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine) && pendingResumes[name]?.restartedAtMs === token && guardStates.get(name)?.phase === 'await-ready',
    },
  ).then((res) => {
    // 'sent' was settled inside send, before the claim was released.
    if (res.status === 'error') {
      // Not retried (the text may have partly landed), same as the sweep path.
      settleResumeLoop(name, token, 'resume delivery threw')
    }
    // 'deadline' / 'withdrawn': the sweep owns what is left (ready timeout, or
    // the obligation is already settled).
  }).catch((err) => {
    logger.warn({ err, name }, 'context-guard: resume delivery loop failed -- the sweep stays as backstop')
  }).finally(() => {
    if (resumeLoops.get(name) === token) resumeLoops.delete(name)
  })
}

async function performRestart(name: string): Promise<void> {
  if (name === MAIN_AGENT_ID) {
    // Platform-correct main-session restart. This was a hardcoded
    // `/bin/launchctl kickstart`, which exists only on macOS: on Linux every
    // rescue died instantly with `spawnSync /bin/launchctl ENOENT`, caught by
    // checkAgent's catch and buried in a single WARN. Measured on 2026-07-26:
    // the main agent sat at 100% context from 09:47, the saturation net -- the
    // only mechanism that can rescue a pane prompt dispatch refuses -- fired
    // four times and failed every time, and main was unreachable for ~2h until
    // a hand restart.
    //
    // hardRestartMarveenChannels() is the existing helper the channel-monitor
    // down-cascade already uses: it keeps the launchd path for macOS installs
    // (and warns + falls back to a pane respawn if the plist is absent), uses
    // respawn-pane-FRESH on Linux -- fresh is exactly what the guard wants --
    // and writes the shared respawn stamp so the other respawners defer to us.
    const res = await hardRestartMarveenChannels()
    if (!res.ok) throw new Error(res.error ?? 'main channels hard restart failed')
  } else {
    // DANICTXHUROK906: claim the reconcile grace window BEFORE the stop, so
    // reconcileDesiredAgents() does not see the agent "down" mid-restart and
    // re-launch it non-fresh (--continue), which would defeat the whole point
    // of a context-guard restart -- dropping the saturated context.
    markAgentRestartPending(name)
    // The result was discarded here until 2026-09-01. startAgentProcess has an
    // early "Agent is already running" return, and a supervisor that started
    // the agent inside our stop window (restart-lock.ts) trips it -- so the
    // rescue reported success while the pane still held the saturated session
    // it was supposed to drop. Measured twice on levente, 2026-08-31 19:10 and
    // 19:41; the second restart WAS the first one's unnoticed failure.
    // ownsResume: this runner delivers the first prompt itself, so the generic
    // recovery brief stays out and the fresh session gets ONE prompt, not two.
    const res = await restartAgentProcess(name, { fresh: true, ownsResume: true })
    if (!res.ok) throw new Error(res.error ?? 'agent restart failed')
  }
}

/** Is this agent fed through the worksource queue (it redelivers unacknowledged items)? */
function onWorksource(name: string): boolean {
  try { return readAgentWorksourceChannel(name) } catch { return false }
}

/**
 * The "what may have been lost" sentence of the restart notice. The generic
 * line tells the supervisor that prompts sent to the old session may be gone
 * and to send them again. For an idle-flush restart of
 * an agent on the worksource queue that is false twice over: it had nothing in
 * flight, and the queue redelivers whatever it had not acknowledged. The
 * supervisor following the generic line sent three needless status messages
 * (~3.1M input tokens, measured 2026-09-29), so that case gets its own text.
 * Every other case, and any agent NOT on worksource, gets the queue at restart
 * time instead (restartNoticeQueueText): a resend advice would duplicate rows
 * the router still delivers.
 */
export function restartLossLine(
  idleFlush: boolean,
  worksource: boolean,
  idleMinutes: number,
  queue: { pending: number; failed: number } | null,
): string {
  if (worksource && idleFlush) {
    return (
      `. Tetlen volt (>= ${idleMinutes} perc), folyamatban levo munka nem volt; a nyugtazatlan tetelek a sorbol ujrakezbesulnek; ` +
      'a resume magatol megy -- NE kuldj allapot-uzenetet es NE kuldj ujra semmit.'
    )
  }
  return '.' + restartNoticeQueueText(queue)
}

/**
 * How recent a transcript turn line has to be for an idle-looking pane to
 * still count as mid-turn when a restart is about to fire. Same figure and
 * same reason as SWITCH_TURN_QUIET_MS in session-control.ts: it only has to
 * cover the moment the pane reads idle between two tool calls of a running
 * turn. Kept here, not imported: session-control sits on the restart-gate
 * runner, which imports this module.
 */
export const RESTART_TURN_QUIET_MS = 20_000

async function checkAgent(name: string, nowMs: number, betweenSweeps = false): Promise<void> {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return
  const cfg = readContextGuardConfig(name)
  const state = guardStates.get(name) ?? INITIAL_GUARD_STATE

  // Fully disarmed only when EVERY tier and the always-on saturation net are
  // off; the net alone keeps the sweep alive so a 100%-context pane (which
  // dispatch refuses to prompt) still gets rescued.
  //
  // Every tier that can act has to appear in this list. This is the THIRD
  // copy of the same condition (decideGuard's short-circuit and its
  // await-handoff stand-down are the other two), and the daily tier was
  // missing from exactly this one: an operator who turned the saturation net
  // off and the daily tier on would have been skipped here, before
  // decideGuard ever saw the agent, with no log line to say so.
  if (!cfg.enabled && !cfg.saturationRestart && !cfg.idleFlushEnabled && !cfg.dailyHandoffEnabled && !cfg.periodicHandoffEnabled && !cfg.taskCloseHandoffEnabled) {
    guardStates.delete(name)
    // Forget the scheduled tiers' records too, the same "disarmed forgets"
    // rule their sweeps apply: this early return means the sweep never runs.
    lastPeriodicHandoff.delete(name)
    periodicSkipped.delete(name)
    taskCloseArmed.delete(name)
    dropPendingResume(name, 'guard disabled')
    return
  }

  // v1: local agents only -- a remote host's transcripts are unreadable here.
  if (name !== MAIN_AGENT_ID && readAgentRemoteHost(name)) {
    if (!remoteSkipLogged.has(name)) {
      remoteSkipLogged.add(name)
      logger.info({ name }, 'context-guard: remote-host agent, skipping (transcripts not local)')
    }
    return
  }

  const session = sessionFor(name)
  const running = name === MAIN_AGENT_ID
    ? capturePane(session) !== null
    : agentRunState(name) === 'running'

  // Only pay for the tmux/transcript probes a decision can actually use.
  const needPct = state.phase === 'idle' || state.phase === 'await-handoff'
  const pane = running && needPct ? capturePane(session) : null
  const sessionReady = running && state.phase === 'await-ready'
    ? await isSessionReadyForPrompt(session)
    : false
  // Asked at the ready deadline only: before it the wait goes on either way.
  const resume = running && state.phase === 'await-ready' && !sessionReady && nowMs >= state.deadlineMs
    ? measureResumeWork(name, session, nowMs)
    : null
  // One classification, two distinct signals: 'idle' (safe to restart) and
  // 'busy' (positively mid-turn -- restarts defer). A pane that is neither
  // (error banner, modal, unknown surface) is treated as NOT busy, so a
  // wedged pane still gets the restart that is its only way out.
  const paneState = pane !== null ? detectPaneState(pane) : 'unknown'

  // Usage limit: every tier parks while the session is
  // CURRENTLY refused, and that includes await-ready -- a resume prompt typed
  // into a limited session is lost. Decided from the transcript, never from
  // the pane banner, which stays up long after the limit lifts (see
  // USAGE_LIMIT_REASON_PREFIX). Cooldown decides nothing, so it reads nothing.
  //
  // Nor does an agent whose only armed mechanism is the saturation net, outside
  // the two handoff phases: the net is never parked, and the idle phase has no
  // other tier the verdict could hold back, so the tail read (up to
  // TRANSCRIPT_TAIL_BYTES per agent per sweep) would buy nothing. The handoff
  // phases still read it: a sequence can outlive a config change that disarmed
  // its tier, and await-ready parks the resume for any agent.
  const onlyNetArmed = !cfg.enabled && !cfg.idleFlushEnabled && !cfg.dailyHandoffEnabled && !cfg.periodicHandoffEnabled && !cfg.taskCloseHandoffEnabled
  const usageCanMatter = !onlyNetArmed || state.phase === 'await-handoff' || state.phase === 'await-ready'
  let usage: ReturnType<typeof usageLimitVerdict> | null = null
  if (running && state.phase !== 'cooldown' && usageCanMatter) {
    const tail = readTranscriptTailFromProjectDir(workingDirFor(name), configDirFor(name))
    if (tail === null) {
      // Absent or unreadable: read as "not limited", i.e. the old behaviour.
      logger.debug({ name, phase: state.phase }, 'context-guard: transcript tail unreadable or absent -- usage-limit check sees no refusal')
    }
    // In await-ready only the NEW session's refusals count (see the
    // sessionStartMs note at usageLimitVerdict).
    const sessionStartMs = state.phase === 'await-ready' ? pendingResumes[name]?.restartedAtMs ?? null : null
    usage = usageLimitVerdict(usageLimitEvidenceFromTranscript(tail ?? ''), nowMs, sessionStartMs)
  }
  if (usage !== null) {
    const prev = usageLimitLogged.get(name)
    if (usage.limited) {
      if (prev !== 'limited') {
        usageLimitLogged.set(name, 'limited')
        logger.info(
          { name, session, phase: state.phase, sinceMs: usage.evidence.sinceMs, resetsAtMs: usage.evidence.resetsAtMs, refusal: usage.evidence.text },
          'context-guard: session is usage-limited (newest transcript turn refused) -- handoff, flush, daily, restart and resume parked until it lifts',
        )
      }
    } else if (usage.reason === 'park-expired' && usage.evidence !== null) {
      const key = `expired:${usage.evidence.sinceMs}`
      if (prev !== key) {
        usageLimitLogged.set(name, key)
        logger.warn(
          { name, session, phase: state.phase, sinceMs: usage.evidence.sinceMs, maxParkMs: USAGE_LIMIT_MAX_PARK_MS, refusal: usage.evidence.text },
          'context-guard: usage-limit parking exceeded its time bound -- no longer trusting the refusal, normal guard logic resumes',
        )
      }
    } else if (prev !== undefined) {
      usageLimitLogged.delete(name)
      logger.info({ name, session, phase: state.phase, reason: usage.reason }, 'context-guard: usage limit lifted -- normal guard logic resumes')
    }
  }

  // The pane banner and the calibrated measurement are TWO signals about one
  // fact, and this sweep is the only place that holds both. Reconciling them
  // HERE leaves decideGuard's contract intact ("paneSaturated means the pane
  // really is saturated") and lets all three consumers of the signal -- the net
  // below, agent-process.ts's dispatch gate and schedule-runner.ts's forceSend
  // deferral -- act on ONE verdict.
  const paneSaturatedRaw = pane !== null ? paneShowsContextSaturation(pane) : false
  // Only a PERCENTAGE claim can be contradicted by a measurement; an
  // error-shaped banner is painted after a turn actually failed at the real
  // limit and is final (see saturationBannerCredible). So the error case needs
  // no probe at all -- which also keeps the promise above this function: the
  // transcript probe is paid for only where a decision can use it. That matters
  // beyond CPU here, because measurePct persists a per-agent high-water mark to
  // store/context-guard-highwater.json; with cfg.enabled false and no banner up
  // we write exactly as little as before this change.
  const bannerIsHardError = pane !== null && paneShowsContextSaturationHardError(pane)
  const needCredibilityProbe = paneSaturatedRaw && !bannerIsHardError
  const measuredPct = running && needPct && (cfg.enabled || needCredibilityProbe)
    ? measurePct(name, cfg.limitTokens)
    : null
  const paneSaturatedTrusted = saturationBannerCredible(paneSaturatedRaw, bannerIsHardError, measuredPct)
  if (paneSaturatedRaw && !paneSaturatedTrusted) {
    noteSaturationBannerUntrusted(session, nowMs + SATURATION_OVERRIDE_TTL_MS)
    if (!bannerMismatchLogged.has(name)) {
      bannerMismatchLogged.add(name)
      logger.warn(
        {
          name,
          session,
          pct: measuredPct !== null ? Math.round(measuredPct * 100) : null,
          thresholdPct: Math.round(SATURATION_CREDIBLE_MIN_PCT * 100),
          limitTokens: cfg.limitTokens,
          // The actionable field: this is what says WHAT to fix. Same branch as
          // measurePct's, and it only runs on this rare state change.
          model: guardModelFor(name) || null,
        },
        // Fleet-side checks should match on the fields above (name, model, pct,
        // thresholdPct), never on this wording: the message is prose and may be
        // reworded, the fields are the contract.
        'context-guard: pane claims context saturation but the measured context contradicts it -- NOT restarting, and dispatch may keep prompting. Usual cause: the agent model id reaches the CLI without the `[1m]` marker, so the CLI sizes its status line to 200k.',
      )
    }
  } else if (pane !== null) {
    // Only a sweep that actually LOOKED at the pane may revoke the override.
    // paneSaturatedRaw is also false when we never captured (the await-ready and
    // cooldown phases leave pane === null), and "we did not look" is not
    // evidence that the banner is gone. The TTL still expires it fail-closed.
    clearSaturationBannerOverride(session)
    if (bannerMismatchLogged.delete(name)) {
      logger.info({ name, session }, 'context-guard: banner and measurement agree again -- the saturation net is live for this agent')
    }
  }

  // The periodic tier's token floor needs the context size. Reuse the
  // idle-flush probe's reading when that tier is armed (one transcript read,
  // not two); otherwise read it only when the periodic tier can use it. An
  // unmeasurable size makes the agent ineligible for this sweep (record kept,
  // nothing fires): the floor cannot be judged, and guessing either way is
  // worse than waiting one sweep.
  const idleFlushTokens = running && needPct && cfg.idleFlushEnabled ? measureContextTokens(name) : null
  const periodicTokens = cfg.periodicHandoffEnabled && running && state.phase === 'idle'
    ? (cfg.idleFlushEnabled ? idleFlushTokens : measureContextTokens(name))
    : null
  const periodicDue = applyPeriodicHandoffSkipSweep(
    lastPeriodicHandoff, periodicSkipped, name, cfg,
    running && state.phase === 'idle' && periodicTokens !== null,
    periodicTokens ?? 0, nowMs,
    () => dailyQuestionOpen(name),
    () => logger.info({ name }, 'context-guard: periodic handoff slot held -- open inbound question (fires once the question clears)'),
  )
  // Task-close: the board is read only while the tier is armed. Eligible only
  // in the idle phase, like the scheduled tiers; the edge keeps its arming
  // through every other phase.
  const taskCloseDue = cfg.taskCloseHandoffEnabled && running && state.phase === 'idle'
    ? applyTaskCloseSkipSweep(taskCloseArmed, name, cfg, taskCloseQueueOpen(name), true, () => taskCloseInboundOpen(name))
    : applyTaskCloseSkipSweep(taskCloseArmed, name, cfg, false, false, () => true)

  const inputs: GuardInputs = {
    nowMs,
    betweenSweeps,
    running,
    // The proactive tiers own this field, and it stays gated on cfg.enabled
    // exactly as before: the await-handoff `pct >= hardPct` arm and the
    // stale-refresh condition are NOT behind cfg.enabled, so populating it for
    // an unconfigured agent would arm tiers that are quiet there today. The
    // credibility check above therefore reads measuredPct directly.
    pct: cfg.enabled ? measuredPct : null,
    paneIdle: paneState === 'idle',
    paneBusy: paneState === 'busy',
    // IDLEFLUSHVETO812: only a pane we actually captured can say "no background
    // work"; not captured = unknown, and unknown must not let a flush through.
    paneBackgroundWork: pane === null ? true : hasBackgroundWork(pane),
    backgroundWaitOnly: pane !== null && state.phase === 'await-handoff' && hasBackgroundWork(pane) && backgroundOnlyWaits(name, session, pane),
    // Read only where they can matter: a request may go out, or a size request is open.
    session: cfg.enabled && measuredPct !== null && (state.phase === 'await-handoff' || measuredPct >= cfg.actPct)
      ? readTranscriptSessionFromProjectDir(workingDirFor(name), configDirFor(name))
      : null,
    compaction: cfg.enabled && running && state.phase === 'await-handoff' && state.sizeSequence ? measureCompaction(name, cfg.limitTokens) : null,
    sessionReady,
    handoffMtime: needPct ? handoffMtime(name) : null,
    // Already reconciled with the measurement above, so decideGuard itself
    // needs no change and every existing net regression test still applies.
    paneSaturated: paneSaturatedTrusted,
    // Context-size probe, paid for only when the idle-flush tier is armed.
    // Note the condition is cfg.idleFlushEnabled, NOT cfg.enabled: the two
    // tiers are independently switchable, so an agent running the idle tier
    // alone must still get its measurements.
    contextTokens: idleFlushTokens,
    // idleMs is NOT gated on the idle-flush tier: the handoff-staleness check
    // (handoffStaleMinutes) needs the transcript mtime on every decision path
    // that can restart, and the probe is a single stat().
    idleMs: running && needPct ? measureIdleMs(name, nowMs) : null,
    // Seed-on-first-ARMED-sight, forget-while-disarmed on every sweep, and the
    // open-question skip: dailyHandoffSkipSweep decides all three,
    // applyDailyHandoffSkipSweep applies the record and the skip flag.
    dailyHandoffDue: applyDailyHandoffSkipSweep(lastDailyHandoff, dailySkipped, name, cfg, running && state.phase === 'idle', localMidnightMs(nowMs), nowMs, () => dailyQuestionOpen(name), () => logger.info({ name }, 'context-guard: daily handoff skipped today -- open inbound question (the next slot fires regardless)')),
    periodicHandoffDue: periodicDue,
    taskCloseHandoffDue: taskCloseDue,
    usageLimited: usage?.limited === true,
    // Same edge as restorableResumeStates, so the in-memory park and the
    // persisted obligation end together. No clamp here: restartedAtMs was
    // clamped once when it was recorded (Date.now()) or restored
    // (restorePendingResumes), and a per-sweep Math.min(.., nowMs) would slide
    // the edge along with a clock that stepped backwards.
    pendingResumeExpiresAtMs: pendingResumes[name]
      ? pendingResumes[name].restartedAtMs + PENDING_RESUME_TTL_MS
      : null,
    resumeWork: resume?.work ?? null,
  }

  let decision = decideGuard(state, inputs, cfg)

  // An idle-looking pane is not a finished turn. Between two tool calls of a
  // running turn the pane can read idle (the gap the restart gate's transcript
  // quiet window and the /model switch already guard), and a restart decided
  // on that reading cuts the turn. Measured on a live install: a hard-threshold
  // restart was decided 80 ms after the session wrote two parallel tool calls;
  // their results landed 40 ms after the decision and died with the session.
  // So a restart that a not-busy reading allowed asks the transcript first: a
  // turn line younger than RESTART_TURN_QUIET_MS means the turn is still
  // running, and the decision is taken again with the pane read as busy -- the
  // same deferral a busy pane gets. The saturation net ignores the busy
  // signal, so its restart is decided the same either way. An unreadable
  // transcript (null) keeps the decision: a wedged pane must still get the
  // restart that is its only way out. One tail read per restart decision.
  if (decision.action === 'restart' && !inputs.paneBusy) {
    const turnAt = readLastTurnActivityMs(workingDirFor(name), configDirFor(name))
    if (turnAt !== null && nowMs - turnAt < RESTART_TURN_QUIET_MS) {
      const held = decideGuard(state, { ...inputs, paneBusy: true, paneIdle: false }, cfg)
      if (held.action !== 'restart') {
        logger.warn(
          { name, phase: state.phase, wouldHave: decision.reason, turnAgoMs: Math.max(0, nowMs - turnAt), instead: held.action, insteadReason: held.reason },
          'context-guard: pane read idle but the transcript shows a running turn -- restart held, decided again as busy',
        )
        decision = held
      }
    }
  }

  // The heavy-job hold episode continues only through restart decisions;
  // the sweep closes it for every agent not noted here (heavy-job-hold.ts).
  if (continuesHoldEpisode(decision)) episodeContinuesThisSweep.add(name)

  // Mark the slot served at DECISION time, not after the prompt lands. If the
  // directive fails to send, the machine is already in await-handoff and its
  // timeout force-restarts the agent anyway -- the slot really was consumed.
  // Marking it later would let a send failure re-fire the tier every sweep
  // until midnight.
  if (decision.reason.startsWith(DAILY_HANDOFF_REASON_PREFIX)) {
    lastDailyHandoff.set(name, nowMs)
    dailySkipped.delete(name)
  }

  // Post-respawn grace for the main session. Making the Linux restart path work
  // (above) also makes it repeatable: measured on 2026-07-26, the saturation net
  // fresh-restarted main five times in one morning, so the agent lost its
  // conversation roughly every half hour. Two causes of a redundant restart,
  // both covered by the same stamp: a session that is still BOOTING can read as
  // saturated/idle again on the next sweep, and ANOTHER respawner (the
  // channel-monitor down-cascade, the auto-restart runner, channel-watchdog.sh)
  // may have just restarted main for its own reasons.
  //
  // Same mechanism every other respawner already shares -- lastMainRespawnAt()
  // plus MARVEEN_POST_RESPAWN_GRACE_MS -- so there is no new tunable and no new
  // number; see the identical gate in stuck-tool-call-watcher.ts. Main only: the
  // stamp describes the main channels session, and a sub-agent restart is
  // cheap and independently coordinated.
  //
  // The state must NOT advance here. decideGuard() has already produced
  // nextState = await-ready; committing that while skipping the restart would
  // leave the machine believing main was restarted, and the next sweep would
  // inject a "continue from your handoff" resume prompt into the SAME saturated
  // pane -- the guard would consume its own recovery and never retry. Keeping
  // the previous state means the next sweep re-decides, and the restart happens
  // once the grace has elapsed.
  if (decision.action === 'restart' && name === MAIN_AGENT_ID) {
    const lastRespawn = lastMainRespawnAt()
    if (shouldDeferForRecentRespawn(lastRespawn, nowMs)) {
      logger.info(
        { name, sinceRespawnMs: lastRespawn ? nowMs - lastRespawn : null, graceMs: MARVEEN_POST_RESPAWN_GRACE_MS },
        'context-guard: recent main respawn within grace, deferring restart (avoid restart loop / boot churn)',
      )
      guardStates.set(name, state)
      return
    }
  }

  // Heavy-job gate hold. Same shape as the grace deferral above: the
  // state does NOT advance, so the next sweep re-decides. The hold is bounded
  // per episode (heavy-job-hold.ts), and the sweep closes the episode as soon
  // as the agent's decision stops being part of a restart.
  let heavyToAlert: HoldEntry[] = []
  if (decision.action === 'restart') {
    const gate = await heavyJobGate(name, session, nowMs, cfg.heavyJobDeferMaxMinutes)
    if (gate === null) {
      guardStates.set(name, state)
      alertHandoffStall(name, state, inputs, `${decision.reason}, de fut a nehéz-feladat kapus feladata (legfeljebb ${cfg.heavyJobDeferMaxMinutes} percig tartom miatta)`)
      return
    }
    heavyToAlert = gate
  }

  // The periodic and task-close tiers' serve-commit. Placed AFTER the two
  // deferrals above (main respawn grace, heavy-job hold), unlike the daily
  // stamp: a deferred restart keeps the previous state and re-decides next
  // sweep, and committing here first would disarm the task-close edge for a
  // cycle that never ran -- lost for good if the board then stays empty.
  // Any decision that starts a handoff cycle or restarts the session (whichever
  // tier won) serves both: the session is about to be refreshed anyway, so an
  // armed task-close edge or a due periodic slot left standing would only buy
  // a second, back-to-back cycle on the fresh session. The periodic record is
  // DELETED, not stamped: the next eligible sweep (the fresh session, back in
  // idle) re-seeds it with the fresh session's own context size as the
  // token-floor baseline -- stamping the pre-restart size would make the
  // floor compare a small fresh context against a large old one and skip
  // every slot until the new session outgrew the old.
  if (decision.action === 'request-handoff' || decision.action === 'restart') {
    lastPeriodicHandoff.delete(name)
    periodicSkipped.delete(name)
    taskCloseArmed.set(name, false)
  }

  const standsDown = decision.action === 'none' && decision.reason.startsWith(SIZE_STAND_DOWN_REASON_PREFIX)
  if (decision.action === 'request-handoff' || standsDown) undelivered.set(name, decision.nextState.phase)
  guardStates.set(name, decision.nextState)
  // Leaving await-ready WITHOUT delivering (ready timeout, guard disabled
  // mid-wait) ends the obligation too; delivery clears it in inject-resume.
  if (state.phase === 'await-ready' && decision.nextState.phase !== 'await-ready' && decision.action !== 'inject-resume') {
    dropPendingResume(name, decision.reason)
  }
  if (decision.action === 'none') {
    alertHandoffStall(name, state, inputs, decision.reason)
    // The real wait: a session that worked for a while moved the deadline on.
    const waitedMs = inputs.pendingResumeExpiresAtMs === null ? undefined : nowMs - (inputs.pendingResumeExpiresAtMs - PENDING_RESUME_TTL_MS)
    if (decision.reason === RESUME_GIVE_UP_REASON) await reportResumeGiveUp(name, waitedMs)
    if (decision.reason === RESUME_WORKING_REASON || decision.reason === RESUME_LAPSED_TURN_REASON) {
      logger.info({ name, waitedMs, work: resume?.work, turnAgoMs: resume?.turnAgoMs }, `context-guard: ${decision.reason}`)
    }
    if (decision.reason === RESUME_LAPSED_PANE_REASON) {
      logger.warn({ name, waitedMs, turnAgoMs: resume?.turnAgoMs }, `context-guard: ${decision.reason}`)
      await raiseResumeNotice(name, resumeLapsedBusyNotice(name, handoffPathFor(name), waitedMs ?? PENDING_RESUME_TTL_MS, resume?.turnAgoMs ?? null))
    }
    if (decision.reason.startsWith(BUSY_OVERDUE_REASON_PREFIX)) logger.warn({ name, reason: decision.reason }, 'context-guard: pane still busy far past the handoff deadline -- restart stays deferred')
    // CGUARDSTANDDOWN1221: the first low reading of a size sequence, and the
    // stand-down that the second one confirms. The stand-down moves the state
    // to cooldown, which also ends the delivery hold (contextGuardDeliveryHold
    // only holds in await-handoff and await-ready), and the agent is told once
    // that the request it was stopped by is withdrawn. A failed send is a
    // warning; the stand-down stays.
    if (decision.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)) {
      logger.info({ name, reason: decision.reason, pct: inputs.pct !== null ? Math.round(inputs.pct * 100) : null }, 'context-guard: size handoff sequence measured below the band -- restart held for the confirmation sweep')
    }
    if (standsDown) {
      const pctNow = inputs.pct !== null ? Math.round(inputs.pct * 100) : 0
      logger.info({ name, reason: decision.reason, pct: pctNow }, 'context-guard: size handoff sequence stood down -- no restart')
      if (inputs.running) {
        try {
          const outcome = await sendSystemDirective(name, session, sizeStandDownPrompt(pctNow))
          if (outcome !== 'sent') logger.warn({ name, outcome }, 'context-guard: stand-down directive not delivered -- the stand-down stays')
        } catch (err) {
          logger.warn({ err, name }, 'context-guard: stand-down directive failed -- the stand-down stays')
        }
      }
      directiveLanded(name) // or it failed: the stand-down stays, and nobody sends it again
    }
    // Idle-flush non-decisions carry the measurement that blocked them
    // ("quiet for only 4m of 20m"), which is the only way to see the tier
    // failing to reach its threshold. It matters because the idle clock is the
    // transcript mtime and a SCHEDULED wake resets it: an agent whose schedule
    // period is shorter than idleMinutes can never accumulate enough quiet, and
    // without this line that reads as "the tier is fine, nothing to flush".
    if (decision.reason.startsWith(IDLE_FLUSH_REASON_PREFIX)) {
      logger.debug(
        { name, reason: decision.reason, contextTokens: inputs.contextTokens, idleMs: inputs.idleMs },
        'context-guard: idle-flush not acting',
      )
    }
    return
  }

  const pctRound = inputs.pct !== null ? Math.round(inputs.pct * 100) : null
  logger.info({ name, action: decision.action, reason: decision.reason, pct: pctRound, bannerRaw: paneSaturatedRaw, bannerTrusted: paneSaturatedTrusted, measuredPct: measuredPct !== null ? Math.round(measuredPct * 100) : null }, 'context-guard: acting')

  // A re-send after a usage limit is worded exactly like the request the limit
  // refused, so the prompt is picked by the ORIGINAL reason. decision.reason is
  // still what the daily-slot bookkeeping above saw, so a re-sent daily request
  // does not count as a new slot. decideGuard emits it at most once per
  // parking episode, so this line is once per episode too.
  const resend = decision.reason.startsWith(HANDOFF_RESEND_REASON_PREFIX)
  // The same wording rule for a request that never reached the session.
  const promptReason = resend || decision.reason.startsWith(HANDOFF_RETRY_REASON_PREFIX) ? (state.handoffRequestReason ?? '') : decision.reason
  if (resend) {
    logger.info(
      { name, session, originalReason: state.handoffRequestReason ?? null, deadlineMs: decision.nextState.deadlineMs },
      'context-guard: usage limit lifted during await-handoff with no handoff written -- re-sending the refused handoff request, timeout window restarted',
    )
  }

  try {
    switch (decision.action) {
      case 'request-handoff':
        // GUARDHITELES903: through the authenticated-directive primitive, not
        // bare sendPromptToSession -- this text asks the agent to drop work
        // and STOP, which without a queue anchor is indistinguishable from a
        // prompt injection (measured 2026-09-03: Boni correctly refused it).
        const outcome = await sendSystemDirective(
          name,
          session,
          promptReason.startsWith(STALE_REFRESH_REASON_PREFIX)
            // The handoff exists but went stale while we waited for an idle
            // pane; ask for a refresh, not a first write.
            ? staleRefreshHandoffPrompt(((sm) => typeof sm === 'number' ? sm : 0)(handoffStaleMinutes(inputs)), handoffPathFor(name))
            : promptReason.startsWith(IDLE_FLUSH_REASON_PREFIX)
              // pct is null whenever the idle tier runs without the proactive
              // tiers, so the alarming percentage-based prompt would read "~0%
              // -- critical". The idle tier states the token count it measured.
              ? idleFlushHandoffPrompt(inputs.contextTokens ?? 0, cfg.idleMinutes, handoffPathFor(name))
              : promptReason.startsWith(DAILY_HANDOFF_REASON_PREFIX)
                // Same trap as the idle tier: pct is null for a daily-only
                // agent, so the percentage prompt would announce "~0% --
                // critical" at 04:00 to a session that is perfectly healthy.
                ? dailyHandoffPrompt(cfg.dailyHandoffTime ?? '', handoffPathFor(name))
                : promptReason.startsWith(PERIODIC_HANDOFF_REASON_PREFIX)
                  // pct is null for a periodic-only agent too: same trap.
                  ? periodicHandoffPrompt(cfg.periodicHandoffMinutes, handoffPathFor(name))
                  : promptReason.startsWith(TASK_CLOSE_REASON_PREFIX)
                    ? taskCloseHandoffPrompt(handoffPathFor(name))
                    : handoffPrompt(pctRound ?? 0, handoffPathFor(name)),
        ).catch((err: unknown) => {
          // Part of the text may have landed, but its queue row is marked failed, so the agent does not act on it.
          requestFailed(name, state, decision.nextState, 'threw')
          throw err
        })
        if (outcome === 'sent') directiveLanded(name)
        else requestFailed(name, state, decision.nextState, outcome)
        break
      case 'restart': {
        let heavyNote: HeavyJobNote | null = null
        // A forced restart must never be silent: the supervisor has to know
        // that prompts delivered to the OLD session (queued steering input,
        // parked text, the handoff request itself) may have died with it
        // (2026-07-27: two dispatched instructions lost this way). Snapshot
        // the pane first for post-mortem, then restart, then report on the
        // inter-agent queue -- the channel supervisors actually read.
        let snapshotPath: string | null = null
        try {
          const finalPane = pane ?? capturePane(session)
          if (finalPane) {
            snapshotPath = join(PROJECT_ROOT, 'store', `context-guard-last-pane-${name}.txt`)
            writeFileSync(snapshotPath, finalPane)
          }
        } catch (err) {
          logger.warn({ err, name }, 'context-guard: pre-restart pane snapshot failed')
        }
        if (heavyToAlert.length > 0) {
          // The restart is about to stop a live gated heavy job: once per job
          // per episode, before the restart, marked only after it was sent. Main's
          // alert goes to the operator channel, for the same reason as the
          // rescue-failure alert below.
          const text =
            `[CONTEXT-GUARD] A(z) "${name}" ágenst most újraindítom, pedig él a nehéz-feladat kapus (heavy-job-gate) feladata: ` +
            heavyToAlert.map((e) => `${quoteLabel(e.label)} (${e.state === 'running' ? 'fut' : 'sorban vár'}, ~${Math.round((nowMs - e.firstSeenMs) / 60_000)} perce látom)`).join(', ') +
            `. Egy restart-igényt összesen legfeljebb ${cfg.heavyJobDeferMaxMinutes} percig tartok vissza, akárhány kapus feladat jön-megy. Most nem tartom tovább: a restart ezt LEÁLLÍTJA ` +
            `(futó: 143, sorban váró: nem indul el). Ok: ${decision.reason}. A friss session resume-promptja megnevezi, mi történt vele.`
          try {
            if (name === MAIN_AGENT_ID) {
              // `unknown`, not the declared type: notifyChannel resolves void on
              // a build where it does not report delivery (then a send counts
              // as made, the best that build can say) and false where it does
              // (a skipped or failed send then leaves the job un-alerted).
              const delivered: unknown = await notifyChannel(text)
              if (delivered === false) throw new Error('operator channel send skipped or failed')
            } else {
              const msg = createAgentMessage(name, MAIN_AGENT_ID, text, 'context-guard heavy-job restart alert')
              if (!msg?.id) throw new Error('createAgentMessage returned no id')
            }
            const ep = episodeFor(name)
            const sent = new Set(heavyToAlert.map((e) => jobKey(e)))
            if (ep) saveEpisode(name, { ...ep, jobs: Object.fromEntries(Object.entries(ep.jobs).map(([k, e]) => [k, sent.has(k) ? { ...e, alerted: true } : e])) })
          } catch (alertErr) {
            logger.error({ err: alertErr, name }, 'context-guard: FAILED TO RAISE the heavy-job restart alert')
          }
        }
        // (b) of heavy-job-hold.ts: what the restart did to each recorded job
        // is read from liveness right before and right after the call.
        const heavyBefore = aliveBeforeRestart(episodeFor(name), heavyAlive)
        // Never throws: whatever goes wrong while reading what the restart did
        // to the gated jobs, a restart that happened stays a restart that
        // happened (it can not be filed as a failed rescue below).
        const settleHeavy = async (ok: boolean): Promise<HeavyJobNote | null> => {
          try {
            const ep = episodeFor(name)
            if (heavyBefore.size > 0 && ep) await waitForGatesToExit(ep.jobs, heavyBefore)
            const settled = settleRestart(episodeFor(name), heavyBefore, heavyAlive, ok, Date.now(), cfg.heavyJobDeferMaxMinutes)
            saveEpisode(name, settled.episode)
            // A failed restart that already stopped jobs: say so NOW. The next
            // decision may never meet this episode (agent not running, a new
            // session after a lost start race).
            if (!ok) await reportKilledFacts(name, settled.episode, 'failed restart')
            return settled.note
          } catch (err) {
            logger.error({ err, name }, 'context-guard: could not settle the heavy-job facts of this restart')
            if (ok) saveEpisode(name, null)
            return null
          }
        }
        let restarted = false
        try {
          await performRestart(name)
          restarted = true
          // The streak is over: only a rescue that actually ran clears it.
          clearRescueFailures(name)
          // Persisted only AFTER the restart succeeded, so a
          // failed rescue (rolled back below) never leaves an obligation that
          // would send "continue from your handoff" into the OLD pane. The
          // heavy-job note is added once settled (below), not waited for here.
          const pendingEntry = {
            restartedAtMs: Date.now(),
            handoffStaleMinutes: decision.nextState.handoffStaleMinutes,
            reason: decision.reason,
          }
          recordPendingResume(name, pendingEntry)
          heavyNote = await settleHeavy(true)
          if (heavyNote) recordPendingResume(name, { ...pendingEntry, heavyJobs: heavyNote })
          startResumeDelivery(name)
        } catch (err) {
          if (restarted) {
            // The restart happened; something after it threw. Not a failed
            // rescue: no rollback, no failure streak, and the restart notice
            // below still goes out.
            logger.error({ err, name }, 'context-guard: post-restart bookkeeping failed (the restart itself succeeded)')
          } else {
            // A failed restart may already have stopped jobs (stop ran, start
            // failed): reported at once (settleHeavy), and kept in the episode
            // so a later successful restart of the same run tells the fresh
            // session too.
            await settleHeavy(false)
            // guardStates was advanced to the post-restart phase BEFORE this
            // switch, so a failed rescue would otherwise be filed as a completed
            // one: the guard would wait for a session it never started, inject a
            // resume prompt into the old saturated pane, and then sit out its
            // cooldown. Roll the state back so the next sweep re-measures and
            // retries, and never claim the restart on the message queue.
            guardStates.set(name, INITIAL_GUARD_STATE)
            const { count, alert: shouldAlert } = recordRescueFailure(name, nowMs)
            logger.error({ err, name, reason: decision.reason, consecutiveFailures: count }, 'context-guard: rescue restart FAILED -- state rolled back for retry')
            // Honest and silent is still silent. A saturated pane cannot be
            // prompted (dispatch refuses it), so an agent whose rescue keeps
            // failing is unreachable, and the only thing that knows is this log
            // line. Escalate on the third consecutive failure, then hourly.
            if (shouldAlert) {
              try {
                // The alert sink must never be the patient's own inbox. For the
                // MAIN agent a queue message would be addressed to the very agent
                // whose rescue keeps failing -- main-agent delivery is pull-based,
                // and a saturated main does not pull, so the alert would sit
                // "pending" exactly when it matters (measured 2026-09-08: main
                // saturated twice that day). Route the main-agent case to the
                // operator notification channel instead.
                if (name === MAIN_AGENT_ID) {
                  await notifyChannel(
                    `[CONTEXT-GUARD] ${count}. EGYMÁST KÖVETŐ bukott mentés a FŐ-ÁGENSNÉL (${name}). ` +
                    `Ok: ${decision.reason}` + (pctRound !== null ? ` (kontextus ~${pctRound}%)` : '') +
                    `. Utolsó hiba: ${err instanceof Error ? err.message : String(err)}. ` +
                    'A guard kb. 10 percenként újrapróbálja; ez a riasztás óránként ismétlődik, amíg tart.',
                  )
                } else {
                const msg = createAgentMessage(
                  name,
                  MAIN_AGENT_ID,
                  `[CONTEXT-GUARD] ${count}. EGYMAST KOVETO bukott mentes a(z) "${name}" agensnel. ` +
                  `Ok: ${decision.reason}` + (pctRound !== null ? ` (kontextus ~${pctRound}%)` : '') +
                  `. Utolso hiba: ${err instanceof Error ? err.message : String(err)}. ` +
                  'A szaturalt pane-t NEM lehet prompttal elerni (a dispatch visszautasitja), tehat ' +
                  'ez az agens addig elerhetetlen, amig a restart nem sikerul. A guard kb. 10 percenkent ' +
                  'ujraprobalja magatol, es ez a riasztas orankent ismetlodik, amig tart. Amit nezz meg: ' +
                  `fut-e a tmux session (agent-${name}), mit mutat a store/context-guard-last-pane-${name}.txt, ` +
                  "es a dashboard.log 'rescue restart FAILED' / 'lost the start race' sorai.",
                  'context-guard rescue failure alert',
                )
                if (!msg?.id) throw new Error('createAgentMessage returned no id')
                }
              } catch (alertErr) {
                // The alert is the last channel out of a silent failure; losing it
                // without a trace would restore exactly the silence it exists for.
                logger.error({ err: alertErr, name, consecutiveFailures: count }, 'context-guard: FAILED TO RAISE the rescue-failure alert')
              }
            }
            break
          }
        }
        try {
          createAgentMessage(
            name,
            MAIN_AGENT_ID,
            `[CONTEXT-GUARD] Ujrainditottam a(z) "${name}" agentet -- ok: ${decision.reason}` +
            (pctRound !== null ? ` (kontextus ~${pctRound}%)` : '') +
            // The idle-flush origin comes from the SEQUENCE state: decision.reason
            // here is the restart's own ("handoff written"), never idle-flush.
            restartLossLine(state.idleFlushSequence === true, onWorksource(name), cfg.idleMinutes, restartQueueAtRestart(name)) +
            (typeof decision.nextState.handoffStaleMinutes === 'number'
              // The queue line alone invites the wrong conclusion when the
              // real gap is the ARTIFACT: say explicitly
              // that the handoff does not cover the tail of the session.
              ? ` FIGYELEM: a HANDOFF.md ELAVULT -- az utolso ~${decision.nextState.handoffStaleMinutes} perc munkaja nincs benne, a friss session ezt a szakaszt az elo forrasokbol kapja meg.`
              : decision.nextState.handoffStaleMinutes === 'unknown'
                // The supervisor's manual state-handoff decision runs on this
                // line (2026-08-17: a hand-measured mtime saved a payment-PR
                // verdict); a silent unknown would read as "all fine" to the
                // one reader who could compensate.
                ? ` FIGYELEM: a HANDOFF.md letezik, de a FRISSESSEGET NEM TUDTAM MERNI (transcript-ora olvashatatlan) -- ha a session-ben friss dontes szuletett, kezi allapot-ellenorzes ajanlott (mtime vs. utolso munka).`
                : '') +
            (heavyNote
              ? ' Nehez-feladat kapus feladat:' +
                (heavyNote.ended.length > 0 ? ` a restart elott veget ert: ${heavyNote.ended.map(quoteLabel).join(', ')};` : '') +
                (heavyNote.killed.length > 0
                  ? ` a restart LEALLITOTTA: ${heavyNote.killed.map((k) => `${quoteLabel(k.label)} (${k.state})`).join(', ')} (legfeljebb ~${heavyNote.heldMinutes} percig tartottam miattuk).`
                  : '')
              : '') +
            backgroundWorkKilledLine(decision.reason, pane, cfg.backgroundWorkDeferMaxMinutes) +
            (snapshotPath ? ` Pane-snapshot a restart elotti allapotrol: ${snapshotPath}` : ''),
            'context-guard restart notice',
          )
        } catch (err) {
          logger.warn({ err, name }, 'context-guard: restart notice message failed')
        }
        break
      }
      case 'inject-resume': {
        const hadHandoff = inputs.handoffMtime !== null || handoffMtime(name) !== null
        // Staleness was measured at RESTART time and rode here in the state;
        // measuring now would be meaningless (the old session is gone).
        // GUARDHITELES903: anchored like the handoff request -- the resume
        // prompt steers a fresh session's entire first turn.
        // The immediate-delivery loop may be sending right now: one prompt only.
        if (resumeSending.has(name)) {
          guardStates.set(name, state)
          logger.debug({ name }, 'context-guard: resume send already in flight (delivery loop) -- sweep leaves it')
          break
        }
        resumeSending.add(name)
        let outcome: Awaited<ReturnType<typeof sendSystemDirective>>
        try {
          // Card 2e1a5659: through the drain, so the rows the delivery hold
          // kept through the restart ride in this same injection instead of
          // waiting out the fresh session's first (long) turn.
          outcome = await sendResumeWithDrain(
            name,
            session,
            resumePrompt(name, handoffPathFor(name), hadHandoff, state.handoffStaleMinutes, pendingResumes[name]?.heavyJobs ?? null, pendingResumes[name]?.reason),
          )
        } catch (err) {
          // Not retried: a throw from the tmux layer can come after part of
          // the text already landed, and a second copy is worse than none.
          dropPendingResume(name, 'resume delivery threw')
          throw err
        } finally {
          resumeSending.delete(name)
        }
        if (outcome === 'sent') {
          dropPendingResume(name, 'resume delivered')
        } else {
          // Nothing was injected ('aborted-busy' / 'skipped-locked'): keep
          // the obligation and stay in await-ready, so the next sweep retries
          // until the phase deadline instead of silently cooling down.
          guardStates.set(name, state)
          logger.warn({ name, outcome }, 'context-guard: resume prompt NOT injected -- retrying on the next sweep')
        }
        break
      }
    }
  } catch (err) {
    logger.warn({ err, name, action: decision.action }, 'context-guard: action failed')
  }
}

/** Live status for the dashboard/API. */
export function getContextGuardStatus(): Array<{
  agent: string
  phase: string
  pct: number | null
  assumedWindow?: boolean
  enabled: boolean
  saturationRestart: boolean
  cooldownUntilMs?: number
}> {
  const names = [MAIN_AGENT_ID, ...listAgentNames()]
  return names.filter(name => contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)).map((name) => {
    const state = guardStates.get(name)
    const cfg = readContextGuardConfig(name)
    const remote = name !== MAIN_AGENT_ID && !!readAgentRemoteHost(name)
    return {
      agent: name,
      phase: state?.phase ?? 'idle',
      pct: cfg.enabled && !remote ? measurePct(name, cfg.limitTokens, { learn: false }) : null,
      ...(cfg.enabled && !remote && contextWindowAssumed(name, cfg.limitTokens) ? { assumedWindow: true } : {}),
      enabled: cfg.enabled,
      saturationRestart: cfg.saturationRestart,
      ...cooldownStatusExtra(state),
    }
  })
}

/** CGBADGE908: in cooldown the UI shows the REMAINING TIME, because that is
 * what the word promises -- the badge used to append the context pct instead,
 * and "cooldown 19%" read as a cooldown position. The field is sent ONLY in
 * the cooldown phase so no consumer mistakes a stale timestamp for a live
 * timer. Exported so the test pins both branches. */
export function cooldownStatusExtra(
  state: { phase: string; cooldownUntilMs: number } | undefined,
): { cooldownUntilMs?: number } {
  return state?.phase === 'cooldown' && state.cooldownUntilMs > 0
    ? { cooldownUntilMs: state.cooldownUntilMs }
    : {}
}

/**
 * Who the saturation net sweeps: the main agent plus EVERY agent directory,
 * dashboard-hidden technical workers included.
 *
 * Deliberately listAllAgentNames(), not listAgentNames(). A hidden worker is
 * hidden from the OPERATOR, not from the fleet's life support: it runs a real
 * Claude session that can wedge at 100% context exactly like a visible agent,
 * and when it does, this sweep is the only thing that can free it. The hourly
 * heartbeat proved it on 2026-08-04 -- agents/heartbeat wedged, was invisible
 * to this sweep, and the schedule runner's (correct) "defer instead of
 * injecting into a wedged session" turned into an unbounded wait.
 *
 * Exported so the regression test can assert the SET rather than reach into a
 * timer: narrowing this back to listAgentNames() must fail a test, not a
 * production heartbeat.
 *
 * Deduplicated, main first. On an install where agents/<MAIN_AGENT_ID> exists
 * as a real directory (ours does) the main agent appears twice -- once
 * explicitly, once from the listing -- and checkAgent would run its whole
 * decision on it twice per sweep. That is exactly the agent where a doubled
 * decision is least welcome, so the canonical "who do we sweep" answer is a
 * set, not a concatenation.
 */
export function guardSweepAgentNames(): string[] {
  return [...new Set([MAIN_AGENT_ID, ...listAllAgentNames()])]
}

/**
 * Current phase of the hard context-guard for this agent. Returns 'idle' when
 * no state has been recorded. The gate runner uses this for its interlock: when
 * the hard guard is in 'await-handoff' or 'await-ready', the soft gate steps
 * aside so both mechanisms never simultaneously touch the pane.
 */
export function getHardGuardPhase(name: string): string {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return 'idle'
  return guardStates.get(name)?.phase ?? 'idle'
}

/**
 * A fresh restart from outside the guard (the manual restart route): the session the open handoff request was about is
 * gone, so the request ends with it. Kept, it held the new session's messages until its deadline, then restarted it again.
 */
export function endHandoffRequestOnFreshRestart(name: string): void {
  if (guardStates.get(name)?.phase !== 'await-handoff') return
  guardStates.set(name, INITIAL_GUARD_STATE)
  logger.info({ name }, 'context-guard: handoff request ended by a fresh restart from outside')
}

// The hold end already reported as lapsed, per agent: one warn per hold, not one
// per router tick. One entry per agent, so it cannot grow with time.
const lapsedHoldLogged = new Map<string, number>()

function lapsed(name: string, phase: string, untilMs: number, nowMs: number): null {
  if (lapsedHoldLogged.get(name) !== untilMs) {
    lapsedHoldLogged.set(name, untilMs)
    logger.warn({ name, phase, overdueMs: nowMs - untilMs }, 'context-guard: delivery hold lapsed past the phase deadline -- delivering to this agent again (fail-open)')
  }
  return null
}

/**
 * The message router's delivery hold for this agent (delivery-hold.ts): from the
 * handoff request until the fresh session has its resume prompt.
 *
 * - A resume prompt being typed right now holds, whatever the phase: the sweep's
 *   inject-resume has already moved the state to cooldown when it sends, so this
 *   is the one stretch the phase does not cover, and a message pasted now would
 *   land in front of the resume. Bounded by how long a resume can be owed at all
 *   (the obligation's restart time + PENDING_RESUME_TTL_MS + one sweep), which
 *   covers both the in-run ready deadline and the longer one a restored
 *   obligation gets: a send that never returns must not keep the inbox shut.
 * - await-handoff and await-ready hold until the phase deadline plus one sweep.
 *   The end is fixed by the deadline, never by `now`: a phase can outlast its
 *   deadline (a deferral keeps await-handoff past it), and a hold renewed from
 *   `now` on every look would last exactly as long as that does. Past it the hold
 *   lapses, with one warn, and the agent's rows flow again (fail-open).
 */
export function contextGuardDeliveryHold(name: string, nowMs: number): DeliveryHold | null {
  if (!contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) return null
  if (resumeSending.has(name)) {
    const owed = pendingResumes[name]
    // No owed resume while one is being sent should not happen; if it does, hold nothing.
    if (!owed) return null
    const untilMs = owed.restartedAtMs + PENDING_RESUME_TTL_MS + INTERVAL_MS
    return nowMs < untilMs ? { phase: 'resume-sending', untilMs } : lapsed(name, 'resume-sending', untilMs, nowMs)
  }
  const st = guardStates.get(name)
  if (!st || (st.phase !== 'await-handoff' && st.phase !== 'await-ready')) return null
  const untilMs = st.deadlineMs + INTERVAL_MS
  return nowMs < untilMs ? { phase: st.phase, untilMs } : lapsed(name, st.phase, untilMs, nowMs)
}

function compactedMeanwhile(name: string, st: GuardState): boolean {
  if (!st.sizeSequence) return false
  const cfg = readContextGuardConfig(name)
  return cfg.enabled && compactedSinceRequest(st, measureCompaction(name, cfg.limitTokens), cfg)
}

export function startContextGuardRunner(): NodeJS.Timeout {
  // Before anything can put an agent into a restart sequence -- including the
  // await-ready states re-armed just below.
  setDeliveryHoldProbe(contextGuardDeliveryHold)
  // Before the first sweep can run, so an agent restarted by the
  // previous dashboard process is not re-armed at 'idle' and left without its
  // resume prompt.
  try {
    // The re-armed obligations are delivered NOW, not at the first sweep 4.5
    // minutes later.
    for (const name of restorePendingResumes(Date.now())) {
      if (contextGuardSupportsEngine(readAgentEngineConfigSafe(name).engine)) startResumeDelivery(name)
    }
  }
  catch (err) { logger.warn({ err }, 'context-guard: pending-resume restore failed') }
  try { restoreOpenRequests(Date.now()) }
  catch (err) { logger.warn({ err }, 'context-guard: open-request restore failed') }
  let tickRunning = false
  let sweepDue = false
  async function sweep() {
    // Re-entrancy guard: checkAgent's 'restart' action now awaits a real
    // restartAgentProcess (no longer a blocking execSync('sleep N')), so a
    // sweep with a restart in flight can still be running when the next
    // interval fires. Skip an overlapping tick; the next tick re-evaluates
    // every agent, so nothing is missed.
    if (tickRunning) {
      sweepDue = true
      logger.debug('context-guard: previous sweep still running, skipping this tick')
      return
    }
    tickRunning = true
    try {
      const now = Date.now()
      if (unreadableAtStart.length > 0) takeUpOpenRequests(unreadableAtStart, now, true)
      try {
        for (const name of guardSweepAgentNames()) {
          try { await checkAgent(name, now) } catch (err) { logger.debug({ err, agent: name }, 'context-guard: agent check error') }
        }
      } finally {
        await closeEpisodesAfterSweep()
      }
    } finally {
      tickRunning = false
    }
  }
  // BGWAIT1222: between two sweeps, only the agents whose requested handoff is
  // written are checked, so a finished agent does not stand idle for a sweep.
  // CGUARDDENOMLOW1221: and those whose session compacted itself after the
  // request, so the withdrawal does not wait for two sweeps either.
  async function checkFinishedHandoffs() {
    if (tickRunning) return
    tickRunning = true
    sweepDue = false
    try {
      for (const [name, st] of [...guardStates]) {
        if (st.phase !== 'await-handoff') continue
        try {
          if (!handoffWrittenSinceRequest(st, handoffMtime(name)) && !compactedMeanwhile(name, st)) continue
          await checkAgent(name, Date.now(), true)
        } catch (err) { logger.debug({ err, agent: name }, 'context-guard: agent check error') }
        await closeEpisodesAfterSweep(name)
      }
    } finally {
      tickRunning = false
    }
    // A restart in this check can outlast the minute: the sweep it kept out runs now.
    if (sweepDue) await sweep()
  }
  let ticks = 0
  const tick = () => (++ticks % (INTERVAL_MS / HANDOFF_CHECK_MS) === 0 ? sweep() : checkFinishedHandoffs())
  setTimeout(whileNotFrozen('context-guard', sweep), INITIAL_DELAY_MS)
  return setInterval(whileNotFrozen('context-guard', tick), HANDOFF_CHECK_MS)
}

export { checkAgent as checkContextGuardAgent }
