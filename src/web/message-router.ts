import { randomUUID } from 'node:crypto'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID, VOICE_TRANSCRIBE_INBOUND, APP_TZ } from '../config.js'
import { formatBacklogTimestamp } from './backlog-timestamp.js'
import { resolveAgentChannelStateDir } from './voice-directive.js'
import {
  getPendingMessages,
  getMessageStatus,
  markMessageDelivered,
  markMessageDone,
  markMessageFailed,
  ABANDONED_SESSION_ABSENT,
  markPendingFederatedFailed,
  markPendingMessageFailed,
  setMessageResult,
  createAgentMessage,
  lastMessageFromAgentAt,
  countNewerMessagesFromSameSender,
  stampMessageTrace,
  upsertOtelSpan,
  type AgentMessage,
} from '../db.js'
import { compareDeliveryOrder, deliveryRank } from '../delivery-order.js'
import { isQualifiedId } from './federation/address.js'
import { sendFederatedMessage } from './federation/bridge.js'
import { getFederationConfig, abandonWindowMsForPeer } from './federation/config.js'
import { scheduleDeliveryTurnCheck } from './delivery-turn-check.js'
import { scheduleDeliveryProgressCheck } from './delivery-progress-runtime.js'
import { agentDir, readAgentRemoteHost, readAgentVoiceConfig, readAgentWorksourceChannel, readAgentPullDelivery, type AgentVoiceConfig } from './agent-config.js'
import { projectsDirFor } from './active-model.js'
import { resolveAgentConfigDirForRead } from './claude-plans.js'
import { readTranscriptProgressAt } from './transcript-progress.js'
import { enqueueWorksourceItem, worksourceItemId } from './worksource-queue.js'
import {
  agentSessionName,
  isSessionReadyForPrompt,
  clearStaleParkedInput,
  sendPromptToSession,
  sessionExistsOnHost,
  capturePane,
  clearFeedbackModalAndRecheck,
  withTmuxBatch,
} from './agent-process.js'
import { detectPaneState, detectQuotaWall, detectsBlockingMenu, detectsFirstRunGate, detectsHeldPeerMessage, detectsPermissionDialog, footerWordsOffAnchor, permissionPromptSummary, type FirstRunGateKind, type PaneState, type PermissionPromptSummary, type QuotaWall } from '../pane-state.js'
import { setLastInboundModality } from './voice-modality.js'
import { classifyAgentMessage, wrapAgentMessageForDelivery } from './agent-message-wrap.js'
import { shouldNotifySenderOfFailure } from './requeue-notice.js'
import { composeBatchInjection, batchInjectCapFor } from './batch-inject.js'
import { maybeWakeSubAgentsForTelegram } from './telegram-inbox-wake.js'
import { isStopMessage, isUrgentDelivery, selectTickWindow } from './message-router-window.js'
import { busyRowAction, type BusyMemo } from './router-busy-skip.js'
import { deliveryHoldFor, type DeliveryHold } from './delivery-hold.js'
import { shouldInterruptForUnblock, buildUnblockInterruptContent } from './unblocks-interrupt.js'
import { formatOrphanLoopNotice, reapOrphanPollLoops, type ReapedLoop } from './orphan-poll-loop.js'

import { MESSAGE_ABANDON_WINDOW_MS } from './message-abandon.js'
import { whileNotFrozen } from './fleet-freeze.js'
// How long a message must have waited before the stale-parked-input janitor is
// allowed to clear the receiver's input box. Long enough that a brief, genuine
// "agent parked a draft it is about to submit" never gets clobbered; short
// enough that a wedged channel recovers within ~a minute instead of forever.
const JANITOR_PARKED_MIN_AGE_MS = 45 * 1000
// Log "skipping, target not ready" at most once per message id so a busy
// receiver over many 5s ticks does not spam the log.
const routerLoggedMisses: Set<number> = new Set()
// Message ids whose pull-delivery staleness warning already went out, so a row
// that legitimately waits for days warns ONCE instead of every 5s tick.
const pullStaleNotified: Set<number> = new Set()
// Per-message consecutive tmux-inject-failure counter. A send that THROWS
// (send-keys hit the pane at a bad instant -- e.g. the receiver was mid-turn /
// momentarily un-ready despite passing the readiness check) used to instant-
// fail the message with NO retry and NO signal: the sender believed it handed
// off, the target never got it, and inter-agent comms silently wedged (2026-07-13
// incident: FXShark->DrCode collector finding lost). Now an inject throw is
// treated as transient -- retry across ticks -- and only a message that fails
// MAX_INJECT_FAILURES times in a row is finally marked failed AND surfaced to
// the orchestrator, so a handoff failure is never silent.
const routerInjectFailures: Map<number, number> = new Map()
const MAX_INJECT_FAILURES = 3

/**
 * Pure decision: has a message exhausted its tmux-inject retries?
 *
 * A single inject throw is usually transient (the pane briefly un-ready); we
 * retry it across router ticks like a busy target, instead of the old instant-
 * fail-with-no-retry. Only give up after failCount reaches maxFailures.
 */
export function shouldGiveUpOnInject(failCount: number, maxFailures: number): boolean {
  return failCount >= maxFailures
}

/**
 * Never-silent handoff-failure signal. When a sub-agent message is finally
 * abandoned (target gone for the full window) or exhausts its inject retries,
 * enqueue a note to the MAIN agent (the orchestrator) so the failure surfaces
 * for re-send / investigation instead of vanishing. Safe against recursion: the
 * note is addressed to the main agent, which drains via the pull model and
 * never hits this inject path.
 */
// A stuck session blocks EVERY pending message to that agent, silently. The
// warn log above never reached anyone on 2026-07-27 (2.5h stall found by hand),
// so the stall goes to the main agent's inbox too. Rate limit comes from the
// caller: it fires at most once per STUCK_ESCALATE_MS window per agent, and a
// quota wall at most once per wall (quotaWallEscalation below).
//
// Pure part exported for tests: returns the alert text, or null when no alert
// may be sent (the main agent must never alert itself about itself).
export function formatStuckSessionAlert(
  agent: string,
  mainAgentId: string,
  session: string,
  stuckMs: number,
  pendingCount: number,
  paneState: PaneState | null = null,
  awaitingPermission = false,
  permissionAsk: PermissionPromptSummary | null = null,
  quotaWall: QuotaWall | null = null,
  lastProgressAgoMs: number | null = null,
  footerOffAnchor = false,
): string | null {
  if (agent === mainAgentId) return null
  const min = Math.round(stuckMs / 60000)
  const queue = `${pendingCount} pending message(s) queued`
  // An unanswered tool-permission prompt looks EXACTLY like a wedged session
  // from the queue side, and the not-ready text below tells the reader to
  // restart. On 2026-09-03 that framing was one step away from throwing out
  // two running sub-agents (~165k tokens) whose only problem was a question
  // nobody had answered. A prompt needs an ANSWER, not a restart, so it gets
  // its own sentence -- and the alert says who has to act.
  if (awaitingPermission) {
    // Carry WHAT is being asked. The orchestrator answered two of these by
    // hand on 2026-09-03 and both times the deciding step was opening the
    // pane to read the question; an alert that quotes it saves that step.
    const ask = permissionAsk ? ` It asks: ${permissionAsk.title} -- ${permissionAsk.reason}` : ''
    return `[session-stuck] Agent '${agent}' (tmux ${session}) is parked on a TOOL-PERMISSION PROMPT for ${min} min with ${queue}.${ask} This is NOT a wedged session: a tool call is waiting for a yes/no answer, and only a person can give it. Do NOT restart (that discards the running work and leaves the question unanswered) and do NOT send a blind Escape (that answers "no" on the asker's behalf). Answer it in the pane: tmux attach -t ${session}`
  }
  // A busy pane means the session is working, so the alert must not read like
  // "wedged, restart it" -- that framing is what turned the earlier busy-pane
  // alerts into wasted restarts-in-waiting. It says what it is: a long turn,
  // worth a look, not a restart on sight.
  if (paneState === 'busy') {
    // ROUTERSTUCK1012: past BUSY_TRANSCRIPT_EXEMPT_CAP_MS a busy session alerts
    // even with a moving transcript. The reader must know that it moved: that
    // is a very long turn or a loop that keeps writing, not a frozen call.
    if (lastProgressAgoMs != null && lastProgressAgoMs <= TRANSCRIPT_PROGRESS_FRESH_MS) {
      const ago = Math.max(0, Math.round(lastProgressAgoMs / 60000))
      const capH = Math.round(BUSY_TRANSCRIPT_EXEMPT_CAP_MS / 3600000)
      return `[session-stuck] Agent '${agent}' (tmux ${session}) has been BUSY for ${min} min with ${queue}, and its transcript is still MOVING (last progress ${ago} min ago). That is either a very long turn or a loop that keeps writing (a model loop, or a tool call retried and refused again and again). Check whether the turn is getting anywhere. Do NOT restart on this alert alone. While the transcript keeps moving, this alert repeats at most once every ${capH} h.`
    }
    return `[session-stuck] Agent '${agent}' (tmux ${session}) has been BUSY (actively working, spinner up) for ${min} min with ${queue}. Not a stall by itself -- check whether the turn is progressing or a tool call is wedged. Do NOT restart on this alert alone.`
  }
  // Card 41a0c3a3: a plan usage limit is neither a wedge nor a question. The
  // CLI resumes by itself at the reset, and a restart on the same key does not
  // lift the limit, so the not-ready text below ("restart the agent if it is
  // wedged") would send the reader the wrong way. The alert names the class it
  // saw, so the diagnosis does not start from a guess about the pane.
  if (quotaWall) {
    const resume = quotaWall.resetsAt ? `The CLI resumes by itself at ${quotaWall.resetsAt} (as the pane prints it).` : 'The banner does not say when it resets.'
    return `[session-stuck] Agent '${agent}' (tmux ${session}) is at the PLAN USAGE LIMIT (quota wall) for ${min} min with ${queue}. ${resume} Banner: "${quotaWall.banner}". Not wedged and not a question: a restart on the same key does not lift the limit, only the reset or a key switch does. One alert per wall: the same banner is not alerted again for 5 h.`
  }
  // PANEFOOTEROUTSIDE1114: the footer words are on the screen, but no live
  // footer is where the UI draws it -- a quoted footer above an open dialog, or
  // a footer shape this version does not know. The October outages were this
  // shape; a bare "not-ready" sent the reader to a restart guess first.
  if (footerOffAnchor) {
    return `[session-stuck] Agent '${agent}' (tmux ${session}) has been not-ready for ${min} min with ${queue}. The footer words are on screen, but NOT where the live footer is drawn: either a line quotes the footer above an open dialog, or the footer has a shape this version does not recognise. Look at the pane first (tmux attach -t ${session}): an open dialog needs an answer, not a restart; an unrecognised footer is a reader bug to report.`
  }
  return `[session-stuck] Agent '${agent}' (tmux ${session}) has been not-ready for ${min} min with ${queue}. Run the delivery-stall diagnosis: check the pane (busy vs idle vs full context) and restart the agent if it is wedged.`
}

function notifyOrchestratorOfStuckSession(agent: string, session: string, stuckMs: number, pendingCount: number, paneState: PaneState | null, awaitingPermission = false, permissionAsk: PermissionPromptSummary | null = null, quotaWall: QuotaWall | null = null, lastProgressAgoMs: number | null = null, footerOffAnchor = false): void {
  try {
    const alert = formatStuckSessionAlert(agent, MAIN_AGENT_ID, session, stuckMs, pendingCount, paneState, awaitingPermission, permissionAsk, quotaWall, lastProgressAgoMs, footerOffAnchor)
    if (!alert) return
    createAgentMessage('system', MAIN_AGENT_ID, alert)
    logger.info({ agent, session, stuckMs, pendingCount, paneState, awaitingPermission, quotaWall: quotaWall != null, resetsAt: quotaWall?.resetsAt ?? null }, 'session-stuck surfaced to orchestrator')
  } catch (err) {
    logger.warn({ err, agent }, 'Failed to enqueue session-stuck notification')
  }
}

/**
 * May the router look for an orphan wait loop in this stuck
 * session? Only a LOCAL session (the process table is this host's), and only a
 * pane that is not busy and not asking anything: a busy pane is a turn at work,
 * a permission prompt needs a person, a quota wall needs the reset -- a wait
 * loop is not what holds any of those.
 */
export function mayReapOrphanLoops(host: string | null | undefined, paneState: PaneState | null, awaitingPermission: boolean, quotaWall: QuotaWall | null): boolean {
  return !host && paneState !== 'busy' && !awaitingPermission && quotaWall == null
}

function notifyOrchestratorOfOrphanLoop(agent: string, session: string, stuckMs: number, pendingCount: number, reaped: ReapedLoop[]): void {
  try {
    if (agent === MAIN_AGENT_ID) return
    createAgentMessage('system', MAIN_AGENT_ID, formatOrphanLoopNotice(agent, session, stuckMs, pendingCount, reaped))
  } catch (err) {
    logger.warn({ err, agent }, 'Failed to enqueue orphan-wait-loop notice')
  }
}

function notifyOrchestratorOfFailedHandoff(msg: AgentMessage, reason: string): void {
  try {
    // A failed message to the main agent can't happen (pull model), but guard
    // anyway so we never loop a notification back onto itself.
    if (msg.to_agent === MAIN_AGENT_ID) return
    const preview = (msg.content ?? '').slice(0, 220)
    createAgentMessage(
      'system',
      MAIN_AGENT_ID,
      `[handoff-failure] Inter-agent message (id ${msg.id}) ${msg.from_agent} -> ${msg.to_agent} could NOT be delivered: ${reason}. Consider re-sending or checking the target agent (full text: GET /api/messages/${msg.id}). Content preview: ${preview}`,
    )
    logger.info({ id: msg.id, from: msg.from_agent, to: msg.to_agent, reason }, 'handoff-failure surfaced to orchestrator')
  } catch (err) {
    logger.warn({ err, id: msg.id }, 'Failed to enqueue handoff-failure notification')
  }
}
// A pull agent's queue is NOT a failure, so this notice deliberately does not
// say "could not be delivered" and the row is left pending and claimable. It
// reports the one thing the queue cannot show by itself: the agent has not
// been heard from since the message was written, so nobody may be polling.
function notifyOrchestratorOfPullStale(msg: AgentMessage, ageMs: number): void {
  try {
    if (msg.to_agent === MAIN_AGENT_ID) return
    const hours = Math.round(ageMs / 3600000)
    const preview = (msg.content ?? '').slice(0, 220)
    createAgentMessage(
      'system',
      MAIN_AGENT_ID,
      `[pull-stale] Message id ${msg.id} (${msg.from_agent} -> ${msg.to_agent}) has been waiting ${hours}h in the pull queue and '${msg.to_agent}' has sent no message of its own since the row was created. It is still PENDING and will be delivered the moment the agent polls -- check whether the agent is running and polling. (Nothing here can observe a READ: the agent may well be alive and writing memories or logs. The silence measured is outgoing messages only.) Content preview: ${preview}`,
    )
    logger.info({ id: msg.id, to: msg.to_agent, ageMs }, 'pull-stale surfaced to orchestrator')
  } catch (err) {
    logger.warn({ err, id: msg.id }, 'Failed to enqueue pull-stale notification')
  }
}

// Moved to ./requeue-notice.ts (the requeue notices need it, and importing it
// back from here would have been the cycle); re-exported so existing importers
// of this module keep working.
export { shouldNotifySenderOfFailure } from './requeue-notice.js'

/** The sender's notice. The preview says how much it cut, so nobody answers half a message (15060).
 *  It also names where the FULL text is (GET /api/messages/<id>): the preview stops at 220
 *  characters, and a sender re-sending a long handoff should not have to reconstruct it from
 *  memory or from its transcript. */
export function formatSenderFailureNotice(msg: AgentMessage, reason: string): string {
  const content = msg.content ?? ''
  const preview = content.length > 220 ? `${content.slice(0, 220)} [... +${content.length - 220} karakter]` : content
  return `[handoff-failure] A(z) ${msg.to_agent} címre küldött üzeneted (#${msg.id}) NEM kézbesült: ${reason}. ` +
    `A visszakapott id a befogadást igazolta, nem a kézbesítést; ha még számít, küldd újra ` +
    `(a teljes szöveg: GET /api/messages/${msg.id}). Tartalom eleje: ${preview}`
}

function notifySenderOfFailedHandoff(msg: AgentMessage, reason: string): void {
  try {
    if (!shouldNotifySenderOfFailure(msg.from_agent, MAIN_AGENT_ID)) return
    createAgentMessage('system', msg.from_agent, formatSenderFailureNotice(msg, reason))
    logger.info({ id: msg.id, from: msg.from_agent, to: msg.to_agent, reason }, 'handoff-failure surfaced to sender')
  } catch (err) {
    logger.warn({ err, id: msg.id }, 'Failed to enqueue handoff-failure notification to sender')
  }
}
// Bounce a terminal federated-delivery failure back to the SENDER's inbox as
// a local 'system' notice, so a delegating agent learns its task never
// arrived (otherwise the failure only flips a DB row nobody reads, and the
// delegation directive's "the answer will arrive on your inbox" waits
// forever). The notice is always LOCAL (from_agent is slash-free -- bridge.ts
// refuses to forward a qualified sender), so it can never cross the bridge or
// loop. Fired only once, right after the terminal markMessageFailed.
function notifyDelegationFailed(msg: AgentMessage, error: string): void {
  try {
    createAgentMessage(
      'system',
      msg.from_agent,
      `A(z) ${msg.to_agent} címre küldött föderált üzeneted (#${msg.id}) véglegesen meghiúsult: ${error.slice(0, 200)}. ` +
      'Ne delegáld újra automatikusan — jelezd a tulajdonosnak, vagy válaszolj magad a kérőnek.',
    )
  } catch (err) {
    logger.warn({ err, id: msg.id }, 'federated failure notice could not be created')
  }
}

// ---- session-stuck detection (card 2922e380 thread a) ------------------------
// When a session EXISTS but is never ready (menu-blocked / context-saturated /
// parked input the janitor can't clear), track how long it has been continuously
// stuck. After STUCK_ESCALATE_MS, escalate to warning-level logs so the existing
// revival tooling (channel-monitor, stuck-input-watcher) can act before the
// message backlog grows large. State cleared when session becomes ready or absent.
const STUCK_ESCALATE_MS = 10 * 60 * 1000  // 10 min continuously stuck -> escalate
const agentStuckSince = new Map<string, number>()  // agent -> first tick stuck (Date.now)

// A session in the middle of a long turn is NOT ready for a prompt, which is
// exactly what a wedged session looks like from the queue side. On 2026-07-31
// that produced three false alarms in one day (atlas 18:56, prisma 19:27, and
// an earlier pair): busy pane, spinner and `esc to interrupt` visible, one or
// two messages queued behind a turn that was working fine. Each one spent a
// main-agent LLM round on a diagnosis whose answer was "it is working".
//
// The delivery-stall runbook's first pane rule -- "esc to interrupt = still
// working, leave it alone" -- is mechanical, so the router applies it itself:
// a busy pane does not escalate at the normal threshold. It still escalates
// eventually, because a tool call CAN wedge with the spinner up, and a session
// that has been busy for half an hour with mail queued behind it is worth a
// look either way.
const BUSY_STUCK_ESCALATE_MS = 30 * 60 * 1000  // busy pane: only after a much longer watchdog

// ROUTERSTUCK1012 (MODSPROBA1004): the long watchdog alone was still wrong
// every time it was measured. 2026-10-05..10-11, trial agents: 14 busy-STUCK
// alerts, and in all 14 the agent was working -- pane and mode busy, the
// transcript moving within 0-5 minutes. So past the busy watchdog the router
// also asks the transcript: progress within this window means a long turn, not
// a wedge, and nothing is escalated. A transcript that has not moved for longer
// (a tool call that hangs with the spinner up) still escalates, and so does a
// transcript the router cannot read (see transcript-progress.ts).
// 15 minutes, not 10: while a foreground tool call runs, the newest progress
// entry is its own tool_use, and a Bash call can legitimately run to its
// 10-minute ceiling (measured over the same week: 1848 pending-tool rows,
// p99 9.1 min, max 9.9 min, a cluster at 9.7-9.9 min). A window AT the ceiling
// would alert on a healthy call in the minute its result lands; a call still
// pending past the ceiling is wedged by definition and still alerts.
export const TRANSCRIPT_PROGRESS_FRESH_MS = 15 * 60 * 1000
// The exemption has a ceiling. A turn that keeps writing is not proof of a
// healthy one: a model loop, or a tool call retried and refused by a hook again
// and again, writes progress entries forever, and with no ceiling the router
// would never say a word while the queue grows. Past this much continuous busy
// time the session escalates even with a moving transcript; the alert says the
// transcript moved, and the escalation resets the timer, so a live loop alerts
// once per this window instead of never (2026-10-13 review).
export const BUSY_TRANSCRIPT_EXEMPT_CAP_MS = 2 * 60 * 60 * 1000

/**
 * Pure decision: may a continuously not-ready session escalate now?
 *
 * `paneState` is what the pane showed at the escalation check, or null when it
 * could not be read (remote host down, tmux gone). Unreadable is NOT treated as
 * busy: a pane we cannot see is a reason to look sooner, not later.
 *
 * `lastProgressAt` (ms) is the newest progress entry in the agent's transcript,
 * or null when it could not be read; it only matters for a busy pane past the
 * long watchdog and below BUSY_TRANSCRIPT_EXEMPT_CAP_MS. Null keeps the decision
 * exactly what it was before.
 */
export function shouldEscalateStuckSession(
  paneState: PaneState | null,
  stuckMs: number,
  lastProgressAt: number | null = null,
  now: number = Date.now(),
): boolean {
  if (paneState !== 'busy') return stuckMs > STUCK_ESCALATE_MS
  if (stuckMs <= BUSY_STUCK_ESCALATE_MS) return false
  if (stuckMs > BUSY_TRANSCRIPT_EXEMPT_CAP_MS) return true
  return lastProgressAt == null || now - lastProgressAt > TRANSCRIPT_PROGRESS_FRESH_MS
}

// The transcript read behind lastProgressAt, for the router tick. A busy pane
// past the watchdog is re-checked every tick (the stuck timer keeps running on
// purpose), so the answer is kept for TRANSCRIPT_PROGRESS_RECHECK_MS per agent.
// A remote agent's transcript is on another machine: null, i.e. today's rule.
const TRANSCRIPT_PROGRESS_RECHECK_MS = 60 * 1000
const agentProgressChecked = new Map<string, { at: number; value: number | null }>()

export async function agentTranscriptProgressAt(agent: string, host: string | null | undefined, now: number): Promise<number | null> {
  if (host) return null
  const cached = agentProgressChecked.get(agent)
  if (cached && now - cached.at < TRANSCRIPT_PROGRESS_RECHECK_MS) return cached.value
  let value: number | null = null
  try {
    value = await readTranscriptProgressAt(projectsDirFor(agentDir(agent), resolveAgentConfigDirForRead(agent) ?? undefined))
  } catch {
    value = null
  }
  agentProgressChecked.set(agent, { at: now, value })
  return value
}

/** Test hook: forget the remembered transcript reads. */
export function resetTranscriptProgressCacheForTests(): void { agentProgressChecked.clear() }

// A quota wall does not change between two escalation windows: the CLI waits
// for the reset (a five-hour window resets within five hours by definition),
// so repeating the alert every STUCK_ESCALATE_MS would be one message every ten
// minutes about the same fact (card 41a0c3a3). One alert per wall: the same
// banner (keyed by the printed reset time) stays quiet for QUOTA_WALL_SILENCE_MS,
// and even a changed banner waits QUOTA_WALL_MIN_GAP_MS after the last wall alert.
// The state is keyed by agent and only ever read through the time rules, so it
// is deliberately NOT cleared when the session turns ready: a walled pane can
// flip between ready and not-ready, and clearing would re-arm the alert.
const QUOTA_WALL_MIN_GAP_MS = 30 * 60 * 1000
const QUOTA_WALL_SILENCE_MS = 5 * 60 * 60 * 1000
const agentQuotaWallAlerted = new Map<string, QuotaWallAlertRecord>()

export interface QuotaWallAlertRecord {
  /** The wall's key: the reset time as printed, lower-cased ('?' when the banner has none). */
  key: string
  /** When that wall was last alerted (Date.now()). */
  at: number
}

export type QuotaWallStep =
  | { kind: 'none' }
  | { kind: 'alert'; key: string }
  | { kind: 'silent'; key: string }

/**
 * Pure decision for the quota-wall class at a stuck escalation.
 *
 *   - 'none': the wall rule does not apply -- no wall on the pane, or a
 *     permission prompt / busy pane, which keep today's cadence (a permission
 *     prompt is a real stall that only a person can clear, so it is NOT
 *     rate-limited by this rule).
 *   - 'alert': a wall not alerted recently; the caller records `key` + now.
 *   - 'silent': the same wall was alerted less than QUOTA_WALL_SILENCE_MS ago,
 *     or any wall less than QUOTA_WALL_MIN_GAP_MS ago.
 */
export function quotaWallEscalation(
  wall: QuotaWall | null,
  awaitingPermission: boolean,
  paneState: PaneState | null,
  prev: QuotaWallAlertRecord | undefined,
  now: number,
): QuotaWallStep {
  if (!wall || awaitingPermission || paneState === 'busy') return { kind: 'none' }
  const key = (wall.resetsAt ?? '?').toLowerCase()
  if (prev) {
    const since = now - prev.at
    if (since < QUOTA_WALL_MIN_GAP_MS) return { kind: 'silent', key }
    if (prev.key === key && since < QUOTA_WALL_SILENCE_MS) return { kind: 'silent', key }
  }
  return { kind: 'alert', key }
}

// ---- a STOP row and a pane that is asking something (71263d15 C) -----------------
// A STOP row skips the idle wait, and ONLY the idle wait. A pane parked on a
// permission prompt, a first-run gate or the plan usage limit is not "busy", it is
// asking a question: text + Enter typed into a permission prompt APPROVES the pending
// tool call, and the message is lost (reproduced live by the #1809/#1835 review on
// Claude Code 2.1.294: the pending `touch` ran, the text appeared nowhere). Escape is
// no way out either, it answers "no" on the asker's behalf. So such a pane gets no
// keystroke at all: the row stays pending, and the main agent learns which agent is
// waiting on what, rate-limited below.

export type UrgentPaneHold =
  | { kind: 'permission-prompt'; ask: PermissionPromptSummary | null }
  | { kind: 'first-run'; gate: FirstRunGateKind }
  | { kind: 'quota-wall'; wall: QuotaWall }

/** Pure: is the pane asking something that only a person (or the reset) can answer? null = no such surface seen. */
export function detectUrgentPaneHold(pane: string | null): UrgentPaneHold | null {
  if (pane == null || !pane.trim()) return null
  if (detectsPermissionDialog(pane)) return { kind: 'permission-prompt', ask: permissionPromptSummary(pane) }
  const gate = detectsFirstRunGate(pane)
  if (gate) return { kind: 'first-run', gate }
  const wall = detectQuotaWall(pane)
  if (wall) return { kind: 'quota-wall', wall }
  return null
}

/**
 * Pure: the last look at the pane inside the send lane, right before the first key and
 * again right before every submitting Enter and follow-up key (sendPromptToSession's
 * emitGuard, #2143). Stricter than detectUrgentPaneHold: any blocking
 * menu, a held peer message, and a pane that cannot be read, refuse too -- here no
 * later step could undo an Enter that landed in the wrong place. The held peer message
 * is checked on its own because detectsBlockingMenu leaves it out (the menu pass must
 * not Escape it), and its Enter would deliver the held message on the user's behalf.
 * null = type.
 */
export function urgentEmitRefusal(pane: string | null): string | null {
  if (pane == null || !pane.trim()) return 'pane unreadable'
  const hold = detectUrgentPaneHold(pane)
  if (hold) return hold.kind
  if (detectsBlockingMenu(pane)) return 'blocking-menu'
  if (detectsHeldPeerMessage(pane)) return 'held-peer-message'
  return null
}

// One notice per agent per hold, repeated while it lasts: a permission prompt or a
// first-run gate every STUCK_ESCALATE_MS (the session-stuck cadence), the same quota
// wall only after QUOTA_WALL_SILENCE_MS (the wall alert's one-per-wall rule). A
// different hold (another question, another wall) is a new notice at once.
const agentUrgentHoldNoticed = new Map<string, { key: string; at: number }>()

export function urgentHoldKey(hold: UrgentPaneHold): string {
  if (hold.kind === 'permission-prompt') return `permission:${hold.ask?.title ?? '?'}`
  if (hold.kind === 'first-run') return `first-run:${hold.gate}`
  return `quota-wall:${(hold.wall.resetsAt ?? '?').toLowerCase()}`
}

/** Pure: should this hold be told to the main agent now? */
export function shouldNoticeUrgentHold(hold: UrgentPaneHold, prev: { key: string; at: number } | undefined, now: number): boolean {
  if (!prev || prev.key !== urgentHoldKey(hold)) return true
  return now - prev.at >= (hold.kind === 'quota-wall' ? QUOTA_WALL_SILENCE_MS : STUCK_ESCALATE_MS)
}

// typed: the refusal came before the submitting Enter (sendPromptToSession 'aborted-guard-typed',
// #2143), so the row's text is already in the pane, unsubmitted; false: nothing was typed.
export function formatUrgentHoldNotice(msg: Pick<AgentMessage, 'id' | 'from_agent' | 'to_agent'>, session: string, hold: UrgentPaneHold, label: string, typed = false): string {
  const head = typed
    ? `[urgent-held] ${label} row #${msg.id} (from ${msg.from_agent}) to '${msg.to_agent}' (tmux ${session}) is waiting: its text WAS typed into the pane but NOT submitted (no Enter):`
    : `[urgent-held] ${label} row #${msg.id} (from ${msg.from_agent}) to '${msg.to_agent}' (tmux ${session}) is waiting and was NOT typed:`
  const keep = typed
    ? 'The row stays pending and is typed AGAIN on the first tick after the pane is free; if the first copy is still in the input box then, clear it, or the agent gets the text twice.'
    : 'The row stays pending and goes out on the first tick after the pane is free.'
  if (hold.kind === 'permission-prompt') {
    const ask = hold.ask ? ` It asks: ${hold.ask.title} -- ${hold.ask.reason}` : ''
    const keys = typed
      ? 'The prompt opened after the text went in. An Enter would APPROVE that prompt, and an Escape would deny it, so the router pressed neither.'
      : 'Typed text + Enter would APPROVE that prompt, and an Escape would deny it, so the router sends neither.'
    return `${head} the pane is on a TOOL-PERMISSION PROMPT.${ask} ${keys} Answer the prompt in the pane (tmux attach -t ${session}). ${keep}`
  }
  if (hold.kind === 'first-run') {
    return `${head} the pane is on a Claude Code first-run gate (${hold.gate}); a keystroke would answer it. Clear the gate in the pane (tmux attach -t ${session}). ${keep}`
  }
  const resume = hold.wall.resetsAt ? `The CLI resumes by itself at ${hold.wall.resetsAt} (as the pane prints it).` : 'The banner does not say when it resets.'
  return `${head} the agent is at the PLAN USAGE LIMIT (quota wall). ${resume} Banner: "${hold.wall.banner}". It cannot act on the row before the reset or a key switch. ${keep}`
}

function noticeUrgentHold(msg: AgentMessage, session: string, hold: UrgentPaneHold, label: string, now: number, typed = false): void {
  const prev = agentUrgentHoldNoticed.get(msg.to_agent)
  if (!shouldNoticeUrgentHold(hold, prev, now)) return
  agentUrgentHoldNoticed.set(msg.to_agent, { key: urgentHoldKey(hold), at: now })
  try {
    createAgentMessage('system', MAIN_AGENT_ID, formatUrgentHoldNotice(msg, session, hold, label, typed))
    logger.info({ id: msg.id, to: msg.to_agent, hold: hold.kind }, 'urgent-held surfaced to orchestrator')
  } catch (err) {
    logger.warn({ err, id: msg.id }, 'Failed to enqueue urgent-held notification')
  }
}

// ---- reconnect-backlog batching (card 2922e380 thread b) --------------------
// When a session was absent and reconnects, old pending messages are summarized
// into ONE batch delivery instead of FIFO-bursting them one by one (the pattern
// that made the Mason incident read like churn). Only triggers when there are
// more than BATCH_THRESHOLD messages and the oldest is > BATCH_AGE_MS old.
const RECONNECT_BATCH_THRESHOLD = 5
const RECONNECT_BATCH_AGE_MS = 30 * 60 * 1000    // oldest > 30 min
// Agents that were absent on the previous tick. When they reappear, check for
// old backlog and batch it on the first delivery attempt.
const agentWasAbsent = new Set<string>()
// Agents we already batched this reconnect (one-shot per reconnect cycle).
const agentBatchedThisReconnect = new Set<string>()
// Card 71263d15 (A): since when each receiver has been absent WITHOUT A BREAK. Set on
// the first tick it is seen absent, cleared the moment it is seen again. Empty after a
// dashboard start, so a restart cannot make an old message look abandoned: the clock
// starts at the router's first observation, not at the message's creation.
const agentAbsentSince = new Map<string, number>()
// Agents whose delivery hold this router has reported (delivery-hold.ts): one line
// when a hold starts and one when it ends, not one per 5 s tick.
const heldAgentsLogged = new Set<string>()

/** Card 71263d15 (A): continuous absence of `agent` at `now`; 0 while present or not yet seen absent. */
function continuousAbsenceMs(agent: string, sessionExists: boolean, now: number): number {
  if (sessionExists) return 0
  const since = agentAbsentSince.get(agent)
  return since === undefined ? 0 : now - since
}

/**
 * Pure decision: should a pending inter-agent message be abandoned?
 *
 * Abandon ONLY when the target session has been ABSENT for the full retry
 * window. A session that EXISTS (even if busy or mid-turn) is never hard-
 * abandoned -- it keeps retrying until an idle gap delivers the message.
 *
 * The previous inline code checked `ageMs > window` BEFORE the session-
 * existence check, which abandoned messages to an alive-but-busy main
 * session at the 1h mark even though the session was continuously running
 * (incident: two reports lost while the session was busy).
 *
 * Card 71263d15 (A): the duration is how long the session has been absent
 * WITHOUT A BREAK, not how old the message is. The caller used to pass the
 * message's age, so a message that had waited over an hour behind a busy
 * recipient was dropped the moment that recipient's session blinked out
 * (measured 2026-09-24: 12 messages to live, busy agents lost on absences of
 * 21 s to 3.9 min, and 4 more five seconds after a dashboard restart).
 *
 * @param sessionExists Whether the target tmux session is currently alive.
 * @param absentForMs   How long the session has been continuously absent (ms).
 * @param windowMs      The abandon window threshold (ms).
 */
export function shouldAbandon(sessionExists: boolean, absentForMs: number, windowMs: number): boolean {
  return !sessionExists && absentForMs > windowMs
}

// A pull agent's row is never abandoned, so the queue can grow silently if the
// agent stops polling -- exactly the invented-success shape the worksource
// carve-out was reviewed for (PR #1099). The honest answer is not to close the
// row (that would hide it again, which is the bug this fixes) but to SAY SO:
// warn the orchestrator once per message when the row is old AND the agent has
// shown no API activity since it was written. Silence from the agent is the
// signal; the row stays pending and deliverable the moment it polls.
export const PULL_STALE_WARN_MS = 6 * 60 * 60 * 1000

/**
 * Pure decision: should a pending message to a PULL-delivery agent raise the
 * staleness warning?
 *
 * @param ageMs        How long the message has been pending (ms).
 * @param createdMs    When the message was created (epoch ms).
 * @param lastSeenMs   Last API activity from the target agent (epoch ms), or null.
 * @param windowMs     Age past which an unseen message is considered stale.
 */
export function shouldWarnPullStale(
  ageMs: number,
  createdMs: number,
  lastSeenMs: number | null,
  windowMs: number,
): boolean {
  if (ageMs <= windowMs) return false
  // Activity AFTER the message was written means the agent is polling and has
  // had the row in front of it; that is its business, not a delivery fault.
  return lastSeenMs == null || lastSeenMs <= createdMs
}

// ---- Distributed trace context (card def5a189) ------------------------------
// In-memory map of the last trace context delivered TO each agent. When the
// agent subsequently sends a new message (no explicit trace_id), the router
// stamps it with this context so the whole chain shares one root trace_id.
// Reset on restart (acceptable -- traces only split across restarts, not within).
const deliveredTraceCtx = new Map<string, { trace_id: string; span_id: string }>()

function generateTraceId(): string { return randomUUID() }
function generateSpanId(): string { return randomUUID().replace(/-/g, '').slice(0, 16) }

// Stamps a trace context onto an unstamped pending message, using either an
// inherited context (propagation) or a freshly generated root trace.
function stampTraceOnMessage(msg: AgentMessage, nowMs: number): { trace_id: string; span_id: string; parent_span_id: string | null } {
  const inherited = deliveredTraceCtx.get(msg.from_agent)
  const trace_id = inherited?.trace_id ?? generateTraceId()
  const span_id  = generateSpanId()
  const parent_span_id = inherited?.span_id ?? null
  const stamped = stampMessageTrace(msg.id, trace_id, span_id, parent_span_id)
  if (stamped) {
    const operation = `${msg.from_agent}->${msg.to_agent}`
    upsertOtelSpan({ trace_id, span_id, parent_span_id, agent_id: msg.from_agent, operation, start_ms: nowMs, attributes: null })
  }
  return { trace_id, span_id, parent_span_id }
}

// Checks for pending messages every 5 seconds and injects them into target
// agent tmux sessions.
let _tickRunning = false

// Max messages drained per 5s tick; a larger backlog rolls to the next tick.
export const MAX_MESSAGES_PER_TICK = 25
// Federated (slash-qualified to_agent) messages get their own, smaller
// per-tick budget: each attempt is an HTTPS round-trip with a 5s timeout
// inside the serialized tick, so the cap bounds how long federation can hold
// the tick (~15s worst case). Backoff-skipped messages don't count.
const MAX_FEDERATED_PER_TICK = 3

// Deliver pending FEDERATED messages over the HTTPS bridge. Kept separate
// from the local queue on purpose: qualified rows never consume the local
// 25-message budget (and vice versa), so a down peer cannot starve local
// tmux delivery -- and a local backlog cannot starve the bridge.
export async function deliverFederatedBatch(federated: AgentMessage[], now: number): Promise<void> {
  let attempts = 0
  let abandons = 0
  const fedCfg = getFederationConfig()
  for (const msg of federated) {
    const ageMs = now - msg.created_at * 1000
    // The local queue's shouldAbandon() is session-existence-based and
    // meaningless here; mirror its window against wall-clock age instead.
    // The window is PER PEER (config abandonWindowMinutes, default 60): a
    // laptop peer that sleeps for hours can be given a longer patience.
    const abandonMs = abandonWindowMsForPeer(fedCfg, msg.to_agent.split('/')[0])
    if (ageMs > abandonMs) {
      // Cap abandon+notify actions per tick like the send budget: a large
      // backlog to a long-down peer must not fail+bounce hundreds of rows
      // (and fan out hundreds of notices) in a single tick. The rest roll to
      // the next tick.
      if (abandons >= MAX_FEDERATED_PER_TICK) continue
      abandons++
      logger.warn({ id: msg.id, from: msg.from_agent, to: msg.to_agent, ageMs }, 'Federated message abandoned: peer unreachable for full retry window')
      // Status-guarded: only bounce a notice when THIS call closed a still-
      // pending row (a concurrent disable/removal purge may have failed it).
      if (markPendingFederatedFailed(msg.id, 'Abandoned: peer unreachable for full retry window')) {
        notifyDelegationFailed(msg, 'a társ a teljes türelmi ablakban elérhetetlen volt')
      } else {
        logger.warn({ id: msg.id }, 'markPendingFederatedFailed affected 0 rows (already closed concurrently)')
      }
      routerLoggedMisses.delete(msg.id)
      continue
    }
    if (attempts >= MAX_FEDERATED_PER_TICK) continue
    let result: Awaited<ReturnType<typeof sendFederatedMessage>>
    try {
      result = await sendFederatedMessage(msg, now)
    } catch (err) {
      // sendFederatedMessage classifies its own errors; this is a belt for
      // the unexpected -- never let one row kill the batch.
      result = { kind: 'retry', error: String(err) }
    }
    if (result.kind === 'skipped') continue // peer in backoff: no network attempt made
    attempts++
    if (result.kind === 'delivered') {
      const marked = markMessageDelivered(msg.id)
      if (marked && result.remoteId) {
        setMessageResult(msg.id, `fed:${msg.to_agent.split('/')[0]}:${result.remoteId}`)
      }
      if (!marked) {
        // The row was concurrently closed (bulk-fail on disable/removal, or
        // a manual PUT) while the send was in flight. The peer DID accept it
        // -- at-least-once semantics; the receiver's ref-dedup absorbs any
        // replay. Do NOT overwrite the closer's result text.
        logger.warn({ fedOut: true, id: msg.id, to: msg.to_agent }, 'Federated message concurrently closed during send; peer accepted (at-least-once)')
      }
      routerLoggedMisses.delete(msg.id)
      logger.info({ fedOut: true, id: msg.id, from: msg.from_agent, to: msg.to_agent, remoteId: result.remoteId }, 'Federated message delivered to peer inbox')
    } else if (result.kind === 'failed') {
      logger.warn({ fedOut: true, id: msg.id, to: msg.to_agent, error: result.error }, 'Federated message failed (terminal)')
      // Status-guarded: bounce the failure notice only if this call closed a
      // still-pending row (not a row a concurrent purge already failed).
      if (markPendingFederatedFailed(msg.id, result.error)) {
        notifyDelegationFailed(msg, result.error)
      } else {
        logger.warn({ id: msg.id }, 'markPendingFederatedFailed affected 0 rows (already closed concurrently)')
      }
      routerLoggedMisses.delete(msg.id)
    } else {
      // retry: row stays pending; log once per message id, not per tick.
      if (!routerLoggedMisses.has(msg.id)) {
        logger.warn({ fedOut: true, id: msg.id, to: msg.to_agent, error: result.error }, 'Federated message delivery failed, will retry')
        routerLoggedMisses.add(msg.id)
      }
    }
  }
}

export function startMessageRouter(): NodeJS.Timeout {
  // KILLSWITCH1022: a frozen fleet gets nothing delivered; the rows wait.
  return setInterval(whileNotFrozen('message-router', async () => {
    // Re-entrancy guard: STT can hold a tick for up to 65s; skip new ticks
    // while the previous one is still in flight to prevent double-delivery.
    if (_tickRunning) return
    _tickRunning = true
    try {
      await runMessageRouterTick()
    } finally {
      _tickRunning = false
    }
  }), 5000)
}

// Per-receiver batched-message-id set for the CURRENT tick. Built by the
// pre-pass reconnect detector; consumed by the main loop to skip messages
// that were already summarized into a batch delivery.
let batchedMsgIdsThisTick: Set<number> = new Set()

/**
 * Summarize old pending messages for a reconnected agent into one batch delivery.
 * Marks the batched messages as 'done' and creates a single summary message that
 * the router will deliver on the next tick.
 *
 * Only called from the reconnect pre-pass, once per reconnect cycle per agent.
 */
function batchDeliverBacklog(agent: string, agentPending: AgentMessage[], now: number): void {
  // Split: messages older than BATCH_AGE_MS get batched; recent ones stay for
  // individual delivery. The age threshold is measured against the message's
  // own created_at, not the youngest in the batch.
  const old: typeof agentPending = []
  const recent: typeof agentPending = []
  for (const m of agentPending) {
    // Card ad771121: a row above normal is never folded into the summary; it is delivered on its own,
    // first. That is a STOP, an urgent row, a system or owner row (review point 1), or a granted high.
    if (deliveryRank(m) > 0) { recent.push(m); continue }
    const age = now - m.created_at * 1000
    if (age > RECONNECT_BATCH_AGE_MS) {
      old.push(m)
    } else {
      recent.push(m)
    }
  }
  if (old.length === 0) return

  // Build a summary: who sent what, when (oldest first).
  const lines: string[] = [
    `[BACKLOG-SUMMARY] ${old.length} inter-agent message(s) received while you were away:`,
    '',
  ]
  const senders = new Map<string, number>()
  for (const m of old) {
    const sender = m.from_agent || 'unknown'
    senders.set(sender, (senders.get(sender) ?? 0) + 1)
    const dt = formatBacklogTimestamp(m.created_at, APP_TZ)
    const preview = m.content.length > 120 ? m.content.slice(0, 120) + '…' : m.content
    lines.push(`[${dt}] ${sender}: ${preview}`)
  }
  lines.push('')
  const senderSummary = Array.from(senders.entries())
    .map(([s, n]) => `${s} (${n})`)
    .join(', ')
  lines.push(`Summary: ${old.length} old message(s) from ${senderSummary}. Check the message log for full details.`)

  const summaryContent = lines.join('\n')
  // Mark all batched messages as done. Use markMessageDone so they transition
  // cleanly (with COALESCE backfill for delivered_at if needed).
  for (const m of old) {
    markMessageDone(m.id, `batched into backlog summary for ${agent}`)
    batchedMsgIdsThisTick.add(m.id)
  }
  // Create ONE new pending message with the summary. It will be picked up by
  // the router on the next tick and delivered normally (or via PULL if main agent).
  createAgentMessage('system', agent, summaryContent)
  logger.info({
    agent,
    batchedCount: old.length,
    recentRemaining: recent.length,
    oldestBatched: old[0]?.created_at,
  }, 'message-router: reconnect-backlog batched — summary message created')
}

// One router pass: drain up to MAX_MESSAGES_PER_TICK pending inter-agent
// messages and inject each into its target tmux session. Extracted from the
// setInterval body so it can be exercised directly in unit tests (the
// _tickRunning re-entrancy guard stays in startMessageRouter, around the call).
export async function runMessageRouterTick(): Promise<void> {
    // Reset per-tick batched-message tracker.
    batchedMsgIdsThisTick = new Set()
    // Cap work per tick: process at most MAX_MESSAGES_PER_TICK messages, the
    // rest roll to the next 5s tick. Bounds a single tick's wall-time so a
    // backlog (e.g. after a delivery stall) can never make one tick run long
    // and starve the event loop -- the slow-tick half of the progressive-hang
    // pattern. The window is chosen FAIRLY across recipients (selectTickWindow,
    // card fc5748f5): the globally oldest rows of busy recipients used to fill it
    // and starve every other recipient, idle ones included. Each recipient's own
    // rows stay in delivery order (card ad771121: high first, then oldest first);
    // when more recipients wait than the window holds, a high row also brings its
    // recipient in first (see selectTickWindow).
    //
    // Federated (slash-qualified) recipients are split out FIRST: they must
    // never reach the local path (agentSessionName / readAgentRemoteHost would
    // treat "sys/agent" as a nested filesystem path) and they have their own
    // budget so neither queue can starve the other.
    const allPending = getPendingMessages()
    const localPending: AgentMessage[] = []
    const federatedPending: AgentMessage[] = []
    const now = Date.now()
    // An agent the context-guard is restarting is held (delivery-hold.ts): its rows
    // stay pending and go to the fresh session after its resume prompt. They are
    // taken out BEFORE the window is chosen, so a held backlog cannot fill the
    // window and starve every other recipient while it waits. An authenticated STOP
    // or urgent row (isUrgentDelivery) is never held: it goes now, to whichever pane
    // is up, with its usual pane checks. A STOP held for the length of a restart
    // would arrive after the work it was meant to stop.
    const held = new Map<string, { hold: DeliveryHold; rows: number }>()
    // One answer per recipient per tick, "not held" included: a probe that fails
    // (and warns) must not do so once per pending row.
    const holdOf = new Map<string, DeliveryHold | null>()
    for (const m of allPending) {
      if (isQualifiedId(m.to_agent)) { federatedPending.push(m); continue }
      if (!holdOf.has(m.to_agent)) holdOf.set(m.to_agent, deliveryHoldFor(m.to_agent, now))
      const hold = holdOf.get(m.to_agent)
      if (hold && !isUrgentDelivery(m, MAIN_AGENT_ID)) { held.set(m.to_agent, { hold, rows: (held.get(m.to_agent)?.rows ?? 0) + 1 }); continue }
      localPending.push(m)
    }
    for (const [agent, { hold, rows }] of held) {
      // The pane this clock was timing is being replaced; carried across the
      // restart it would time the fresh session from the old one's start.
      agentStuckSince.delete(agent)
      if (!heldAgentsLogged.has(agent)) {
        heldAgentsLogged.add(agent)
        logger.info({ agent, phase: hold.phase, untilMs: hold.untilMs, pending: rows }, 'message-router: delivery held -- context-guard restart in progress, rows stay pending for the fresh session')
      }
    }
    for (const agent of heldAgentsLogged) {
      if (!held.has(agent) && !deliveryHoldFor(agent, now)) {
        heldAgentsLogged.delete(agent)
        logger.info({ agent }, 'message-router: delivery hold released')
      }
    }
    const pending = selectTickWindow(localPending, MAX_MESSAGES_PER_TICK, MAIN_AGENT_ID)
    // ---- update absent/present tracking for all receivers in this tick ----
    // Rebuild the stuck-detector's view of which agents are absent RIGHT NOW.
    // Shared across all messages to the same agent (one sessionExistsOnHost call
    // per unique receiver per tick, not per message). Cache the results so the
    // main loop can reuse them instead of re-calling sessionExistsOnHost.
    const receiversInTick = new Set<string>()
    for (const m of pending) {
      // Pull-delivery receivers are excluded on purpose: they have no session
      // here, so probing for one would only feed the absent/stuck trackers a
      // permanent "absent" and invite a reconnect batch that can never fire.
      if (m.to_agent !== MAIN_AGENT_ID && !readAgentPullDelivery(m.to_agent)) receiversInTick.add(m.to_agent)
    }
    const absentNow = new Set<string>()
    const presentNow = new Set<string>()
    // agent -> {exists: bool, host, session} cached lookup for the main loop.
    const agentSessionCache = new Map<string, {host: string | null, session: string, exists: boolean, worksource: boolean}>()
    // One list-sessions for the whole receiver pass: every local receiver's
    // sessionExistsOnHost() asks the identical read-only query, and
    // withTmuxBatch answers all of them from one memoized spawn while this
    // (synchronous) loop runs. The per-agent answer is unchanged -- each agent
    // is classified from the same session list the spawns would have returned.
    withTmuxBatch(() => {
      for (const agent of receiversInTick) {
        const host = readAgentRemoteHost(agent)
        const session = agentSessionName(agent)
        const exists = sessionExistsOnHost(host, session)
        // Read once per receiver per tick, not once per message: the flag decides
        // the whole delivery path below and a per-message read would re-open the
        // same config file for every queued item.
        agentSessionCache.set(agent, { host, session, exists, worksource: readAgentWorksourceChannel(agent) })
        if (exists) {
          presentNow.add(agent)
        } else {
          absentNow.add(agent)
        }
      }
    })
    // Reconnect detection: agent was absent on the last tick, now present.
    for (const agent of presentNow) {
      // Worksource agents are exempt: backlog batching exists because a tmux
      // pane that was gone missed everything and typing 40 messages in a row
      // would wedge it. A queue directory misses nothing -- the items are still
      // in pending/ and get handed over one at a time, acknowledged one at a
      // time. Summarising them away would DISCARD work that was never lost.
      if (agentSessionCache.get(agent)?.worksource) continue
      // A held agent is not batched either: its ordinary rows were held, not missed,
      // and go one by one after the release. It is a receiver here only through an
      // exempt STOP or urgent row, and the restart can show it absent for a tick.
      if (holdOf.get(agent)) continue
      if (agentWasAbsent.has(agent) && !agentBatchedThisReconnect.has(agent)) {
        // Check if this agent qualifies for backlog batching.
        const agentPending = getPendingMessages(agent)
        if (agentPending.length > RECONNECT_BATCH_THRESHOLD) {
          // Card ad771121: the list is in delivery order (high first), so its head is not
          // necessarily the oldest row; the age is the oldest row's, as before.
          const oldestAge = now - Math.min(...agentPending.map((m) => m.created_at)) * 1000
          if (oldestAge > RECONNECT_BATCH_AGE_MS) {
            logger.warn({ agent, pendingCount: agentPending.length, oldestAgeMs: oldestAge },
              'message-router: reconnect-backlog batch — summarizing old messages')
            batchDeliverBacklog(agent, agentPending, now)
            agentBatchedThisReconnect.add(agent)
          }
        }
      }
    }
    // Maintain absent-set: agents absent now will be checked next tick for reconnect.
    for (const agent of absentNow) {
      agentWasAbsent.add(agent)
      agentBatchedThisReconnect.delete(agent) // reset batched flag on new absence
      agentStuckSince.delete(agent)           // absent = not stuck, just gone
      if (!agentAbsentSince.has(agent)) agentAbsentSince.set(agent, now)
    }
    for (const agent of presentNow) {
      agentWasAbsent.delete(agent)
      agentAbsentSince.delete(agent)
    }
    // Card 71263d15 (A), S1: the clock stands for absence seen at EVERY
    // tick. A receiver with no row in this tick's window was not looked at, so whether it
    // came back in the meantime is unknown: its clock is dropped, and restarts at the next
    // tick that sees it absent. Without this, a receiver whose rows had all been abandoned
    // or closed kept its old clock while it was back and working, and a fresh message met a
    // 5 s blip as "absent for the whole window". The round-robin window looks at every
    // receiver with a pending row (up to MAX_MESSAGES_PER_TICK of them), so a receiver that
    // still has work waiting keeps its clock.
    for (const agent of agentAbsentSince.keys()) {
      if (!receiversInTick.has(agent)) agentAbsentSince.delete(agent)
    }

    // Federated (slash-qualified) recipients delivered over the HTTPS bridge,
    // on their own budget so neither queue starves the other.
    await deliverFederatedBatch(federatedPending, now)

    // Card 3b00596e: recipients found not-ready earlier in THIS tick. Per tick only.
    const busyThisTick = new Map<string, BusyMemo>()
    // Recipients whose stale-parked-input janitor already ran this tick; survives the memo being cleared.
    const janitorTriedThisTick = new Set<string>()
    for (const msg of pending) {
      // Skip messages already batched by the reconnect pre-pass: they are
      // 'done' in the DB now but still appear in our snapshot slice.
      if (batchedMsgIdsThisTick.has(msg.id)) continue
      // Per-message fault isolation: a throw from any helper (e.g. safeJoin
      // on a '..'-bearing to_agent) previously escaped the whole tick through
      // the catch-less try/finally, aborting delivery for every younger
      // message and retrying the same poison row forever -- permanent
      // head-of-line blockage of ALL local delivery. Mark it failed instead.
      try {
      const ageMs = now - msg.created_at * 1000
      // The main agent runs in `${MAIN_AGENT_ID}-channels`, not `agent-${name}`,
      // so agentSessionName() would miss it and strand every sub-agent → main
      // message as pending forever. Mirror the scheduler's session resolution.
      const isMainAgent = msg.to_agent === MAIN_AGENT_ID
      // PULL MODEL: the main agent drains its OWN inbox each turn (the
      // drain-inbox endpoint + UserPromptSubmit hook), so the router does NOT
      // tmux-inject into its perpetually-busy channel session -- that race is
      // what stalled inter-agent delivery to the main agent for ~1h on a busy
      // day. Leave the message pending; the next main-agent turn claims it
      // atomically. Sub-agents keep the tmux-inject path (they have idle gaps).
      //
      // WAKEUP: owned by the inbox-nudge-watcher, NOT by this router. The
      // wakeup that used to live here (#538) predates that watcher (#557)
      // and was never removed, so two engines nudged the
      // same pane -- and this one fired BLIND: waitForIdle:false, no readiness
      // check, no staleness tracking, once per 45s cooldown for as long as the
      // row stayed pending. Against a mid-turn pane that lands as a queued
      // mid-turn message, not a prompt submit: no UserPromptSubmit, so no
      // drain-inbox call, so no claim -- the row stays pending and the cooldown
      // re-arms -- observed as four such injections in three minutes for a
      // single message, five main-agent turns burned, nothing delivered.
      // The watcher does the same job correctly (double-capture-confirmed idle,
      // abort-on-busy send, stale-spell escalation, owner alert, hourly budget),
      // so the router simply leaves the row for the PULL path to claim.
      if (isMainAgent) continue

      // PULL-delivery agents (own machine, own scoped token, no session here)
      // skip the whole tmux path BEFORE any session lookup: there is nothing to
      // look up, and the abandon gate below would flip the row to `failed`,
      // which removes it from the `status=pending` inbox the agent polls. The
      // row waits here until the agent claims it.
      if (readAgentPullDelivery(msg.to_agent)) {
        if (!pullStaleNotified.has(msg.id)) {
          const lastSeen = lastMessageFromAgentAt(msg.to_agent)
          if (shouldWarnPullStale(ageMs, msg.created_at * 1000, lastSeen == null ? null : lastSeen * 1000, PULL_STALE_WARN_MS)) {
            pullStaleNotified.add(msg.id)
            logger.warn({ id: msg.id, from: msg.from_agent, to: msg.to_agent, ageMs, lastSeen },
              'pull-delivery agent has not polled since this message was written')
            notifyOrchestratorOfPullStale(msg, ageMs)
          }
        }
        continue
      }

      // Use cached session data from the pre-pass (one sessionExistsOnHost call
      // per unique receiver per tick). Fall back to a direct call for agents not
      // in the pending set (shouldn't happen, but safe).
      const cached = agentSessionCache.get(msg.to_agent)
      const session = cached?.session ?? agentSessionName(msg.to_agent)
      const host = isMainAgent ? null : cached?.host ?? readAgentRemoteHost(msg.to_agent)
      const sessionExists = cached?.exists ?? sessionExistsOnHost(host, session)
      // Opt-in queue delivery. EVERY tmux-shaped gate below is skipped for these
      // agents, and that is the point rather than a shortcut: "session absent",
      // "session busy" and "session stuck" are all statements about a KEYBOARD.
      // An item written into the queue directory waits there for an agent that
      // is busy, and is still there for an agent that has not started yet -- so
      // abandoning it, or counting the wait as a stall, would invent a failure
      // the queue does not have. The stuck escalation is the sharpest case: it
      // tells the operator to consider a restart, and firing it at a merely busy
      // worksource agent would be a false alarm with a destructive suggestion.
      const usesWorksource = cached?.worksource ?? readAgentWorksourceChannel(msg.to_agent)

      // ...BUT the carve-out needs POSITIVE EVIDENCE that the queue is actually
      // being served, not just that the agent opted in (2026-09-03, PR #1099
      // review). The reviewer measured the hole: a worksource agent parks on
      // the MCP server-approval dialog at startup, the router keeps writing to
      // pending/, and every stall gate is already switched off underneath it --
      // so from the outside the item looks delivered and nobody is working on
      // it. That is the exact failure this PR set out to remove.
      //
      // Evidence, in the weakest form that still closes the hole: the session
      // must EXIST and must not be parked on a first-run/approval dialog. A
      // parked pane means the channel is not up, so the tmux-shaped gates
      // (abandon / not-running / not-ready) must apply again -- they are the
      // only thing that will report it.
      const parkedGate = usesWorksource && sessionExists
        ? detectsFirstRunGate(capturePane(session, host) ?? '')
        : null
      const worksourceServing = usesWorksource && sessionExists && parkedGate == null
      if (usesWorksource && !worksourceServing) {
        logger.warn({ id: msg.id, to: msg.to_agent, session, sessionExists, parkedGate },
          'worksource agent is not serving its queue (session absent or parked on a startup dialog) -- keeping the tmux stall gates armed')
      }

      const absentForMs = continuousAbsenceMs(msg.to_agent, sessionExists, now)
      if (!worksourceServing && shouldAbandon(sessionExists, absentForMs, MESSAGE_ABANDON_WINDOW_MS)) {
        logger.warn({ id: msg.id, from: msg.from_agent, to: msg.to_agent, ageMs, absentForMs }, 'Agent message abandoned: target session absent for full retry window')
        const closed = markPendingMessageFailed(msg.id, ABANDONED_SESSION_ABSENT)
        // Only the row this call closed earns the failure notices: a row closed concurrently
        // was not failed by us, and must not be reported as failed to anyone.
        if (closed) {
          notifyOrchestratorOfFailedHandoff(msg, 'target session was absent for the entire retry window')
          notifySenderOfFailedHandoff(msg, 'a címzett munkamenete a teljes türelmi ablakban (60 perc) folyamatosan hiányzott')
        } else {
          logger.warn({ id: msg.id }, 'markPendingMessageFailed affected 0 rows (closed or deleted concurrently?)')
        }
        routerInjectFailures.delete(msg.id)
        routerLoggedMisses.delete(msg.id)
        continue
      }

      if (!worksourceServing && !sessionExists) {
        if (!routerLoggedMisses.has(msg.id)) {
          logger.warn({ id: msg.id, to: msg.to_agent, session }, 'Agent message target session not running, will retry')
          routerLoggedMisses.add(msg.id)
        }
        continue
      }

      // Card 71263d15 (C), 795d1f48: a STOP row does not wait for the pane to be ready.
      // Typed into a busy pane and submitted, it is queued by Claude Code and surfaced at
      // the next tool boundary ("while you were working"); the pane send lane still
      // serializes it with every other writer. Session existence and the abandon rule
      // above still apply, and a worksource agent's STOP goes to its queue like any row.
      //
      // It skips ONLY the idle wait. A pane that is asking something (a permission
      // prompt, a first-run gate, the quota wall) holds the row with no keystroke and
      // tells the main agent (detectUrgentPaneHold above); and a not-ready pane is passed
      // only when it reads positively BUSY. Any other not-ready pane (a feedback modal, a
      // parked input, an unknown surface) takes the ordinary not-ready branch below, with
      // its modal clearing, janitor and stuck alert, exactly like an ordinary row.
      // Card 795d1f48 (a): an authenticated urgent row takes the same path (isUrgentDelivery),
      // with the same pane checks.
      const isStop = isUrgentDelivery(msg, MAIN_AGENT_ID)
      const busyAction = busyRowAction(busyThisTick.get(msg.to_agent), msg, ageMs, worksourceServing, JANITOR_PARKED_MIN_AGE_MS, MAIN_AGENT_ID)
      if (busyAction !== 'check') {
        const memo = busyThisTick.get(msg.to_agent)!
        if (busyAction === 'janitor') {
          memo.janitorTried = true
          janitorTriedThisTick.add(msg.to_agent)
          if (await clearStaleParkedInput(session, host)) {
            busyThisTick.delete(msg.to_agent)
            routerLoggedMisses.delete(msg.id)
            continue // input cleared; deliver on the next tick
          }
        }
        if (!routerLoggedMisses.has(msg.id)) {
          logger.warn({ id: msg.id, to: msg.to_agent, session }, 'Agent message target session busy, will retry')
          routerLoggedMisses.add(msg.id)
        }
        continue
      }
      // Card 3b00596e (review R1): a full check decides this recipient afresh. Only its final
      // "busy, will retry" re-memoizes it; the janitor history is kept in janitorTriedThisTick.
      busyThisTick.delete(msg.to_agent)
      const paneNotReady = !worksourceServing && !(await isSessionReadyForPrompt(session, host))
      // UNBLOCKS925: the one named case besides STOP/urgent that may reach a busy pane: a row the main agent
      // flagged affects_current_work = 'unblocks'. It takes the urgent path below (same pane-hold check, same
      // last look before the first key), but sends a SHORT notice instead of the full text.
      const unblockPass = !isStop && shouldInterruptForUnblock(msg, !paneNotReady, MAIN_AGENT_ID)
      const urgentLabel = isStopMessage(msg, MAIN_AGENT_ID) ? 'STOP' : unblockPass ? 'UNBLOCK' : 'URGENT'
      let stopPassesBusyPane = false
      if ((isStop || unblockPass) && !worksourceServing) {
        const stopPane = capturePane(session, host)
        const hold = detectUrgentPaneHold(stopPane)
        if (hold) {
          if (!routerLoggedMisses.has(msg.id)) {
            logger.warn({ id: msg.id, to: msg.to_agent, session, hold: hold.kind, urgent: msg.urgent === 1 }, 'message-router: urgent or STOP row held, the pane is asking something; nothing typed')
            routerLoggedMisses.add(msg.id)
          }
          noticeUrgentHold(msg, session, hold, urgentLabel, now)
          continue
        }
        stopPassesBusyPane = paneNotReady && stopPane != null && detectPaneState(stopPane) === 'busy'
      }
      if (paneNotReady && !stopPassesBusyPane) {
        // A self-drafted feedback modal ("Bug report drafted ... 0 to dismiss")
        // holds the pane in a not-ready state, and the pre-flight dismissal in
        // sendPromptToSession never runs because this gate short-circuits
        // first. Measured twice on 2026-08-31 on agent-samu: 10 minutes
        // not-ready, 10 queued messages, the second time AFTER the pre-flight
        // dismissal had shipped -- the fix was in the wrong place for this
        // path. Clear it here and re-read readiness ONCE; only a still-held
        // pane falls through to the stuck bookkeeping below.
        if (await clearFeedbackModalAndRecheck(session, host)) {
          agentStuckSince.delete(msg.to_agent)
          routerLoggedMisses.delete(msg.id)
          continue // cleared; deliver on the next tick
        }
        // ---- session-stuck detection (card 2922e380 thread a) ----
        // Track how long this session has been continuously not-ready.
        const stuckStart = agentStuckSince.get(msg.to_agent)
        if (!stuckStart) {
          agentStuckSince.set(msg.to_agent, now)
        } else if (now - stuckStart > STUCK_ESCALATE_MS) {
          // Past the normal threshold -- now, and only now, read the pane. A
          // session mid-turn is not-ready for the same reason a wedged one is,
          // so the queue side alone cannot tell them apart; the pane can.
          // Capturing here (rather than every tick) keeps the healthy path at
          // zero extra tmux calls.
          const stuckMs = now - stuckStart
          const pane = capturePane(session, host)
          const paneState = pane != null ? detectPaneState(pane) : null
          // ROUTERSTUCK1012: the transcript is read only where today's rule
          // would escalate a busy pane, so the healthy path costs nothing.
          const lastProgressAt = paneState === 'busy' && stuckMs > BUSY_STUCK_ESCALATE_MS
            ? await agentTranscriptProgressAt(msg.to_agent, host, now)
            : null
          if (shouldEscalateStuckSession(paneState, stuckMs, lastProgressAt, now)) {
            // Session has been continuously stuck past the escalation threshold.
            // Log at warn level so monitoring/revival tooling can act — the
            // stuck-input-watcher and channel-monitor pick these patterns up.
            const pendingMsgCount = pending.filter(m => m.to_agent === msg.to_agent).length
            logger.warn({
              to: msg.to_agent, session,
              stuckDurationMs: stuckMs,
              pendingMsgCount,
              paneState,
              lastProgressAgoMs: lastProgressAt != null ? now - lastProgressAt : null,
            }, 'message-router: session STUCK — continuously not-ready past escalation threshold')
            // Card 0a641b52: a log line nobody reads is not an alert. Surface the
            // stall to the main agent's inbox so it can run the delivery-stall
            // diagnosis (pane state, full context, restart). The escalation-window
            // reset below doubles as the notification cooldown.
            // The pane is already in hand; ask it whether the "stall" is in
            // fact an unanswered permission prompt, so the alert can say what
            // the reader has to DO (answer it) instead of what would destroy
            // the work (restart it).
            const awaitingPermission = pane != null && detectsPermissionDialog(pane)
            const permissionAsk = awaitingPermission && pane != null ? permissionPromptSummary(pane) : null
            // Card 41a0c3a3: a plan usage limit gets its own sentence (the reset
            // time, "not a restart") and ONE alert per wall instead of one per
            // escalation window.
            const quotaWall = pane != null ? detectQuotaWall(pane) : null
            // A background wait loop on a task that has already
            // finished (measured: 37 min, two messages held until a hand kill)
            // is stopped here, by pid, and the main agent gets one line instead
            // of the [session-stuck] alert. Delivery is retried on the next tick.
            if (mayReapOrphanLoops(host, paneState, awaitingPermission, quotaWall)) {
              const reaped = reapOrphanPollLoops(session)
              if (reaped.length > 0) {
                logger.warn({
                  to: msg.to_agent, session, stuckDurationMs: stuckMs, pendingMsgCount, paneState,
                  loops: reaped.map(r => ({ pid: r.pid, elapsedSec: r.elapsedSec, quietSec: r.quietSec, signalled: r.signalled, error: r.error ?? null })),
                }, 'message-router: orphan wait loop on a finished task found in a stuck session')
                notifyOrchestratorOfOrphanLoop(msg.to_agent, session, stuckMs, pendingMsgCount, reaped)
                if (reaped.some(r => r.signalled)) {
                  agentStuckSince.delete(msg.to_agent)
                  routerLoggedMisses.delete(msg.id)
                  continue
                }
              }
            }
            const wallStep = quotaWallEscalation(quotaWall, awaitingPermission, paneState, agentQuotaWallAlerted.get(msg.to_agent), now)
            if (wallStep.kind === 'silent') {
              logger.info({
                to: msg.to_agent, session, stuckDurationMs: stuckMs, resetsAt: quotaWall?.resetsAt ?? null,
              }, 'message-router: session at the plan usage limit -- this wall was already alerted, staying quiet')
            } else {
              if (wallStep.kind === 'alert') agentQuotaWallAlerted.set(msg.to_agent, { key: wallStep.key, at: now })
              notifyOrchestratorOfStuckSession(msg.to_agent, session, stuckMs, pendingMsgCount, paneState, awaitingPermission, permissionAsk, wallStep.kind === 'alert' ? quotaWall : null, lastProgressAt != null ? now - lastProgressAt : null, pane != null && footerWordsOffAnchor(pane))
            }
            // Reset timer so we don't spam every tick; re-escalate after another window.
            agentStuckSince.set(msg.to_agent, now)
          } else {
            // Busy pane before the long watchdog: working, not wedged. The timer
            // is deliberately NOT reset -- it has to keep running so a turn that
            // never ends still reaches BUSY_STUCK_ESCALATE_MS.
            logger.debug({
              to: msg.to_agent, session, stuckDurationMs: stuckMs, paneState,
              lastProgressAgoMs: lastProgressAt != null ? now - lastProgressAt : null,
            }, 'message-router: not-ready but pane is busy — deferring stuck escalation')
          }
        }
        // Stale-parked-input janitor: a non-submitted line stuck in the input
        // box (e.g. a weak local model that typed its heartbeat reply into the
        // box instead of ending the turn) keeps isSessionReadyForPrompt false
        // forever, so this message -- and every later one -- strands as pending
        // and the channel silently wedges. Once a message has waited long enough,
        // clear a STABLE parked input so delivery resumes next tick. clearStale
        // ParkedInput only fires on the idle 'typing' state with text unchanged
        // across a settle, so it never clobbers a session that is actually
        // processing or input a human/agent is mid-typing.
        if (ageMs > JANITOR_PARKED_MIN_AGE_MS && await clearStaleParkedInput(session, host)) {
          routerLoggedMisses.delete(msg.id)
          continue // input cleared; deliver on the next tick
        }
        if (!routerLoggedMisses.has(msg.id)) {
          logger.warn({ id: msg.id, to: msg.to_agent, session }, 'Agent message target session busy, will retry')
          routerLoggedMisses.add(msg.id)
        }
        const janitorTried = janitorTriedThisTick.has(msg.to_agent) || ageMs > JANITOR_PARKED_MIN_AGE_MS
        if (janitorTried) janitorTriedThisTick.add(msg.to_agent)
        busyThisTick.set(msg.to_agent, { janitorTried })
        continue
      }

      // Session is ready — clear stuck tracking. A STOP that passed a not-ready pane leaves the
      // stuck clock running: the pane is still not ready, and clearing it delayed the
      // [session-stuck] alert by a window per STOP (71263d15 (C), S5).
      if (!paneNotReady) agentStuckSince.delete(msg.to_agent)

      // Classify (channel-inbound / trusted-peer / untrusted) + reject an empty
      // from_agent -- SINGLE SOURCE in agent-message-wrap so the router and the
      // main-agent pull endpoint frame messages identically (no security drift).
      // Trace context (card def5a189): stamp if not yet set. channel-inbound
      // messages (user → agent) are excluded -- only inter-agent spans.
      const cls = classifyAgentMessage(msg)
      if (!cls) {
        logger.warn({ id: msg.id, rawFrom: msg.from_agent }, 'Agent message rejected: from_agent empty after sanitize')
        if (!markMessageFailed(msg.id, 'Invalid or empty from_agent')) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        routerLoggedMisses.delete(msg.id)
        continue
      }
      const { category, safeFrom: safeFromAgent } = cls
      const isChannelInbound = category === 'channel-inbound'
      const trusted = category === 'trusted-peer'

      // Stamp trace context onto inter-agent messages (not channel-inbound).
      // Uses the in-memory deliveredTraceCtx to inherit from the last delivered
      // message's span -- this is the middleware propagation (no agent-side protocol).
      let traceCtx: { trace_id: string; span_id: string } | null = null
      if (!isChannelInbound) {
        const effective = msg.trace_id && msg.span_id
          ? { trace_id: msg.trace_id, span_id: msg.span_id }
          : stampTraceOnMessage(msg, now)
        traceCtx = effective
      }

      // Voice auto-mode: if this is a channel-inbound voice message, run STT
      // and update the last-inbound-modality flag. The decision (STT or not)
      // lives HERE so both the inbound transcript injection and the modality
      // flag are set in one place, with full knowledge of agent-id + chat-id.
      let deliveryContent = msg.content
      if (isChannelInbound) {
        const voiceFileId = extractVoiceFileId(msg.content)
        const chatId = extractChatId(msg.content)
        if (voiceFileId && chatId) {
          // Always record modality so auto-mode TTS can fire on reply.
          setLastInboundModality(msg.to_agent, chatId, 'voice')
          // Inbound STT runs when the agent speaks back (responseMode voice/auto,
          // the historical path) or when transcription was switched on
          // explicitly (per-agent voice.transcribeInbound, or the install-wide
          // VOICE_TRANSCRIBE_INBOUND default). Off by default for text-mode
          // agents, so an existing install does not start running
          // faster-whisper on every inbound voice note after an update.
          if (shouldTranscribeInboundVoice(readAgentVoiceConfig(msg.to_agent), VOICE_TRANSCRIBE_INBOUND)) {
            // Attempt STT; on failure fall through to raw voice block.
            const transcript = await callVoiceSTT(voiceFileId, msg.to_agent)
            if (transcript) {
              deliveryContent = injectTranscript(msg.content, transcript)
              logger.info({ id: msg.id, agent: msg.to_agent }, 'message-router: voice STT applied')
              // TTS directive is injected by the UserPromptSubmit hook (voice-reply-directive.py)
              // which fires on every delivery path, not just coordinator-relay.
            } else {
              logger.warn({ id: msg.id, agent: msg.to_agent }, 'message-router: STT failed, delivering raw voice block')
            }
          }
        } else if (chatId) {
          // Text message: record modality so a previous voice flag is cleared.
          setLastInboundModality(msg.to_agent, chatId, 'text')
        }
      }

      try {
        // RE-READ before sending. The work set of this tick is a SNAPSHOT taken
        // at the top (getPendingMessages into an array), and everything below
        // has been working from that copy: session lookups, the readiness gate,
        // voice STT -- which the re-entrancy guard notes can hold a tick for up
        // to 65 seconds on its own. With up to MAX_MESSAGES_PER_TICK rows sent
        // serially, the gap between reading a row and sending it is the length
        // of the tick, not an instant.
        //
        // Anything that closed the row in that gap is invisible to the snapshot:
        // a sender withdrawing its own queued message, an operator fixing a row,
        // a concurrent path closing it. The message goes out regardless, which
        // is the one outcome nobody asked for -- the row already says it should
        // not be delivered.
        //
        // One indexed lookup of one column, placed as late as possible (after
        // STT, immediately before the send) so the blind window it leaves is as
        // small as the code allows. A row that is no longer 'pending' -- or no
        // longer there at all -- is skipped and NOT re-closed: it already has a
        // terminal state and, usually, a reason; overwriting that would erase
        // who closed it and why.
        const liveStatus = getMessageStatus(msg.id)
        if (liveStatus !== 'pending') {
          logger.info(
            { id: msg.id, from: msg.from_agent, to: msg.to_agent, liveStatus },
            'message-router: row is no longer pending at send time, skipping delivery',
          )
          continue
        }
        // The hold, re-read for the same reason: the one taken at the top of the
        // tick is a snapshot, and the guard can start a restart sequence while this
        // tick awaits (readiness probes, STT). Nothing awaits between here and the
        // send, so a hold set mid-tick is honoured before anything is pasted. The
        // row stays pending; it is not a failure. A STOP or urgent row is exempt,
        // as at the top of the tick.
        const lateHold = isStop ? null : deliveryHoldFor(msg.to_agent, Date.now())
        if (lateHold) {
          // Same once-per-hold log as the top of the tick; the release is logged there.
          if (!heldAgentsLogged.has(msg.to_agent)) {
            heldAgentsLogged.add(msg.to_agent)
            logger.info({ agent: msg.to_agent, phase: lateHold.phase, untilMs: lateHold.untilMs }, 'message-router: delivery held -- context-guard restart started during this tick, rows stay pending for the fresh session')
          }
          continue
        }
        // channel-inbound carries the STT-applied deliveryContent; the agent
        // wrap (trusted/untrusted) carries the raw content. Single-source frame.
        // msgId passed so receiving agents can write back via PUT /api/messages/:id.
        const content = isChannelInbound ? deliveryContent : unblockPass ? buildUnblockInterruptContent(msg.content, msg.id) : msg.content
        // Freshness/supersession signal: only meaningful for inter-agent
        // messages (channel-inbound are user messages with no sender-supersede
        // concept). Skip the DB count for channel-inbound to avoid needless work.
        // REPLAYNOENVELOPE1114: a row put back by requeueDeliveredOpenForAgent says it is a redelivery.
        // INBOXREQUEUENOTE1208: an owner-voice row carries only that flag, for OWNER_REDELIVERY_NOTE.
        const freshness = isChannelInbound
          ? { redelivered: msg.redelivered_at != null }
          : { ageMs, newerFromSameSender: countNewerMessagesFromSameSender(msg.from_agent, msg.to_agent, msg.id), redelivered: msg.redelivered_at != null }
        const { prefix, wrapped } = wrapAgentMessageForDelivery(category, safeFromAgent, msg.from_agent, content, msg.id, msg.origin_note, freshness, { urgent: msg.urgent === 1 })
        // What the recipient inherits as trace context after this delivery:
        // the head's, unless a multi-envelope batch below ends on a later row.
        let traceCtxToRecord: { trace_id: string; span_id: string } | null = traceCtx
        // Set only on the keyboard (tmux) path: when the keys started going out,
        // and which batch mates rode along with the head row.
        let turnCheckSentAt: number | null = null
        const turnCheckIds: number[] = []
        // Inline preamble so a fresh session (post hard-restart) doesn't miss
        // the context that explains the tag semantics.
        if (usesWorksource) {
          // Hand it to the queue instead of the keyboard. The reader turns the
          // file into a real turn and takes an acknowledgment back.
          //
          // WHAT 'delivered' MEANS HERE, stated plainly because it is weaker
          // than it sounds and stronger than what it replaces: it means the item
          // is durably queued, NOT that the agent has processed it. That is a
          // strict improvement on the tmux path, where 'delivered' has always
          // meant "we pressed some keys at a pane" -- which is exactly the claim
          // that turned out to be false on the two cortex-router wedges. An item
          // the agent never acknowledges is re-offered by the reader after its
          // ack timeout, so a lost hand-off self-heals; the DB row does not have
          // to model that.
          //
          // enqueue returns false when the id is already in pending/active/done.
          // That is not an error: a tick that could not confirm its own write
          // retries, and re-queueing would hand the agent the same work twice.
          const itemId = worksourceItemId(msg.id)
          const queued = enqueueWorksourceItem(msg.to_agent, itemId, prefix + wrapped, {
            from: safeFromAgent,
            category,
            message_id: msg.id,
            ...(traceCtx ?? {}),
          })
          logger.info({ id: msg.id, to: msg.to_agent, itemId, queued }, queued
            ? 'message-router: queued to worksource'
            : 'message-router: worksource item already present, not re-queued')
        } else {
          turnCheckSentAt = Date.now()
          // MULTI-ENVELOPE INJECTION (B1F38C8C): while the pane is free, take the
          // OTHER pending inter-agent rows for this same recipient from the
          // tick's snapshot and send them in this one injection, each with its
          // own envelope. Opt-in per recipient (ROUTER_BATCH_INJECT_AGENTS), so
          // it is measured on one agent before it is widened. Channel-inbound
          // rows (user messages, possibly voice/STT) stay on the serial path.
          // An unblock notice goes alone, like a STOP: its mates must keep waiting for an idle pane.
          const mates = unblockPass
            ? { items: [], rows: [], remaining: 0, lastTraceCtx: null }
            : collectBatchMates(pending, msg, now, agentSessionCache)
          if (mates.items.length > 0) {
            const text = composeBatchInjection([{ prefix, wrapped }, ...mates.items], mates.remaining)
            await sendPromptToSession(session, text, host)
            // The head row is marked delivered by the shared code below; the
            // mates are marked here and skipped by the loop via
            // batchedMsgIdsThisTick, exactly like the reconnect batch.
            for (const mate of mates.rows) {
              if (!markMessageDelivered(mate.id)) {
                logger.warn({ id: mate.id }, 'markMessageDelivered affected 0 rows (deleted concurrently?)')
              }
              batchedMsgIdsThisTick.add(mate.id)
              turnCheckIds.push(mate.id)
              routerInjectFailures.delete(mate.id)
              routerLoggedMisses.delete(mate.id)
              logger.info({ id: mate.id, from: mate.from_agent, to: mate.to_agent, batchHead: msg.id }, 'Agent message delivered (multi-envelope batch)')
            }
            // The recipient inherits the LAST message's trace, as it would after
            // a serial delivery of the same rows (each of which overwrote the
            // previous). Recorded via traceCtxToRecord so the shared line below
            // does not put the head's context back on top of it.
            if (mates.lastTraceCtx) traceCtxToRecord = mates.lastTraceCtx
            logger.info({ head: msg.id, to: msg.to_agent, batchSize: mates.items.length + 1, remaining: mates.remaining }, 'message-router: multi-envelope injection')
          } else {
            // STOP: no idle wait (the 12 s budget exists to find an idle gap, and a STOP
            // must not wait for one), but a last look at the pane inside the send lane,
            // right before the first key and again right before the submitting Enter (#2143):
            // a running turn can open a permission prompt between the check above and either
            // of them (urgentEmitRefusal).
            if (isStop || unblockPass) {
              const outcome = await sendPromptToSession(session, prefix + wrapped, host, { waitForIdle: false, emitGuard: urgentEmitRefusal })
              if (outcome === 'aborted-guard' || outcome === 'aborted-guard-typed') {
                const typed = outcome === 'aborted-guard-typed'
                const hold = detectUrgentPaneHold(capturePane(session, host))
                logger.warn({ id: msg.id, to: msg.to_agent, hold: hold?.kind ?? null, typed }, typed
                  ? 'message-router: urgent or STOP row typed but NOT submitted, the pane turned into a prompt before the Enter; the row stays pending'
                  : 'message-router: urgent or STOP row not typed, the pane turned into a prompt before the send; the row stays pending')
                if (hold) noticeUrgentHold(msg, session, hold, urgentLabel, now, typed)
                continue
              }
              logger.info({ id: msg.id, to: msg.to_agent, urgent: msg.urgent === 1, unblock: unblockPass }, 'message-router: urgent, STOP or unblock row sent without waiting for an idle pane')
            } else {
              await sendPromptToSession(session, prefix + wrapped, host)
            }
          }
        }
        if (!markMessageDelivered(msg.id)) {
          logger.warn({ id: msg.id }, 'markMessageDelivered affected 0 rows (deleted concurrently?)')
        }
        // ROUTERSAWTURN824: 'delivered' above means "keys were pressed". Look in
        // the recipient's transcript a grace period later and tell the main
        // agent if the prompt never arrived. Keyboard deliveries only (the
        // worksource path has its own ack), and only rows that carry an
        // envelope msg_id (channel-inbound has none to look for). Async and
        // fire-and-forget: it neither delays nor blocks this loop.
        if (turnCheckSentAt != null && !isChannelInbound) {
          scheduleDeliveryTurnCheck({ toAgent: msg.to_agent, msgIds: [msg.id, ...turnCheckIds], sentAtMs: turnCheckSentAt, host })
          scheduleDeliveryProgressCheck({ toAgent: msg.to_agent, msgIds: [msg.id, ...turnCheckIds], sentAtMs: turnCheckSentAt, host })
        }
        // Propagate trace context: the receiving agent inherits this trace_id
        // and span_id so its next outbound message continues the same chain.
        if (traceCtxToRecord) {
          deliveredTraceCtx.set(msg.to_agent, traceCtxToRecord)
        }
        routerInjectFailures.delete(msg.id)
        routerLoggedMisses.delete(msg.id)
        logger.info({ id: msg.id, from: msg.from_agent, to: msg.to_agent, category, traceId: traceCtx?.trace_id }, 'Agent message delivered')
      } catch (err) {
        // An inject throw is usually transient (pane un-ready at the instant of
        // send-keys). Retry across ticks instead of the old silent instant-fail;
        // only give up after MAX_INJECT_FAILURES consecutive throws, and then
        // surface the failure to the orchestrator so it is never silent.
        const failCount = (routerInjectFailures.get(msg.id) ?? 0) + 1
        routerInjectFailures.set(msg.id, failCount)
        if (!shouldGiveUpOnInject(failCount, MAX_INJECT_FAILURES)) {
          logger.warn({ err, id: msg.id, failCount }, 'Failed to inject agent message, will retry next tick')
          continue
        }
        logger.error({ err, id: msg.id, failCount }, 'Failed to inject agent message after retries, giving up')
        const closed = markMessageFailed(msg.id, `Failed to inject into tmux session after ${failCount} attempts`)
        if (!closed) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        notifyOrchestratorOfFailedHandoff(msg, `tmux inject failed ${failCount}x`)
        if (closed) notifySenderOfFailedHandoff(msg, `a címzett paneljébe írás ${failCount}-szer elbukott`)
        routerInjectFailures.delete(msg.id)
        routerLoggedMisses.delete(msg.id)
      }
      } catch (err) {
        logger.warn({ err, id: msg.id, to: msg.to_agent }, 'Agent message processing threw; marking failed so the queue cannot wedge')
        const closed = markMessageFailed(msg.id, `Delivery error: ${String(err).slice(0, 200)}`)
        if (!closed) {
          logger.warn({ id: msg.id }, 'markMessageFailed affected 0 rows (deleted concurrently?)')
        }
        // Card 71263d15 (A): this branch used to fail the row silently, telling nobody.
        if (closed) {
          notifyOrchestratorOfFailedHandoff(msg, `delivery error: ${String(err).slice(0, 200)}`)
          notifySenderOfFailedHandoff(msg, 'kézbesítési hiba a routerben')
        }
        routerLoggedMisses.delete(msg.id)
      }
    }

    // Independently of the inter-agent queue above: wake idle sub-agents whose
    // Telegram inbox (inbox-pending.jsonl) has stuck inbound messages the drain
    // hook cannot pull without a turn. No-op unless SUBAGENT_TELEGRAM_WAKE_ENABLED
    // (default off); when enabled it is cheap statSync-gated so an empty fleet
    // costs one stat per agent and no tmux I/O.
    void maybeWakeSubAgentsForTelegram(now)
}

// ---- multi-envelope batch mates (B1F38C8C) ---------------------------------
// From the tick's snapshot, the OTHER pending inter-agent rows addressed to
// the head row's recipient, in ascending id, up to the recipient's cap. Each
// mate is re-read for liveness (same rule as the head: a row that is no longer
// pending at send time is not sent), classified and wrapped with its own
// envelope, trace-stamped, and given its OWN freshness suffix computed now --
// so an older row whose newer sibling rides in the same batch is annotated.
// `remaining` is the recipient's REAL pending count beyond this batch, read
// from the DB at compose time -- NOT the snapshot's leftover. The snapshot is
// the tick window (selectTickWindow), capped at MAX_MESSAGES_PER_TICK rows across
// every recipient, so a recipient whose rows fit the batch cap inside the
// snapshot can still have more rows beyond it; a snapshot-local count
// would then say "nothing else waits" from a truncated view. Measured by the
// reviewer (#1415): the pending set exceeded 25 in 38 separate episodes over
// 30 days, peak 43, i.e. exactly in the congested moments this feature is
// for. The DB count includes every still-pending row for the recipient
// (channel-inbound ones too: they wait in the same queue and arrive serially),
// and excludes rows that are no longer pending, so a mate skipped by the
// liveness check below is not counted as waiting either.
function collectBatchMates(
  pending: AgentMessage[],
  head: AgentMessage,
  now: number,
  agentSessionCache: Map<string, {host: string | null, session: string, exists: boolean, worksource: boolean}>,
): { items: { prefix: string; wrapped: string }[]; rows: AgentMessage[]; remaining: number; lastTraceCtx: { trace_id: string; span_id: string } | null } {
  const empty = { items: [], rows: [], remaining: 0, lastTraceCtx: null }
  // Card 71263d15 (C): a STOP head goes alone. Its mates would ride past the readiness
  // gate into a busy pane with it, and ordinary rows must keep waiting for an idle one.
  // Card 795d1f48 (a): an urgent head too.
  if (isUrgentDelivery(head, MAIN_AGENT_ID)) return empty
  const cap = batchInjectCapFor(head.to_agent)
  if (cap < 2) return empty
  if (agentSessionCache.get(head.to_agent)?.worksource) return empty
  const items: { prefix: string; wrapped: string }[] = []
  const rows: AgentMessage[] = []
  let lastTraceCtx: { trace_id: string; span_id: string } | null = null
  const start = pending.indexOf(head) + 1
  for (let i = start; i < pending.length; i++) {
    const m = pending[i]
    if (m.to_agent !== head.to_agent) continue
    // After the head in the DELIVERY order only (card ad771121): a high head is newer than the normal
    // rows that follow it, so the old id comparison would have left them out of its batch.
    if (compareDeliveryOrder(m, head) <= 0) continue
    if (batchedMsgIdsThisTick.has(m.id)) continue
    const cls = classifyAgentMessage(m)
    // The owner's own messages (channel lanes, the desktop companion) are never folded into a peer batch.
    if (!cls || cls.category === 'channel-inbound' || cls.category === 'companion-inbound' || cls.category === 'gromzo-inbound' || cls.category === 'federated') continue
    if (items.length >= cap - 1) break
    if (getMessageStatus(m.id) !== 'pending') continue
    const effective = m.trace_id && m.span_id
      ? { trace_id: m.trace_id, span_id: m.span_id }
      : stampTraceOnMessage(m, now)
    const freshness = { ageMs: now - m.created_at * 1000, newerFromSameSender: countNewerMessagesFromSameSender(m.from_agent, m.to_agent, m.id), redelivered: m.redelivered_at != null }
    const { prefix, wrapped } = wrapAgentMessageForDelivery(cls.category, cls.safeFrom, m.from_agent, m.content, m.id, m.origin_note, freshness)
    items.push({ prefix, wrapped })
    rows.push(m)
    if (effective) lastTraceCtx = effective
  }
  if (items.length === 0) return empty
  // Real count, at compose time: everything still pending for this recipient
  // that is not in this injection. The head and the mates are still 'pending'
  // in the DB here (they are marked delivered only after the send succeeds).
  const inBatch = new Set<number>([head.id, ...rows.map((r) => r.id)])
  const remaining = getPendingMessages(head.to_agent).filter((r) => !inBatch.has(r.id)).length
  return { items, rows, remaining, lastTraceCtx }
}

// ---- voice helpers (message-router level) ----------------------------------

// Should the router transcribe an inbound voice note for this agent?
// - responseMode 'voice' / 'auto': always (unchanged historical behaviour --
//   an agent that answers with speech has to understand speech).
// - responseMode 'text': only when opted in. The per-agent
//   voice.transcribeInbound wins when set (true or false); otherwise the
//   install-wide default (VOICE_TRANSCRIBE_INBOUND, off unless configured).
export function shouldTranscribeInboundVoice(
  voiceCfg: Pick<AgentVoiceConfig, 'responseMode' | 'transcribeInbound'>,
  installDefault: boolean,
): boolean {
  if (voiceCfg.responseMode !== 'text') return true
  return voiceCfg.transcribeInbound ?? installDefault
}

// Extract attachment_file_id from a <channel ... attachment_kind="voice" attachment_file_id="..."> block.
function extractVoiceFileId(content: string): string | null {
  if (!content.includes('attachment_kind="voice"')) return null
  const m = content.match(/attachment_file_id="([^"]+)"/)
  return m ? m[1] : null
}

// Extract chat_id from a <channel chat_id="..."> block.
function extractChatId(content: string): string | null {
  const m = content.match(/chat_id="([^"]+)"/)
  return m ? m[1] : null
}

// Replace the voice attachment block with a transcript prefix.
// Removes attachment_kind and attachment_file_id attributes; prepends [Hang átirat]:.
function injectTranscript(content: string, transcript: string): string {
  // Strip the attachment attributes from the opening tag
  let result = content
    .replace(/\s*attachment_kind="voice"/, '')
    .replace(/\s*attachment_file_id="[^"]*"/, '')
  // Replace the body with the transcript unconditionally (handles empty, "(empty message)", and caption).
  // Replacer function avoids $1/$& special-pattern interpretation in the transcript string.
  result = result.replace(
    /(<channel[^>]*>)[\s\S]*?(<\/channel>)/,
    (_m, open: string, close: string) => `${open}\n[Hang átirat]: ${transcript}\n${close}`,
  )
  return result
}

// Transcribe an inbound voice message. Calls transcribeVoiceFile() DIRECTLY
// (in-process) instead of self-HTTP'ing to /api/voice/stt: the old fetch to
// the same process's dashboard (65s AbortSignal) ran on the tick and coupled
// delivery to the HTTP server -- under sustained voice traffic it progressively
// throttled the event loop (/api/agents 73ms -> 12s -> timeout). The whisper
// subprocess keeps its own 60s timeout inside transcribeVoiceFile, so this can
// never hang the tick beyond that. Returns the transcript, or null on failure.
async function callVoiceSTT(fileId: string, agentId: string): Promise<string | null> {
  try {
    const { existsSync } = await import('node:fs')
    const { join } = await import('node:path')

    // Resolve the agent's channel state_dir using the canonical helper so
    // sub-agents (whose .env lives under AGENTS_BASE_DIR) are found correctly.
    const resolvedDir = resolveAgentChannelStateDir(agentId, 'telegram')
    if (!existsSync(join(resolvedDir, '.env'))) return null

    const { transcribeVoiceFile } = await import('./routes/voice.js')
    return await transcribeVoiceFile(fileId, resolvedDir, readAgentVoiceConfig(agentId).sttLanguages)
  } catch (err) {
    logger.warn({ err }, 'message-router: callVoiceSTT error')
    return null
  }
}

