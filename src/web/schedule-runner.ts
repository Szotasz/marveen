import { join } from 'node:path'
import { checkTaskMcpRequirements } from './schedule-mcp-precheck.js'
import { collectHeartbeatMetricsBlock } from './heartbeat-metrics-inject.js'
import {
  sendHeartbeatDigestDirect,
  checkHeartbeatDigestGaps,
  HEARTBEAT_GAP_CHECK_INTERVAL_MS,
  type DirectDigestDeps,
  type GapGuardDeps,
} from './heartbeat-direct-digest.js'
import { verifyHeartbeatKanban, HEARTBEAT_KANBAN_WINDOW_SEC } from './heartbeat-kanban-verify.js'
import { existsSync, readFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isRepoShippedScript } from './precheck-trust.js'
import { preCheckScriptPath } from './precheck-path.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { logger } from '../logger.js'
import { agentTextLang } from './agent-text-lang.js'
import { decideDesktopGate, readDesktopLock, recordDesktopSkip } from './desktop-lock.js'
import {
  PROJECT_ROOT,
  MAIN_AGENT_ID,
  BOT_NAME,
  APP_TZ_INVALID,
  APP_TZ,
  CHANNEL_PROVIDER,
  TASK_STALL_TIMEOUT_MS,
} from '../config.js'
import { ownerAlertChatOverride, resolveOwnerChatId, configuredOwnerChatFor, normalizeChatId } from '../owner-chat.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { AGENT_NAME_RE } from '../config-registry.js'
import {
  appendTaskRun,
  markTaskRunFireError,
  getHeartbeatKanbanLive,
  hasHeartbeatDigestSince,
  hasAgentMessageStartingWith,
  markTaskRunCompleted,
  setTaskRunDelivery,
  getTaskRunStatus,
  reconcileOpenTaskRuns,
  getTaskRunMedianDurationMs,
  listPendingTaskRetries,
  getPendingTaskRetry,
  deletePendingTaskRetry,
  updatePendingTaskRetry,
  insertPendingTaskRetryIfNew,
  markPendingTaskRetryAlert,
  clearPendingTaskRetryAlert,
  markPendingTaskRetryOwnerAlert,
  clearPendingTaskRetryOwnerAlert,
  markScheduledTaskKanbanWaiting,
  createAgentMessage,
} from '../db.js'
import { toPendingRetryView, classifySendError, OWNER_ESCALATION_EXTRA_MS, type PendingRetryView } from '../pending-retries.js'
import {
  SCHEDULED_TASK_PREAMBLE,
  wrapScheduledTask,
  wrapScheduledTaskByReference,
} from '../prompt-safety.js'
import { writeScheduledRunSnapshot, isScheduledRunReference } from './scheduled-run-snapshot.js'
import { cronMinGapMs, cronPrevOccurrence, effectiveCronTz } from './cron.js'
import {
  listScheduledTasks,
  readScheduledTask,
  parseChannelProvider,
  SCHEDULED_TASKS_DIR,
  SCHEDULED_TASK_INLINE_MAX_CHARS,
  SCHEDULED_TASK_BODY_WARN_CHARS,
  MAX_SCHEDULED_TASK_PROMPT_LEN,
  isOnceRunSuccess,
  disableOnceTask,
  type ScheduledTask,
} from './scheduled-tasks-io.js'
import { rewriteRegisteredTask } from './schedule-registry-rewrite.js'
import {
  filterRegisteredTasks,
  backfillScheduledTaskRegistryOnce,
  verifyScheduledTask,
  describeVerdict,
  type RegistryVerdict,
} from './schedule-registry.js'
import { listAgentNames, readFileOr, readAgentRemoteHost, readAgentRemoteConfig, agentDir, readAgentWorksourceChannel, readAgentSenderRoleGatePolicy } from './agent-config.js'
import { enqueueWorksourceItem, worksourceItemStage, worksourcePendingHead, type WorksourceItemStage } from './worksource-queue.js'
import { resolveAgentConfigDirForRead } from './claude-plans.js'
import { readTranscriptMtimeAcrossConfigDirs, projectsDirFor } from './active-model.js'
import { codexSessionDirsFor, codexAgentRolloutMtime } from './codex-transcript-root.js'
import { classifyDelivery, readUserPromptsSince, runQuotaStateSince, sessionAuthFailedSince, type DeliveryVerdict, type ReceivedPrompt, type RunQuotaState } from './delivery-integrity.js'
import { paneTyped } from './pane-text.js'
import { mainConfigRoots } from './inbound-probe.js'
import { channelStateDir, getProvider, readChannelToken, readTeamsCreds, type ChannelProviderType } from '../channel-provider.js'
import { sendTeamsMessage } from '../teams-send.js'
import {
  agentSessionName,
  isAgentRunning,
  isSessionReadyForPrompt,
  sendPromptToSession,
  startAgentProcess,
  sessionExistsOnHost,
  capturePane,
  captureParkedInputView,
  readRemoteTranscriptMtime,
  sendEnterToSession,
  clearStaleParkedInput,
  resolveAgentProvider,
  clearFeedbackModalAndRecheck,
  saturationRefusesDispatch,
} from './agent-process.js'
import { isRestartInFlight } from './restart-lock.js'
import { mainRespawnHold } from './main-respawn-hold.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { findTelegramTopic, telegramTopicsEnabled } from './telegram-topics.js'
import { runCommandTask } from './command-task.js'
import { trackDetachedGroup } from './detached-groups.js'
import { decideQuotaAction, quotaBlindness, type QuotaSnapshot, type QuotaWorkClass } from '../quota-gate.js'
import { isAgentBudgetHeld } from './agent-budget-alerts.js'
import { readQuotaSnapshot } from '../quota-snapshot.js'
import { detectQuotaWall, detectsFeedbackDraftModal, detectsFirstRunGate, detectPaneState, overfullParkedInputTail, paneStateConsideringCodexGhost, type PaneState } from '../pane-state.js'
import { getInjectedPrompt, matchesInjectedPrompt, type InjectedPromptRecord } from './injected-prompt-registry.js'
import { withSessionSendLock } from './session-send-lock.js'
import { startSleepWakeDetector, systemSleptBetween } from './sleep-wake-detector.js'
import { decideUsageLimitGate, USAGE_LIMIT_PROBE_INTERVAL_MS, type UsageLimitEpisode } from '../usage-limit-gate.js'
import { whileNotFrozen } from './fleet-freeze.js'
import { GROMZO_OWNER_CHAT, GROMZO_OWNER_DELIVERY, GROMZO_OWNER_REPLY, LEGACY_DELIVERY_LINES, swapLegacyDeliveryLine } from './scheduled-delivery-gromzo.js'

// How many bare-Enter attempts the post-send resubmit tries before escalating
// to a clear + re-inject, and the hard cap after which it gives up.
const RESUBMIT_BARE_ENTER_ATTEMPTS = 2
const RESUBMIT_MAX_ATTEMPTS = 6
// TASKTAIL805: how many consecutive lane-busy skips a resubmit attempt
// tolerates before giving up. A skip means another delivery holds this pane's
// send lane; each skip re-waits 3s, so the cap bounds the timer chain at
// ~1 min of a persistently busy lane -- well past any real chunked delivery.
const RESUBMIT_LANE_BUSY_MAX_SKIPS = 20

// --- Post-fire timeout watchdog ---
// After a task/heartbeat injection, we track the target session to detect the
// case where the agent got stuck processing the injected prompt. This closes
// the gap in the pending_task_retries path: that path only fires when a NEW
// task tries to inject into a busy session; if no new task arrives, a stuck
// agent can sit undetected indefinitely.
//
// The design is a fire-and-monitor pattern rather than Promise.race: tmux
// injection is fire-and-forget (no callback when the agent finishes), so we
// poll the pane state on every scheduler tick instead.
//
// Grace period: the agent takes a few seconds to pick up the injected prompt.
// We skip checking until TASK_FIRE_GRACE_MS have elapsed to avoid a false
// clear before the agent even starts.
//
// Timeout: if the session is STILL busy TASK_FIRE_TIMEOUT_MS after injection,
// we send a one-shot Telegram alert. 'busy' is the specific signal -- 'unknown'
// and 'error' are handled by the context-guard / stuck-tool-call-watcher so we
// leave them alone here.
//
// Idle clear: if the pane returns to idle at any point, the task completed (or
// the session was restarted) and the entry is cleared.
//
// Maximum tracking age: entries that age past TASK_FIRE_MAX_TRACK_MS are
// evicted regardless, so a permanently stuck agent does not accumulate entries.
export const TASK_FIRE_GRACE_MS = 30_000
// Declared BEFORE TASK_FIRE_TIMEOUT_MS because that one now reads it (a later
// declaration would be a TDZ error at module load, not a type error).
const TASK_FIRE_MAX_TRACK_MS = 6 * 60 * 60_000
// 2026-09-01: raised from 5 minutes to 45. Five minutes measures "the session
// is still busy", not "the task is wedged", and those two are the same thing
// only when the agent does nothing else. In practice the owner talks to the
// agent mid-task, so a heartbeat that fired at 12:00 is still the in-flight
// entry at 12:40 while the session is busy with a conversation -- and every one
// of those produced a "possible hang" Telegram alert. The owner got four or
// five of them in a single morning (2026-09-01) and asked for it to stop,
// which is the correct reading: an alert that fires on normal work is noise,
// and noise is what makes a real hang invisible. 45 minutes still catches a
// genuinely wedged tool call well inside the 6-hour tracking window, and a
// task that legitimately needs longer sets stuckAfterMinutes.
// 2026-09-23: the 45 minutes above is now the DEFAULT rather than the only value --
// TASK_STALL_TIMEOUT_MS lets an install say so in .env, which survives updates where a
// patch to src/ does not. An install that sets nothing keeps behaving exactly as it did.
// Clamped to the eviction age on purpose. The per-task branch of
// resolveStuckTimeoutMs already clamps to maxMs, but the DEFAULT branch returns
// defaultMs untouched -- harmless while this was a fixed 300_000, a silent
// disable now that .env can set it. Above TASK_FIRE_MAX_TRACK_MS the entry is
// evicted before the timeout can ever elapse, so the alert would simply never
// fire and nothing would say so: the exact quiet-disable this file's comment
// above refuses to allow.
export const TASK_FIRE_TIMEOUT_MS = Math.min(TASK_STALL_TIMEOUT_MS, TASK_FIRE_MAX_TRACK_MS)

export interface TaskInflightEntry {
  taskName: string
  agentName: string
  session: string
  host: string | null
  injectedAt: number
  // Stage 1: inter-agent notice sent to the main agent (was, until this
  // change, a direct channel alert).
  alerted: boolean
  // Stage 2: direct-to-owner channel escalation, only after the main agent
  // has had OWNER_ESCALATION_EXTRA_MS since the stage-1 notice to react. In-memory
  // only, same as `alerted` -- does not survive a dashboard restart (an
  // accepted, pre-existing limitation of this map, not a new one).
  ownerAlerted: boolean
  // Evidence that the injected prompt was actually PICKED UP -- the pane was
  // observed 'busy' at some sweep, or the target session's transcript advanced
  // after injectedAt. Set by the sweep, never at injection time: a session that
  // swallows the keystrokes without starting a turn produces neither signal.
  // Without this the watchdog cannot tell "went busy, then finished" from
  // "never started at all", and treats both as success (see decideTaskTimeout).
  sawTurn: boolean
  // Where the target agent's transcripts live, captured at injection time so a
  // config edit mid-flight cannot move the evidence. Reused as the arguments to
  // readTranscriptMtimeAcrossConfigDirs on every sweep.
  //
  // A LIST, not a single root (2026-09-14): the main agent may run under the
  // shared ~/.claude or under an isolated CLAUDE_CONFIG_DIR, and guessing wrong
  // blinds the sawTurn probe completely. See the comment at the assignment.
  // `undefined` inside the list means the shared ~/.claude default.
  workingDir: string
  configDirs: ReadonlyArray<string | undefined>
  // REMOTESAWTURN1022: for a remote (ssh) agent the transcript is on the remote
  // host, under this absolute workdir (the one the remote launcher cd's into).
  // The workingDir/configDirs fields point at a local path that has no transcript
  // for such an agent, so the sawTurn probe reads it over ssh instead. Captured
  // at injection time for the same reason as configDirs. Unset for a local agent.
  remoteWorkdir?: string
  // Per-task stuck threshold, resolved at injection time from the task config
  // (see resolveStuckTimeoutMs). Captured on the entry rather than looked up
  // during the sweep so an edit to the schedule mid-run cannot move the
  // goalposts under an already-running injection.
  timeoutMs: number
  // task_runs row id of the dispatch that opened this entry, so the sweep can
  // close the SAME row it started. null only if the insert failed (non-fatal by
  // design -- bookkeeping must never block a task from running).
  runId: number | null
  // Task type, captured at injection time for the same reason as timeoutMs.
  // Read by sendTaskTimeoutAlert to keep self-healing heartbeats out of the
  // operator's Telegram (see the guard there).
  taskType: string | undefined
  // True while attemptFireTask's detached post-send resubmit chain is still
  // working on this injection (probing for a parked prompt, re-pressing Enter,
  // clearing a [Pasted text] placeholder and re-typing). While it runs, an idle
  // pane with no turn yet is that chain's business, not a loss: calling 'lost'
  // here re-queued a second copy that was typed on top of the first one's
  // re-send (SCHEDLOST915: kanban-audit 2026-09-15, delivered twice, the second
  // copy with spliced sentences).
  deliveryPending: boolean
  // The pre-check finding this prompt carries: a lost injection is queued again with it.
  finding?: string
  // True when this injection went through the agent's worksource queue, not the
  // keyboard. The queue's reader owns the delivery from there (it re-offers
  // anything the agent does not acknowledge), so the sweep can never call it
  // 'lost' -- see decideTaskTimeout.
  viaWorksource?: boolean
  // The queued item's id, captured at enqueue time so the sweep can ask the
  // queue directory which stage the item is in (worksourceItemStage). Without
  // it the sweep could not tell "still in pending/, nobody picked it up" from
  // "handed over and being worked on" -- the difference between an alert and a
  // quiet hold. Absent on every entry that did not go through the queue,
  // including the already-queued branch of queueScheduledToWorksource (it
  // registers no entry at all).
  worksourceItemId?: string
  // The sweep time at which this entry's queued item was first seen in pending/
  // in an unbroken run of sweeps; cleared when a sweep sees it in active/ or
  // done/. A single 'pending' sample is no signal (the reader re-offers an
  // unacknowledged item), so the watchdog measures how long the run has lasted
  // instead -- see isWorksourceItemStuckInPending.
  worksourcePendingSince?: number
  // The head of pending/ seen by the last sweep during the current pending
  // run; the next sweep checks whether that item has left pending/ (progress:
  // the reader consumed the head, so our item's wait is backlog, not neglect).
  worksourcePendingHead?: string
  // The sweep time at which the item was first seen in pending/ in its current
  // stay there; cleared with worksourcePendingSince, but never restarted by
  // queue progress. Only the alert texts read it ("N minutes in pending/"). A
  // stretch with an unreadable stage (null) keeps it, as it keeps
  // worksourcePendingSince: no signal either way.
  worksourcePendingEnteredAt?: number
  // Set once the sweep has pressed its single recovery Enter for a prompt parked
  // in an overfull input box, so a second 'lost' verdict on this entry takes the
  // ordinary lost path instead of Enter-looping.
  parkedEnterSent?: boolean
  // PROMPTCSONK923 delivery-integrity check. `sentText` is the exact one-line
  // byte stream sendPromptToSession typed, `typedAt` the moment typing began:
  // every prompt the session recorded from then on is compared with it (see
  // delivery-integrity.ts). Absent for a remote agent (its transcript is not
  // on this host). `deliveryVerdict` is set once a verdict is persisted, so
  // the transcript is not re-read on every sweep after that.
  sentText?: string
  typedAt?: number
  deliveryVerdict?: DeliveryVerdict
  // QUOTADONE1231: the run met an empty quota and the pane says Claude Code continues it by itself. The entry stays
  // open until it does; `injectedAt` moves along, so the wait counts neither as a hang nor towards the tracking age.
  quotaWaiting?: boolean
}

// How long a fired task may stay busy before the watchdog calls it stuck.
// TASK_FIRE_TIMEOUT_MS is the default; it is wrong for a task whose whole job
// is to think for a while, and for one the owner interrupts with a conversation. The
// nightly analysis run tripped it at 02:12 on 2026-07-30 while working
// normally and finished fine six minutes later: a false "possible hang" alert
// on a task doing exactly what it was written to do. Per-task override:
//
//   stuckAfterMinutes unset / malformed -> TASK_FIRE_TIMEOUT_MS
//   positive                            -> that many minutes
//
// Clamped at both ends. Below one minute the alert would fire inside the
// normal startup noise; above TASK_FIRE_MAX_TRACK_MS the entry is evicted
// before the threshold could ever be reached, so a larger value would silently
// mean "never alert" -- exactly the kind of quiet disable this codebase keeps
// getting bitten by. An operator who truly wants no alert should say so in a
// way that is visible, not by writing a big number.
export function resolveStuckTimeoutMs(
  task: Pick<ScheduledTask, 'stuckAfterMinutes'>,
  defaultMs: number = TASK_FIRE_TIMEOUT_MS,
  maxMs: number = TASK_FIRE_MAX_TRACK_MS,
): number {
  const configured = task.stuckAfterMinutes
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) return defaultMs
  return Math.min(Math.max(configured * 60_000, 60_000), maxMs)
}

// Active task/heartbeat injections keyed by `${taskName}@${agentName}`.
const taskInflightMap = new Map<string, TaskInflightEntry>()

// How many times a single occurrence may be re-queued after a 'lost' verdict.
// Before this cap the loop was unbounded: 'lost' drops the scheduleLastRun
// stamp and enqueues a retry; the retry fires, attemptFireTask registers a
// FRESH in-flight entry with sawTurn:false, and a second blind sweep can call
// 'lost' on that one too, with nothing counting how many times this has
// already happened. Confirmed live 2026-09-12 on the main channels agent
// (main-agent sawTurn probe blind, see #1329): a heartbeat that genuinely finished between
// two sweeps re-delivered itself indefinitely, every ~30s. One retry is kept
// (a single sweep can still land inside the grace window by bad luck even
// with correct evidence); a second 'lost' on the SAME occurrence means either
// the evidence is still bad or the session is genuinely swallowing the
// prompt, and either way a third injection only compounds the damage
// (duplicate memory writes, duplicate skill patches -- see
// scheduled-tasks/memoria-heartbeat/SKILL.md's own warning about this). In-
// memory only, same lifetime as taskInflightMap: a fired occurrence deletes
// its retry row, so there is no DB column this could live on instead.
export const MAX_LOST_REDELIVERIES = 1
const lostRedeliveryCounts = new Map<string, number>()

export type LostRedeliveryAction = 'retry' | 'giveup'

// Pure: given how many times this occurrence has already been declared
// 'lost' (BEFORE this one), decide whether the sweep may queue another retry
// or must give up instead. Exported so the cap is unit-tested without
// tmux/DB mocks, the same way decideTaskTimeout and decideCatchUp are.
export function decideLostRedeliveryAction(
  priorAttempts: number,
  max: number = MAX_LOST_REDELIVERIES,
): LostRedeliveryAction {
  return priorAttempts >= max ? 'giveup' : 'retry'
}

// 'done'      -- the pane went idle after a turn was seen: the run FINISHED.
// 'abandoned' -- max tracking age reached; we stop watching without knowing.
// 'alert'     -- still busy past the threshold; one-shot operator alert.
// 'hold'      -- no conclusion this tick.
// 'lost'      -- the session took the keystrokes but never started a turn.
//
// 'done' and 'abandoned' were one value ('clear') until 2026-08-26. They are
// opposites -- one is success, the other is giving up -- and merging them meant
// the only moment the system KNEW a task had finished was spent deleting a map
// entry. Splitting them is what makes a completion recordable at all.
// 'escalate' -- stage 2: the main agent was already told and the session is
//                STILL busy after the extra owner window; alert the owner
//                directly. Added upstream after this branch forked, so the
//                rebase has to keep it alongside the done/abandoned split.
export type TaskTimeoutDecision = 'done' | 'abandoned' | 'alert' | 'escalate' | 'hold' | 'lost'

// Pure: decide what the watchdog should do for a single in-flight entry this
// tick. Exported so it can be unit-tested without tmux I/O.
//
// clear    -- remove the entry (task ran, i.e. idle with sawTurn evidence; or
//             entry too stale)
// alert    -- stage 1: one-shot inter-agent notice to the main agent (session
//             busy past timeout threshold)
// escalate -- stage 2: one-shot direct-to-owner channel alert, only once the
//             main agent has already been notified (alert fired) AND a
//             further OWNER_ESCALATION_EXTRA_MS has elapsed since injection
//             with the session still busy. Keyed off `injectedAt`, not off
//             the stage-1 send succeeding, so a failed stage-1 notice (e.g. a
//             DB hiccup) can never silently suppress the stage-2 escalation.
// lost     -- the injection never started a turn: re-deliver instead of
//             counting it as done (see below)
// hold     -- no action this tick
//
// THE 'lost' CASE (2026-08-23 incident). This function used to return 'clear'
// for ANY idle pane, on the reasoning "idle = the task completed". That is only
// true if the pane was ever NOT idle. A Claude Code session wedged at 100%
// context accepts the injected keystrokes and never starts a turn, so its pane
// reads idle before the injection, during it, and forever after -- the footer
// carries the normal idle chrome and the readiness probe upstream sees nothing
// wrong. Two heartbeats (memoria-heartbeat 12:00, webinar4me-inbox-check 13:00)
// were injected into exactly that state, recorded 'fired', stamped lastRun, and
// were cleared by this watchdog on the very next sweep as "completed". They
// never ran, nothing retried them, and no alert was raised: a silent loss with
// a success record on top of it.
//
// So idle only clears when there is positive evidence a turn happened
// (entry.sawTurn). Idle with no such evidence, once the grace window has
// passed, is a lost delivery. The grace window matters: it is what keeps a
// fast task that finishes between two sweeps from being misread as lost --
// its transcript will have advanced, which is what sawTurn records.
//
// Rationale for non-busy states returning 'hold' instead of 'clear':
//   - null (capture failed): no signal, conservative.
//   - 'unknown': session may be restarting -- other watchdogs handle it.
//   - 'error': thinking-block API error, channel-monitor owns that alert path.
//   - 'typing': post-send resubmit loop is already active.
// Clearing on these states would drop the entry before the 300s timeout can
// fire, producing false-negative coverage for genuinely stuck tasks.
//
// Known limitation, not addressed here: opts.ownerExtraMs added on top of a
// task configured with a stuckAfterMinutes already close to maxTrackMs can
// push the escalate threshold past maxTrackMs, in which case the entry is
// evicted ('clear') before escalate is ever reached. Accepted -- a task
// legitimately configured to run for hours AND stuck long enough to hit
// that ceiling is an extreme edge case outside this change's scope.
// PROMPTCSONK923: the delivery-integrity verdict to persist for an in-flight
// entry right now, or null (nothing to record yet). Reads every prompt the
// target session's transcripts recorded since typing began and compares it
// with what was typed (delivery-integrity.ts).
//
// 'tail-lost' is only returned when `final` (the entry is closing): the head
// of a split prompt is recorded BEFORE its tail, so a sweep that lands between
// the two would otherwise persist 'tail-lost' for what is really a 'split'.
// Every other verdict is final on first sight.
//
// The CLOSING look never leaves the question open (Marveen's #1506 review): in
// flight, "nothing of ours arrived" means "not yet"; at the close there is no
// "yet". It becomes 'not-arrived' when a transcript directory was readable,
// and 'unverifiable' when none was -- so a wholly lost prompt no longer sits
// as NULL next to a remote agent's never-checked row.
//
// `read` and `dirExists` are injectable so the decision is unit-tested
// without disk.
export function checkTaskDeliveryIntegrity(
  entry: Pick<TaskInflightEntry, 'sentText' | 'typedAt' | 'deliveryVerdict' | 'workingDir' | 'configDirs'>,
  final: boolean,
  read: (dirs: readonly string[], sinceMs: number) => ReadonlyArray<string | ReceivedPrompt> = readUserPromptsSince,
  dirExists: (dir: string) => boolean = existsSync,
): DeliveryVerdict | null {
  if (entry.sentText == null || entry.typedAt == null || entry.deliveryVerdict != null) return null
  const dirs = [...new Set(entry.configDirs.map((c) => projectsDirFor(entry.workingDir, c)))]
  let verdict: DeliveryVerdict | null
  try {
    verdict = classifyDelivery(entry.sentText, read(dirs, entry.typedAt))
  } catch {
    return final ? 'unverifiable' : null
  }
  if (verdict === 'tail-lost' && !final) return null
  if (verdict == null && final) return dirs.some((d) => dirExists(d)) ? 'not-arrived' : 'unverifiable'
  return verdict
}

// DOCKERUNAUTHRUN1118: did the session answer this run with nothing but "Not logged in"? Read from the same
// transcripts as the delivery verdict, from the moment typing began (sessionAuthFailedSince, delivery-integrity.ts).
// Only a typed local run has typedAt; a remote or worksource run gives no evidence here (false). An unreadable
// transcript is false as well: the run keeps the ending it had before this check existed. `read` is injectable
// so the decision is unit-tested without disk.
export function checkTaskAuthFailure(
  entry: Pick<TaskInflightEntry, 'typedAt' | 'workingDir' | 'configDirs'>,
  read: (dirs: readonly string[], sinceMs: number) => boolean = sessionAuthFailedSince,
): boolean {
  if (entry.typedAt == null) return false
  const dirs = [...new Set(entry.configDirs.map((c) => projectsDirFor(entry.workingDir, c)))]
  try {
    return read(dirs, entry.typedAt)
  } catch {
    return false
  }
}

// QUOTADONE1231: did this run end on a plan quota error, and had it worked before that (runQuotaStateSince)? Same
// evidence and same limits as checkTaskAuthFailure: a run without typedAt or an unreadable transcript gives null, and
// the run keeps its old ending.
export function checkTaskQuotaState(
  entry: Pick<TaskInflightEntry, 'typedAt' | 'workingDir' | 'configDirs'>,
  read: (dirs: readonly string[], sinceMs: number) => RunQuotaState | null = runQuotaStateSince,
): RunQuotaState | null {
  if (entry.typedAt == null) return null
  const dirs = [...new Set(entry.configDirs.map((c) => projectsDirFor(entry.workingDir, c)))]
  try {
    return read(dirs, entry.typedAt)
  } catch {
    return null
  }
}

// The retry-row reason of a run the quota refused. Such a row is tried at most once per USAGE_LIMIT_PROBE_INTERVAL_MS:
// the pre-injection gate knows the limit only by the banner's wording, and a wording it does not know would let the
// same task in again on every tick while the quota is empty. Read from the row, so it holds across a restart.
const QUOTA_RETRY_REASON = 'quota'

export function quotaRetryHeld(row: { last_reason: string | null; last_attempt: number }, now: number): boolean {
  return row.last_reason === QUOTA_RETRY_REASON && now - row.last_attempt < USAGE_LIMIT_PROBE_INTERVAL_MS
}

// SCHEDDONEB1127: the outcome a closing run is recorded with. A 'done' decision says the session took a turn
// and went idle; it says nothing about WHAT arrived. Unless the delivery is verified (the same bar as a once
// task's success, isOnceRunSuccess: 'intact' or 'intact-queued', or a remote or worksource-acknowledged run
// where no verdict can exist), the run is closed as 'done-unverified', not 'done': a damaged prompt
// ('spliced', 'tail-lost', 'paste-wrapped', ...) can still get a short reply that ends the turn. Duration
// statistics and the status summary count only 'done' as a success. 'abandoned' passes through unchanged.
export function closedRunOutcome(
  decision: 'done' | 'abandoned',
  deliveryVerdict: DeliveryVerdict | undefined,
  delivery: { remote: boolean; worksourceAcked: boolean },
): 'done' | 'done-unverified' | 'abandoned' {
  if (decision !== 'done') return decision
  return isOnceRunSuccess(decision, deliveryVerdict, delivery) ? 'done' : 'done-unverified'
}

// Card 7d2b49b4: a once task is switched off after its first SUCCESSFUL run (isOnceRunSuccess: the run
// closed 'done' and the transcript shows the prompt intact). The config is read fresh here, at the end of
// the run, so a once flag removed in the meantime is respected. Bookkeeping only, like the delivery verdict
// above it: never alters the sweep's decision, never throws into the sweep.
// `remote` is true when the run went to a remote agent (entry.host set): no delivery verdict can exist
// there, so a closed 'done' is the bar (see isOnceRunSuccess). The early return for a non-once task also
// keeps the "not verified intact" warning off ordinary tasks with a damaged delivery.
// `worksourceAcked` is true when the run went through the agent's worksource queue and the item reached done/
// (the agent's work_complete acknowledgement): that path takes no delivery verdict either.
// Exported for the behaviour tests (schedule-once.test.ts); the sweep is its only production caller.
export function settleOnceAfterRun(
  taskName: string,
  decision: string,
  deliveryVerdict: DeliveryVerdict | undefined,
  now: number,
  remote = false,
  worksourceAcked = false,
): void {
  try {
    if (!readScheduledTask(taskName)?.once) return
    if (!isOnceRunSuccess(decision, deliveryVerdict, { remote, worksourceAcked })) {
      logger.warn(
        { task: taskName, decision, delivery: deliveryVerdict ?? 'unchecked' },
        'Once-task ran but its delivery was not verified intact -- left enabled, so it stays visible',
      )
      return
    }
    if (rewriteRegisteredTask(taskName, 'server:once-disable', () => disableOnceTask(taskName, now))) {
      logger.info({ task: taskName, delivery: remote ? 'remote-unchecked' : worksourceAcked ? 'worksource-acknowledged' : deliveryVerdict }, 'Once-task switched off after its first successful run')
    }
  } catch (err) {
    logger.warn({ err, task: taskName }, 'Once-task could not be switched off -- left enabled')
  }
}

/**
 * REMOTESAWTURN1022: has the injected prompt started a turn? Called by the
 * post-fire sweep until the first yes. 'busy' is the direct observation;
 * otherwise the newest transcript write must be strictly later than the
 * injection. A local agent's transcript is read from this machine's disk, a
 * remote agent's (entry.host) over ssh from the host it runs on, because the
 * local workingDir/configDirs of a remote agent point at a path that never gets
 * a transcript. A remote entry without a remoteWorkdir, an unreachable host, or
 * an unreadable directory gives no evidence (never an ssh call without a
 * workdir, never a guess).
 *
 * CODEXEVID d72ba2bd: for an agent whose pane runs OpenAI Codex the Claude
 * transcript never moves, so the mtime probe alone called perfectly healthy
 * runs 'lost' and re-delivered them (measured 2026-11-15: 38 redeliveries in
 * one day, 58 since 11-14 -- every one a DUPLICATE task run). An optional
 * codexMtime reader now supplies the newest CODEX rollout mtime as a second,
 * local-only signal; the wiring at the call site resolves it from the pane's
 * CODEX_HOME. Still PURE: every reader is injected, null means no evidence.
 */
export function probeTurnEvidence(
  entry: Pick<TaskInflightEntry, 'injectedAt' | 'sawTurn' | 'host' | 'workingDir' | 'configDirs' | 'remoteWorkdir'>,
  paneState: PaneState | null,
  deps: {
    readLocal?: (workingDir: string, configDirs: ReadonlyArray<string | undefined>) => number | null
    readRemote?: (host: string, workdir: string) => number | null
    /** Newest Codex rollout mtime for the entry's agent (local agents only). */
    codexMtime?: () => number | null
  } = {},
): { sawTurn: boolean; mtimeSeen: number | null } {
  if (entry.sawTurn) return { sawTurn: true, mtimeSeen: null }
  if (paneState === 'busy') return { sawTurn: true, mtimeSeen: null }
  let mtimeSeen: number | null
  let codexSeen: number | null = null
  if (entry.host == null) {
    mtimeSeen = deps.readLocal
      ? deps.readLocal(entry.workingDir, entry.configDirs)
      : readTranscriptMtimeAcrossConfigDirs(entry.workingDir, entry.configDirs)
    // Codex evidence only for local hosts, same boundary as readLocal: a
    // remote agent's CODEX_HOME lives on the remote host, not here.
    codexSeen = deps.codexMtime != null ? deps.codexMtime() : null
  } else if (entry.remoteWorkdir && paneState != null) {
    // paneState null = the pane capture over ssh already failed (host
    // unreachable): the verdict is 'hold' anyway, so a second ssh (up to 3 s)
    // on every sweep for up to the whole tracking window would only block the sweep.
    mtimeSeen = (deps.readRemote ?? readRemoteTranscriptMtime)(entry.host, entry.remoteWorkdir)
  } else {
    mtimeSeen = null
  }
  return {
    sawTurn: (mtimeSeen != null && mtimeSeen > entry.injectedAt) || (codexSeen != null && codexSeen > entry.injectedAt),
    mtimeSeen,
  }
}

// True when a queued item's stay in pending/ has lasted long enough to MEAN
// something. The queue's reader (plugins/worksource/server.mjs) moves the head
// of pending/ to active/ on every poll and requeues an active/ item that went
// unacknowledged for 120 s, so a WORKING reader still shows an item in pending/
// for up to one poll (~3 s) -- a single 'pending' sample is not evidence that
// nobody is consuming the queue. Only a pending run that has spanned graceMs is,
// because that takes several polls coming and going without anyone taking the
// item. Written once, here, and used by BOTH decideTaskTimeout and the sweep's
// pendingReason, so the two can never drift apart on what "stuck" means.
export function isWorksourceItemStuckInPending(
  entry: { viaWorksource?: boolean; worksourcePendingSince?: number },
  worksourceStage: WorksourceItemStage | null | undefined,
  now: number,
  graceMs: number,
): boolean {
  return entry.viaWorksource === true && worksourceStage === 'pending'
    && entry.worksourcePendingSince != null && now - entry.worksourcePendingSince >= graceMs
}

export function decideTaskTimeout(
  entry: Pick<TaskInflightEntry, 'injectedAt' | 'alerted' | 'ownerAlerted' | 'sawTurn'> & {
    deliveryPending?: boolean
    viaWorksource?: boolean
    worksourcePendingSince?: number
  },
  paneState: PaneState | null,
  now: number,
  opts: { graceMs: number; timeoutMs: number; maxTrackMs: number; ownerExtraMs: number },
  worksourceStage?: WorksourceItemStage | null,
): TaskTimeoutDecision {
  const elapsed = now - entry.injectedAt
  if (elapsed >= opts.maxTrackMs) return 'abandoned'
  const stuckInPending = isWorksourceItemStuckInPending(entry, worksourceStage, now, opts.graceMs)
  if (paneState === 'idle') {
    // sawTurn is evidence about the SESSION, not about THIS queued item: the
    // agent can be mid-conversation with a human while its queue reader is
    // dead, in which case the item sits in pending/ and a turn says nothing
    // about it. Closing the entry as 'done' there is exactly the silent
    // pending/ sit the alert ladder exists to prevent, so an item still in
    // pending/ keeps the entry open regardless of the turn evidence.
    if (entry.sawTurn && !(entry.viaWorksource === true && worksourceStage === 'pending')) return 'done'
    // Idle, and nothing ever showed the prompt being picked up. Inside the
    // grace window that is just the normal pre-turn lag, so hold; past it the
    // delivery is gone.
    if (elapsed < opts.graceMs) return 'hold'
    // The post-send resubmit chain still owns this delivery (a parked prompt
    // or paste placeholder it is about to re-submit). Its own give-up path
    // queues the pending retry, so holding here cannot lose the task.
    if (entry.deliveryPending) return 'hold'
    // A worksource-queued item is in the same position for its whole life:
    // the queue's reader owns the hand-off and re-offers what the agent does
    // not acknowledge, so it is never 'lost'. "Held" must not mean "silent",
    // though: an item still in pending/ was never handed to the agent at all
    // -- no reader is consuming the queue -- and until this ladder existed it
    // sat there until maxTrackMs aged it out with nothing but an info log.
    // PENDING must PERSIST for graceMs across sweeps before it counts, because
    // a working reader moves an unacknowledged item back to pending/ for one
    // poll (requeueStale in server.mjs) -- so the ladder keys off
    // stuckInPending (the unbroken pending run the sweep stamps in
    // worksourcePendingSince) rather than off the stage alone, and both steps
    // of the ladder measure from the START of that stuck run, not from the
    // injection -- a run can begin long after it (the item was handed over,
    // requeued, and only then did the reader die) -- nor from timeoutMs (a
    // pane-busy threshold that says nothing about a queue nobody is reading).
    // Anything else keeps the plain hold: a
    // pending run younger than graceMs, 'active' (the reader did its job and
    // the agent owns the work), 'done' (acknowledged), and null (the queue
    // directory could not be read -- no signal, conservative).
    if (entry.viaWorksource) {
      if (stuckInPending) {
        if (!entry.alerted) return 'alert'
        if (!entry.ownerAlerted && now - (entry.worksourcePendingSince as number) >= opts.graceMs + opts.ownerExtraMs) return 'escalate'
        return 'hold'
      }
      return 'hold'
    }
    return 'lost'
  }
  // NOTE: no early `if (entry.alerted) return 'hold'` here -- that was
  // correct back when stage 1 was terminal (a single alert, nothing further
  // to decide), but with the stage-2 escalate path below it would silently
  // swallow every escalate opportunity for an already-alerted entry. The
  // alerted/ownerAlerted branching further down now owns that decision.
  if (elapsed < opts.graceMs) return 'hold'
  if (paneState !== 'busy') return 'hold'
  if (!entry.alerted) {
    if (elapsed >= opts.timeoutMs) return 'alert'
    return 'hold'
  }
  if (!entry.ownerAlerted && elapsed >= opts.timeoutMs + opts.ownerExtraMs) return 'escalate'
  return 'hold'
}

export type ResubmitAction = 'none' | 'enter' | 'reinject' | 'giveup'

// Decide what the post-send resubmit loop should do on a given attempt. Pure
// so the escalation ladder is unit-tested without tmux I/O.
//
// A scheduled prompt's closing Enter is occasionally swallowed by the Claude
// TUI in raw mode, leaving the prompt parked in the input box. A parked box
// reads 'typing' (not idle), so isSessionReadyForPrompt() stays false and
// EVERY subsequent scheduled task is deferred -- the session pins itself busy
// for hours on a single stranded prompt (observed 2026-07-01: 3223 deferrals
// and 0/96 heartbeats fired in 24h, while the b7bda8f region-scope fix only
// covered the spinner/busy path, not this typing/parked-input path). Bare
// Enter alone loses to a persistently swallowed Enter, so after
// RESUBMIT_BARE_ENTER_ATTEMPTS Enters we escalate to a real clear + re-inject
// of the prompt. Re-injecting is safe here: the scheduled prompt is locally
// authored (SKILL.md / bearer-gated editor), not the ghost-suggestion text
// that gates the MAIN plain-text re-inject path in stuck-input-watcher.
export function decideScheduledResubmitAction(
  attempt: number,
  stuck: boolean,
): ResubmitAction {
  if (!stuck) return 'none'
  if (attempt >= RESUBMIT_MAX_ATTEMPTS) return 'giveup'
  return attempt < RESUBMIT_BARE_ENTER_ATTEMPTS ? 'enter' : 'reinject'
}

// SCHEDDUP1: is OUR scheduled prompt actually parked in the input box? The
// previous inline check (`/❯\s+\S/.test(pane) && pane.includes(marker)`) was
// busy-blind and matched the marker ANYWHERE in the pane -- so a session that
// had already submitted the prompt and was ACTIVELY WORKING on it (marker
// visible in the transcript echo, anything on the input line) was judged
// stuck, and the recovery ladder pressed keystrokes into a working session
// (measured 2026-07-28 12:00: 20 s after injection, mid-WebSearch, task
// completed fine). Two narrowings, both invariants pinned by unit tests:
//   1. BUSY EXCLUSION: a busy pane is never stuck -- the prompt is running,
//      not parked. Same identify-before-act rule as the FABLEFALL1 guards.
//   2. MARKER IN THE INPUT REGION ONLY: the marker must sit at/after the LAST
//      prompt box (❯), i.e. be the parked text itself -- a marker in the
//      scrollback above is the running/finished case. This also makes the
//      ladder's bare Enter safe by construction: it can only ever submit OUR
//      OWN scheduled prompt, never an unrelated message that happened to park
//      (an unrelated parked message has no marker in the input region, so no
//      keystroke fires at all).
// SCHEDPARK814: how long a retry row must have been waiting before the
// stale-parked-input janitor is allowed to touch the target session.
//
// The post-send ladder above (decideScheduledResubmitAction) only covers the
// seconds right after OUR injection, and only when the marker is parked in the
// input region. It is blind to the other way a session pins itself busy: a
// FRAGMENT of an earlier prompt left in the box after that turn was interrupted
// (observed 2026-08-14 on a two-hourly mailbox heartbeat: 277 consecutive
// 'busy' retries over 69 minutes, cleared by hand with C-c/C-u and delivered on
// the next tick). No marker in the input region, no in-flight entry, so nothing
// in the runner ever looked. The message-router already runs exactly this janitor
// on its own queue (JANITOR_PARKED_MIN_AGE_MS, 45s); the schedule queue gets
// the same treatment on a longer fuse, because a deferred heartbeat is less
// urgent than a stranded message and an ordinary long turn must never be
// mistaken for a wedge.
//
// The safety lives in clearStaleParkedInput itself: it acts only on the idle
// 'typing' state, only when the dim-stripped text is unchanged across a settle,
// never on the main agent's box, and at most once per cooldown window per
// session. This threshold only decides WHEN the runner is allowed to ask.
export const SCHEDULE_JANITOR_PARKED_MIN_AGE_MS = 120_000

export function isScheduledPromptStuck(pane: string | null, marker: string): boolean {
  if (!pane || !pane.trim()) return false
  if (detectPaneState(pane) === 'busy') return false
  const idx = pane.lastIndexOf('❯')
  if (idx < 0) return false
  const inputRegion = pane.slice(idx)
  return /❯\s+\S/.test(inputRegion) && inputRegion.includes(marker)
}

// isScheduledPromptStuck's blind spot: a prompt taller than the pane. The ❯
// glyph and the marker scroll off the capture with the box's top, so the
// check above reads "not parked" while our prompt sits unsent (SCHEDLOST915,
// see overfullParkedInputTail). The visible tail must match what this process
// typed into the pane (injected-prompt registry) -- that match, not the shape,
// is what makes a recovery Enter safe: it can only submit our own text, never
// a human draft or someone else's message.
export function isOwnPromptParkedOverfull(pane: string | null, record: InjectedPromptRecord | null): boolean {
  if (!pane) return false
  return matchesInjectedPrompt(overfullParkedInputTail(pane), record)
}

// --- Schedule Runner ---
// Checks every minute if any scheduled task is due and injects the prompt
// into the agent's tmux session.
//
// Tasks that matched their cron but found the target session busy are
// persisted in the `pending_task_retries` DB table and retried on every
// subsequent 60s tick until the session frees up or the operator cancels
// them from the UI. The previous design kept them in an in-memory Map
// and abandoned them after an hour -- which silently dropped business-
// critical schedules. The new policy never abandons; once the age
// crosses ALERT_THRESHOLD_MS the alerting layer stamps alert_sent_at
// before each Telegram send and clears the stamp on delivery failure,
// giving exactly-one stamp per attempt and at-least-once delivery until
// success. See sendPendingRetryAlert below.

// When a task fires we record its time here so the catch-up window (30 min on
// the first tick after a restart) does not re-run it. This map is in-memory, so
// a dashboard restart that lands inside a task's catch-up window used to re-fire
// an already-run task (observed: a restart re-sent a second vmd-report). Persist
// it to disk and reload on startup so the skip-check survives restarts.
const SCHEDULE_LAST_RUN_PATH = join(PROJECT_ROOT, 'store', 'schedule-last-run.json')
const scheduleLastRun: Map<string, number> = new Map()

function loadScheduleLastRun(): void {
  try {
    const raw = JSON.parse(readFileSync(SCHEDULE_LAST_RUN_PATH, 'utf-8'))
    if (raw && typeof raw === 'object') {
      for (const [name, ts] of Object.entries(raw)) {
        if (typeof ts === 'number' && Number.isFinite(ts)) scheduleLastRun.set(name, ts)
      }
    }
  } catch { /* no file yet / unreadable -- start empty */ }
}

function persistScheduleLastRun(): void {
  try {
    atomicWriteFileSync(SCHEDULE_LAST_RUN_PATH, JSON.stringify(Object.fromEntries(scheduleLastRun), null, 2))
  } catch (err) {
    logger.warn({ err }, 'schedule-runner: failed to persist last-run map')
  }
}

// --- SCHEDPROMPTREF917: size-guard ---
//
// A scheduled task's SKILL.md body grows unboundedly over time (every
// lesson learned lands in its "Buktatók" section, spec 1.2) -- the
// reference-based delivery below closes the CORRUPTION risk that growth used
// to carry, but the growth itself is still worth surfacing: a bigger body
// costs more tokens per fire and is a proxy for "this task's SKILL.md wants
// splitting". Two tiers, both same-day-deduped per task (spec 3.5):
//   WARN  (SCHEDULED_TASK_BODY_WARN_CHARS)  -> logger.warn + inter-agent notice
//   ALERT (MAX_SCHEDULED_TASK_PROMPT_LEN)   -> logger.warn + a second, louder
//                                              inter-agent notice
// Both go to the main agent only. The size of a SKILL.md is internal
// housekeeping; the owner channel is reserved for customer- or
// money-impacting alerts, so the size guard never sends there.
// Delivery itself is UNAFFECTED by either tier -- the task still fires.
export type SizeGuardLevel = 'none' | 'warn' | 'alert'

export function sizeGuardLevel(
  bodyChars: number,
  warnChars: number = SCHEDULED_TASK_BODY_WARN_CHARS,
  alertChars: number = MAX_SCHEDULED_TASK_PROMPT_LEN,
): SizeGuardLevel {
  if (bodyChars >= alertChars) return 'alert'
  if (bodyChars >= warnChars) return 'warn'
  return 'none'
}

// Whether the task body is large enough that tmux delivery must go through
// the fire-time snapshot + reference path instead of inline (spec 3.3).
export function shouldSnapshotTaskBody(
  bodyChars: number,
  inlineMaxChars: number = SCHEDULED_TASK_INLINE_MAX_CHARS,
): boolean {
  return bodyChars > inlineMaxChars
}

export interface ScheduledTaskBlockDeps {
  writeSnapshot: typeof writeScheduledRunSnapshot
  isValidReference: (filePath: string) => boolean
}

const DEFAULT_TASK_BLOCK_DEPS: ScheduledTaskBlockDeps = {
  writeSnapshot: writeScheduledRunSnapshot,
  isValidReference: (filePath) => isScheduledRunReference(filePath),
}

// Build the <scheduled-task> block for one fire: inline, or a reference to a
// fire-time snapshot (spec 3.3). The reference path is taken only when all
// three hold, otherwise the body goes inline and the task is never dropped:
//   - the body crosses SCHEDULED_TASK_INLINE_MAX_CHARS;
//   - the target session is LOCAL (host === null). The snapshot lives on the
//     dashboard host, so a remote agent could not Read it and the task would
//     be silently undelivered;
//   - the snapshot was written (write failure = spec test 11) and its path
//     passes isScheduledRunReference (a rejected path is logged there).
export function buildScheduledTaskBlock(
  taskName: string,
  taskBody: string,
  host: string | null,
  nowMs: number,
  deps: ScheduledTaskBlockDeps = DEFAULT_TASK_BLOCK_DEPS,
): { block: string; delivery: 'inline' | 'reference' } {
  const source = `scheduled-task:${taskName}`
  const inline = { block: wrapScheduledTask(source, taskBody), delivery: 'inline' as const }
  if (!shouldSnapshotTaskBody(taskBody.length)) return inline
  if (host !== null) return inline
  const skillPath = join(SCHEDULED_TASKS_DIR, taskName, 'SKILL.md')
  const snapshot = deps.writeSnapshot(taskName, taskBody, { firedAt: new Date(nowMs), skillPath })
  if (!snapshot) return inline
  if (!deps.isValidReference(snapshot.filePath)) return inline
  return {
    block: wrapScheduledTaskByReference(source, snapshot.filePath, snapshot.sha256, snapshot.chars),
    delivery: 'reference',
  }
}

const SIZE_GUARD_STATE_PATH = join(PROJECT_ROOT, 'store', 'scheduled-task-size-guard.json')
// task name -> 'YYYY-MM-DD' of the last day a WARN/ALERT notice fired for it.
const sizeGuardWarnSentDate: Map<string, string> = new Map()
const sizeGuardAlertSentDate: Map<string, string> = new Map()

function todayStamp(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function loadSizeGuardState(): void {
  try {
    const raw = JSON.parse(readFileSync(SIZE_GUARD_STATE_PATH, 'utf-8'))
    if (raw && typeof raw === 'object') {
      const warn = (raw as Record<string, unknown>).warn
      const alert = (raw as Record<string, unknown>).alert
      if (warn && typeof warn === 'object') {
        for (const [name, d] of Object.entries(warn)) if (typeof d === 'string') sizeGuardWarnSentDate.set(name, d)
      }
      if (alert && typeof alert === 'object') {
        for (const [name, d] of Object.entries(alert)) if (typeof d === 'string') sizeGuardAlertSentDate.set(name, d)
      }
    }
  } catch { /* no file yet / unreadable -- start empty */ }
}

function persistSizeGuardState(): void {
  try {
    atomicWriteFileSync(SIZE_GUARD_STATE_PATH, JSON.stringify({
      warn: Object.fromEntries(sizeGuardWarnSentDate),
      alert: Object.fromEntries(sizeGuardAlertSentDate),
    }, null, 2))
  } catch (err) {
    logger.warn({ err }, 'schedule-runner: failed to persist size-guard state')
  }
}

// Pure claim-and-set over an injected map: true exactly once per (task, day).
// Split out from claimSizeGuardNotice so the same-day dedupe (test 10) is
// directly unit-testable without touching the module's real state or disk --
// a fresh Map plays the role of a same-day restart's reloaded stamps, an
// empty one the role of a new day.
export function shouldSendSizeGuardNotice(stamps: Map<string, string>, taskName: string, today: string): boolean {
  if (stamps.get(taskName) === today) return false
  stamps.set(taskName, today)
  return true
}

// True exactly once per (task, level, day) -- claims the stamp as a side
// effect so the caller only sends when this returns true (test 10: a second
// same-day fire, or a same-day restart, must not repeat the notice).
function claimSizeGuardNotice(taskName: string, level: 'warn' | 'alert', nowMs: number): boolean {
  const stamps = level === 'warn' ? sizeGuardWarnSentDate : sizeGuardAlertSentDate
  const today = todayStamp(nowMs)
  if (!shouldSendSizeGuardNotice(stamps, taskName, today)) return false
  persistSizeGuardState()
  return true
}

// Never lets a size-guard notice delay or fail the task fire it is reporting
// on: both tiers are a synchronous inter-agent row to the main agent, each
// wrapped in its own try/catch.
function maybeSendSizeGuardNotice(taskName: string, bodyChars: number, nowMs: number): void {
  const level = sizeGuardLevel(bodyChars)
  if (level === 'none') return
  if (!claimSizeGuardNotice(taskName, 'warn', nowMs)) {
    // Already warned today. An 'alert'-level body still needs its own,
    // separately-stamped ALERT tier below, so only bail here for 'warn'.
    if (level === 'warn') return
  } else {
    logger.warn({ task: taskName, bodyChars, warnChars: SCHEDULED_TASK_BODY_WARN_CHARS }, 'scheduled task body has grown past the size-guard warn threshold')
    try {
      createAgentMessage('system', MAIN_AGENT_ID, [
        `[scheduler] A(z) "${taskName}" ütemezett feladat SKILL.md törzse ${bodyChars} karakter (figyelmeztetési küszöb: ${SCHEDULED_TASK_BODY_WARN_CHARS}).`,
        'A kézbesítés emiatt nem sérülékeny (hivatkozásos küldés), de a méret növekszik. A buktatók references/ alá mozgatása csökkentené.',
      ].join('\n'))
    } catch (err) {
      logger.warn({ err, task: taskName }, 'size-guard warn: inter-agent notice failed')
    }
  }
  if (level !== 'alert') return
  if (!claimSizeGuardNotice(taskName, 'alert', nowMs)) return
  logger.warn({ task: taskName, bodyChars, alertChars: MAX_SCHEDULED_TASK_PROMPT_LEN }, 'scheduled task body has grown past the size-guard alert threshold')
  try {
    createAgentMessage('system', MAIN_AGENT_ID, [
      `[scheduler] RIASZTÁS: a(z) "${taskName}" ütemezett feladat SKILL.md törzse ${bodyChars} karakter (riasztási küszöb: ${MAX_SCHEDULED_TASK_PROMPT_LEN}).`,
      'A kézbesítés emiatt nem sérülékeny (hivatkozásos küldés), de a méret növekszik. A buktatók references/ alá mozgatása csökkentené.',
    ].join('\n'))
  } catch (err) {
    logger.warn({ err, task: taskName }, 'size-guard alert: inter-agent notice failed')
  }
}

// --- Downtime catch-up ---
//
// The scan window's left edge used to be a flat `now - 30 min` on startup, so
// anything the scheduler missed while the process was down for longer than
// that was lost WITHOUT A TRACE: no fire, no retry row, no alert (2026-07-29,
// a dawn host crash swallowed the weekly research task, Ford's research run
// and the morning briefing; nobody learned of it until the operator asked).
// Rather than widening the flat window -- which would re-fire day-old crons at
// random hours -- the runner now records when it was last alive, so the window
// covers the ACTUAL downtime, and each missed occurrence is decided on its own
// staleness (decideCatchUp): still-useful ones are executed as catch-ups, the
// rest are recorded as 'missed' runs and reported. The one thing that never
// happens again is silence.
const SCHEDULE_TICK_STATE_PATH = join(PROJECT_ROOT, 'store', 'schedule-tick-state.json')

// Hard ceiling on the catch-up window. Beyond this the downtime is an outage,
// not a hiccup: replaying a week of crons on boot would be a burst of stale
// work, so the window is capped and everything older is simply out of scope.
export const SCHEDULE_MAX_CATCHUP_MS = 24 * 60 * 60_000
// Used when no liveness stamp exists (fresh install, or the store file was
// wiped). Same value the runner has always used, so first-boot behaviour is
// unchanged.
export const SCHEDULE_COLD_START_CATCHUP_MS = 30 * 60_000
// Writing the stamp on every 15 s tick would be 5.7k atomic writes a day for
// no benefit; at 60 s the worst case is a 60 s-too-wide window on the next
// boot, and a too-wide window is harmless (the per-task lastRun guard rejects
// occurrences that already fired).
const TICK_STATE_PERSIST_INTERVAL_MS = 60_000
// An occurrence younger than this was scanned by the tick it belongs to --
// normal operation. Anything older means the tick that should have caught it
// never ran (process down, dropped tick), i.e. this is a catch-up.
export const LATE_CATCHUP_THRESHOLD_MS = 90_000

// Per-type staleness defaults, in minutes, for a MISSED occurrence:
//   task      -- operator-facing work (briefings, reports). Useful for a few
//                hours, absurd the next evening.
//   heartbeat -- short-cadence background checks. The next tick is already on
//                its way, so only a very recent miss is worth replaying.
//   command   -- cheap, idempotent shell monitors (token refresh, disk check).
//                Running one late costs nothing and NOT running it is exactly
//                how the Gmail token refresher died silently for four days.
// Custom types exist in the wild: task-config.json's `type` is cast, not
// validated, so the live install runs a `type: "dream-engine"` task. An unknown
// key must fall back to the 'task' budget -- an undefined lookup would make the
// comparison NaN and silently declare EVERY occurrence of that task stale,
// which is the exact failure this whole path exists to remove.
export const DEFAULT_CATCHUP_MAX_AGE_MIN: Record<'task' | 'heartbeat' | 'command', number> = {
  task: 180,
  heartbeat: 30,
  command: 1440,
}

export type CatchUpDecision = 'on-time' | 'catch-up' | 'stale'

/** Resolved staleness budget for a task, in ms (Infinity = always catch up). */
export function catchUpMaxAgeMs(task: Pick<ScheduledTask, 'type' | 'catchUpMaxAgeMinutes'>): number {
  const configured = task.catchUpMaxAgeMinutes
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return configured < 0 ? Infinity : configured * 60_000
  }
  const perType = DEFAULT_CATCHUP_MAX_AGE_MIN[task.type as 'task'] ?? DEFAULT_CATCHUP_MAX_AGE_MIN.task
  return perType * 60_000
}

// Pure: given how late a due occurrence is, decide whether to run it normally,
// run it as a catch-up, or record it as missed. Exported so the policy is unit-
// tested without touching cron, tmux or the clock.
export function decideCatchUp(
  task: Pick<ScheduledTask, 'type' | 'catchUpMaxAgeMinutes'>,
  ageMs: number,
  lateThresholdMs: number = LATE_CATCHUP_THRESHOLD_MS,
): CatchUpDecision {
  if (ageMs <= lateThresholdMs) return 'on-time'
  return ageMs <= catchUpMaxAgeMs(task) ? 'catch-up' : 'stale'
}

// A heartbeat that runs at most this often is not "self-healing" when it misses.
// See isMissedRunReportable. About half a day: a round that comes once or twice
// a day loses half a day or more per miss, while every short-cadence heartbeat
// the catch-up report was muted for (15 minutes, hourly, every 4 hours) stays
// muted exactly as before. Eleven hours rather than twelve is a defensive
// margin: a twice-a-day gap is 11 h on the spring-forward night. cron-parser
// 5.5.0 skipped that night's occurrence when iterating forward, so cronMinGapMs
// never yielded the 11 h gap; 5.11.0 does, and the margin keeps a twice-a-day
// schedule from flipping back under the line that night. No test pins the
// margin; the constant check does.
export const HEARTBEAT_MISS_REPORT_MIN_CADENCE_MS = 11 * 60 * 60_000

/**
 * Pure: does a caught-up or stale occurrence belong in the operator's catch-up
 * report?
 *
 * Everything that is not a heartbeat does, as before. A heartbeat used to be
 * dropped by TYPE, with the reason "the next occurrence is minutes away". That
 * reason is a claim about CADENCE, and it is false for a heartbeat that runs
 * once a day: there the next occurrence is a day away, and with the 30-minute
 * heartbeat staleness budget a miss is neither caught up nor mentioned. So the
 * rule now reads the schedule: a heartbeat stays out of the report only while
 * its tightest gap between occurrences is under the threshold.
 *
 * An entry without a readable schedule keeps the old behaviour (not reported):
 * guessing "report" would bring back the alert storm the mute was added for.
 */
export function isMissedRunReportable(
  entry: { type?: string; schedule?: string },
  nowMs: number,
  minCadenceMs: number = HEARTBEAT_MISS_REPORT_MIN_CADENCE_MS,
): boolean {
  if (entry.type !== 'heartbeat') return true
  if (!entry.schedule) return false
  const gap = cronMinGapMs(entry.schedule, nowMs)
  return gap != null && gap >= minCadenceMs
}

/** Pure: where the first post-start scan window begins. */
export function computeCatchUpStart(
  persistedTickMs: number | null,
  now: number,
  maxCatchUpMs: number = SCHEDULE_MAX_CATCHUP_MS,
  coldStartMs: number = SCHEDULE_COLD_START_CATCHUP_MS,
): number {
  // No stamp, or a stamp from the future (the host clock jumped backwards --
  // trusting it would produce a negative-length window and scan nothing):
  // fall back to the historical cold-start window.
  if (persistedTickMs == null || !Number.isFinite(persistedTickMs) || persistedTickMs > now) {
    return now - coldStartMs
  }
  return Math.max(persistedTickMs, now - maxCatchUpMs)
}

function loadLastTickMs(): number | null {
  try {
    const raw = JSON.parse(readFileSync(SCHEDULE_TICK_STATE_PATH, 'utf-8')) as { lastTickMs?: unknown }
    return typeof raw?.lastTickMs === 'number' && Number.isFinite(raw.lastTickMs) ? raw.lastTickMs : null
  } catch { return null }
}

function persistLastTickMs(nowMs: number): void {
  try {
    atomicWriteFileSync(SCHEDULE_TICK_STATE_PATH, JSON.stringify({ lastTickMs: nowMs }, null, 2))
  } catch (err) {
    logger.warn({ err }, 'schedule-runner: failed to persist tick liveness stamp')
  }
}

// Run the task's pre-check script (if configured) and return whether to skip
// this LLM invocation and an optional context prefix to prepend to the prompt.
//
// Protocol (stdout + exit code):
//   exit 0, stdout = "SKIP"  → skip the LLM entirely (nothing actionable)
//   exit 0, stdout non-empty → run LLM with stdout as context prefix
//   exit 0, stdout empty     → run LLM normally
//   non-zero exit            → log warning, run LLM anyway (fail-open)
// --- Bound-channel chat id resolution for scheduled-task prompts ---
//
// TELEGRAM: The prompt prefix used to carry a "chat_id: 0" sentinel meaning "the running
// agent's own bound channel". The convention belonged to an earlier channel
// implementation; the official Telegram plugin (0.0.6) knows nothing about it: the reply
// tool calls assertAllowedChat(chat_id) first, "0" is never on the allowlist, so
// every non-heartbeat scheduled task threw at delivery time (Zara, 2026-07-27;
// all 32 task-configs affected -- none carries a chat_id). The sentinel's INTENT
// stays correct (a sub-agent's result must go to its own owner, never the boss's
// chat), so the fix resolves the concrete chat id at prompt-build time from the
// same place the plugin enforces it: the agent's own channel access.json.
//
// SLACK: the resolution is now provider-aware. The main agent and each
// sub-agent can be bound to Telegram OR Slack (CHANNEL_PROVIDER / per-agent
// agent-config.json channelProvider), and the access.json lives under the
// matching provider subdir. Reading telegram/access.json unconditionally meant a
// Slack-bound agent (no telegram/access.json at all) resolved to null and its
// scheduled tasks silently shipped with NO delivery instruction (measured on the
// live CHANNEL_PROVIDER=slack install: telegram/access.json absent, so every
// scheduled task result had nowhere to go).

/** Pure core: first DM allowlist entry, else first allowed group/channel, else
 *  null. Handles both the Telegram/Discord `groups` map and the Slack `channels`
 *  map so one helper covers every provider's access.json shape. */
export function chatIdFromAccessConfig(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (Array.isArray(o.allowFrom) && o.allowFrom.length > 0) {
    const first = o.allowFrom[0]
    if (typeof first === 'string' && first.trim()) return first.trim()
    if (typeof first === 'number') return String(first)
  }
  // #2404 (WRONGRECIP819, the #2403 Discord rule on every provider): exactly one allowed group or channel is the target;
  // two or more are no target at all. The key order is insertion order, a re-pairing can reorder it, and everyone in a
  // group or channel reads what lands there, so the first key would be a guess that can leak. resolveBoundChannel
  // turns 2+ into ambiguousCandidates, so the delivery is skipped and reported.
  const targets = groupOrChannelTargets(o)
  return targets.length === 1 ? targets[0]! : null
}

/** The allowed groups (Telegram, Discord: `groups`) and channels (Slack: `channels`) of an access.json, in file order. */
export function groupOrChannelTargets(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return []
  const o = raw as Record<string, unknown>
  const out: string[] = []
  for (const key of ['groups', 'channels'] as const) {
    const map = o[key]
    if (map && typeof map === 'object' && !Array.isArray(map)) out.push(...Object.keys(map as Record<string, unknown>))
  }
  return out
}


// WRONGRECIP819 (Marci, 2026-08-19, kanban f1217c23): the "first allowlist
// entry" rule below was a HEURISTIC, not a stated fact -- access.json has no
// owner field, so with 2+ DM contacts a reordering silently redirects a
// scheduled task's result to the wrong person. That was never hypothetical:
// measured on this host, 6 of 7 currently-enabled sub-agent `task`-type
// schedules either contradicted their own explicit recipient with a
// wrapper-injected owner chat_id, or carried NO real chat target at all (their
// true delivery is an inter-agent message) and still got a spurious "send this
// to the owner" instruction. A warn line does not prevent the misdelivery; only
// refusing to guess does.
//
// SLACKFOCSATORNA1007C (owner, 2026-10-07: "Ez legyen a fo ag!" -- the Slack
// DM is the main channel): the main agent is bound to Telegram, so every one
// of its scheduled tasks was told to deliver on Telegram, and the task config
// had no way to say otherwise. Two knobs, neither of which touches sub-agents
// unless a task names it explicitly:
//   - task-config.json `channelProvider`: this task delivers on that provider;
//   - SCHEDULED_DELIVERY_CHANNEL="<provider>:<chat id>" on the Settings page
//     (overrides-only since ENVRELAXGATE1104: a .env line no longer counts):
//     the default for the MAIN agent's tasks that pin nothing themselves.
//
// Precedence for a scheduled task's delivery target:
//   1. task.telegramChatId === 'none'  -> no chat target, by design.
//   2. task.channelProvider set        -> that provider; the chat is
//      task.telegramChatId when pinned, else (main agent) the install default
//      when it names the same provider, else the agent's own binding on that
//      provider (with the same 2+-contact refusal).
//   3. task.telegramChatId set         -> that value, always (author-pinned),
//      on the agent's own provider.
//   4. main agent + install default    -> the default.
//   5. otherwise                       -> the agent's own bound channel, which
//      returns ambiguousCandidates instead of picking one when 2+ DM contacts
//      exist.
// The config key keeps its historical `telegramChatId` name across providers so
// existing task-config.json files stay valid.
export function resolveTaskChannelTarget(
  task: Pick<ScheduledTask, 'agent' | 'telegramChatId' | 'channelProvider'>,
  deliveryDefault: DeliveryDefault | null = readScheduledDeliveryDefault(),
): BoundChannel {
  const agentName = task.agent || MAIN_AGENT_ID
  const isMain = agentName === MAIN_AGENT_ID
  if (task.telegramChatId === 'none') return { provider: task.channelProvider ?? resolveAgentProvider(agentName), chatId: null }
  if (task.channelProvider) {
    if (task.telegramChatId) return { provider: task.channelProvider, chatId: task.telegramChatId }
    if (isMain && deliveryDefault && deliveryDefault.provider === task.channelProvider) return { ...deliveryDefault }
    return resolveBoundChannel(agentName, task.channelProvider)
  }
  if (task.telegramChatId) return { provider: resolveAgentProvider(agentName), chatId: task.telegramChatId }
  if (isMain && deliveryDefault) return { ...deliveryDefault }
  return resolveBoundChannel(agentName)
}

export type DeliveryDefault = { provider: ChannelProviderType; chatId: string }

/**
 * SCHEDULED_DELIVERY_CHANNEL parsed: "<provider>:<chat id>", e.g.
 * "slack:D0C74N9SAF6". Anything else -- no colon, an unknown provider, an
 * empty chat, the "0" placeholder -- is null: no override, never a guess.
 * Gromzo has one target, the owner DM: "gromzo:owner" (SCHEDGROMZO1224).
 */
export function parseDeliveryDefault(raw: string | undefined | null): DeliveryDefault | null {
  const v = (raw ?? '').trim()
  if (!v) return null
  if (v === GROMZO_OWNER_DELIVERY) return { provider: 'gromzo', chatId: GROMZO_OWNER_CHAT }
  const i = v.indexOf(':')
  if (i <= 0) return null
  const provider = parseChannelProvider(v.slice(0, i))
  const chatId = normalizeChatId(v.slice(i + 1))
  if (!provider || !chatId || chatId === 'none') return null
  return { provider, chatId }
}

const warnedDeliveryDefaults = new Set<string>()

/**
 * The install's SCHEDULED_DELIVERY_CHANNEL, read fresh on every call: from
 * process.env (an operator or test override), else the settings store
 * (Beallitasok override > registry default ''; overrides-only since
 * ENVRELAXGATE1104, so an install .env line does not count). process.env is the
 * dashboard's own launch environment (launchd: NONE of the .env keys reach it,
 * measured 2026-09-20, see rolloutFlag in batch-inject.ts). A
 * set but unusable value is warned about once per value and ignored.
 */
export function readScheduledDeliveryDefault(
  read: () => string | undefined = () => {
    const fromProcess = process.env.SCHEDULED_DELIVERY_CHANNEL
    if (fromProcess !== undefined && fromProcess.trim() !== '') return fromProcess
    try { return String(getEffectiveSettingValue('SCHEDULED_DELIVERY_CHANNEL') ?? '') } catch { return undefined }
  },
): DeliveryDefault | null {
  const raw = read()
  const parsed = parseDeliveryDefault(raw)
  if (!parsed && raw && raw.trim() && !warnedDeliveryDefaults.has(raw)) {
    warnedDeliveryDefaults.add(raw)
    logger.warn({ value: raw }, 'SCHEDULED_DELIVERY_CHANNEL is set but not "<provider>:<chat id>" with a known provider -- ignored, scheduled tasks keep their own channel')
  }
  return parsed
}

export type UsageLimitNoticeRoute = 'both' | 'owner' | 'main'

/** Read fresh from the settings store only: override, else a tightening .env line, else the default.
 * process.env is never read. Unknown or empty -> 'both'. */
export function readUsageLimitNoticeRoute(
  read: () => string | undefined = () => {
    try { return String(getEffectiveSettingValue('USAGE_LIMIT_NOTICE_ROUTE') ?? '') } catch { return undefined }
  },
): UsageLimitNoticeRoute {
  const value = (read() ?? '').trim().toLowerCase()
  return value === 'owner' || value === 'main' ? value : 'both'
}

/** NOTIFY_TELEGRAM_FALLBACK=0: Telegram is never a fallback (read fresh, a read error keeps the default). */
export function readTelegramFallbackOff(): boolean {
  try { return String(getEffectiveSettingValue('NOTIFY_TELEGRAM_FALLBACK') ?? '').trim() === '0' } catch { return false }
}

/** NOTIFY_GROMZO as notify.ts reads it: may notify.sh hand the message to the Gromzo route? */
function readNotifyGromzoOn(): boolean {
  try { return ['on', 'fallback'].includes(String(getEffectiveSettingValue('NOTIFY_GROMZO') ?? '').trim()) } catch { return false }
}

/** The provider's name in the nominative, for "a <name> hibat". */
export function channelDisplayName(provider: ChannelProviderType): string {
  switch (provider) {
    case 'slack': return 'Slack'
    case 'discord': return 'Discord'
    case 'googlechat': return 'Google Chat'
    case 'teams': return 'Teams'
    case 'telegram': return 'Telegram'
    case 'gromzo': return 'Gromzo'
  }
}

/**
 * The fallback clause of the MAIN agent's delivery instruction when it is told
 * to deliver somewhere other than Telegram: if that channel's reply tool is
 * missing OR FAILS, the owner's Telegram chat (ALLOWED_CHAT_ID) is the
 * fallback, and its first line names the failure. The failing case is the
 * live one (review 35241): the slack-channel plugin's outbound gate refuses a
 * COLD DM -- one not in access.json channels that has not messaged this
 * process yet -- with an "Outbound gate" error, while the tool itself exists.
 * Same shape as the morning-briefing task's fallback. Empty for Telegram itself, for sub-agents (ALLOWED_CHAT_ID is the
 * boss's chat, never a sub-agent owner's -- WRONGRECIP819), and when no
 * Telegram owner chat is configured: no chat, no fallback, no guess.
 */
export function deliveryFallbackClause(
  provider: ChannelProviderType,
  isMain: boolean,
  ownerTelegramChat: string | null = normalizeChatId(configuredOwnerChatFor('telegram')),
  telegramFallbackOff: boolean = readTelegramFallbackOff(),
  notifyGromzoOn: boolean = readNotifyGromzoOn(),
): string {
  if (provider === 'telegram' || !isMain) return ''
  // NOTIFY_TELEGRAM_FALLBACK=0 (SLACKATALLAS1006, owner 2026-10-10: "Telegram
  // SOHA"): the owner left Telegram, so the fallback is notify.sh, which posts
  // with the dashboard's own Slack token and is not subject to the plugin's
  // outbound gate that refuses a cold DM.
  if (telegramFallbackOff && (notifyGromzoOn || provider === 'gromzo')) {
    // SCHEDGROMZO1224: with NOTIFY_GROMZO notify.sh may hand the message to the Gromzo route, and that is no error.
    // One try: what it hands over comes back to the main agent, so a second one could go round for ever.
    const sent = notifyGromzoOn ? '"(Slack)" vagy "Ertesites atadva (Gromzo"' : '"(Slack)"'
    return `Ha ${channelDeliveryName(provider)} nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad), EGYSZER kuldd a ${join(PROJECT_ROOT, 'scripts', 'notify.sh')} "<szoveg>" paranccsal; Telegramra NE kuldd. Akkor ment ki, ha a kimeneteben ${sent} all. Ha nem, a hibat ird a napi naploba, ujra es mas csatornan ne probald. `
  }
  if (telegramFallbackOff) {
    return `Ha ${channelDeliveryName(provider)} nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad, pl. "Outbound gate"), kuldd a ${join(PROJECT_ROOT, 'scripts', 'notify.sh')} "<szoveg>" paranccsal (a gazda Slack-celjara megy); Telegramra NE kuldd. Ha a notify.sh sem "(Slack)"-ot ir, a hibat ird a napi naploba, mas csatornat ne probalj. `
  }
  if (!ownerTelegramChat) return ''
  return `Ha ${channelDeliveryName(provider)} nem tudod elkuldeni (a reply tool hianyzik VAGY hibat ad, pl. "Outbound gate"), kuldd Telegramon (chat_id: ${ownerTelegramChat}, reply tool), es az uzenet ELSO sora nevezze meg a ${channelDisplayName(provider)} hibat (a hibauzenettel); mas cimzettet ne tippelj. `
}

// The task types whose prompt carries ONLY a bare tag, never a "send the result to
// <channel>" instruction. heartbeat: a background check nobody is waiting for.
// dream-engine (#2284): its SKILL.md forbids a channel send twice (the owner is asleep;
// DREAM.md goes out with the 07:30 briefing), so the runner must not say the opposite in
// the same prompt. The type is cast, not validated (see catchUpMaxAgeMs), so every
// other type, unknown ones included, keeps the delivery instruction; catch-up budget and
// quota class are NOT changed here. Returns the tag, or null for a delivering type.
export function silentTaskTag(task: Pick<ScheduledTask, 'type' | 'name'>): string | null {
  if (task.type === 'heartbeat') return `[Heartbeat: ${task.name}] `
  if ((task.type as string) === 'dream-engine') return `[Utemezett feladat: ${task.name}] `
  return null
}

/** " (<id>)" when NOTIFY_SLACK_TARGET is a raw Slack id, else ''. */
function ownerSlackIdNote(): string {
  let id = ''
  try { id = String(getEffectiveSettingValue('NOTIFY_SLACK_TARGET') ?? '').trim() } catch { /* named without the id */ }
  return /^[CDG][A-Z0-9]{6,20}$/.test(id) ? ` (${id})` : ''
}

/**
 * SCHEDGROMZO1224: the text a task goes out with, and whether its result goes to the owner's Gromzo DM. Unchanged
 * unless the target resolves to that DM, so a task with its own chat, its own channelProvider or "none" keeps its text.
 * A heartbeat gets no delivery instruction from the runner (silentTaskTag), only its own known line replaced;
 * dream-engine sends nothing and keeps its text, a command has no prompt. The approval card counts the tasks with this
 * same function.
 */
export function scheduledTaskPrompt(
  task: Pick<ScheduledTask, 'name' | 'type' | 'agent' | 'prompt' | 'telegramChatId' | 'channelProvider'>,
  deliveryDefault: DeliveryDefault | null = readScheduledDeliveryDefault(),
  lines: ReadonlyMap<string, string> = LEGACY_DELIVERY_LINES,
): { prompt: string; toGromzo: boolean; unknownLine: boolean } {
  const same = { prompt: task.prompt, toGromzo: false, unknownLine: false }
  if (deliveryDefault?.provider !== 'gromzo' || task.type === 'command' || (task.type as string) === 'dream-engine') return same
  const target = resolveTaskChannelTarget(task, deliveryDefault)
  if (target.provider !== 'gromzo' || target.chatId !== GROMZO_OWNER_CHAT) return same
  const swap = swapLegacyDeliveryLine(task.prompt, lines)
  return { prompt: swap.prompt, toGromzo: swap.swapped || silentTaskTag(task) === null, unknownLine: swap.unknown }
}

export interface GromzoDeliveryCount {
  /** results that go to the Gromzo DM */
  moves: number
  /** those that stay: a chat of their own, or a text that goes on naming the old one */
  stays: number
  /** those with a target now and none after (a channelProvider without a chat, whose own binding is no single chat) */
  lost: number
}

/** What moving from `from` to the owner's Gromzo DM does to the main agent's enabled tasks. */
export function countGromzoDelivery(
  from: DeliveryDefault | null,
  all: ScheduledTask[] = listScheduledTasks(),
  lines: ReadonlyMap<string, string> = LEGACY_DELIVERY_LINES,
): GromzoDeliveryCount {
  const gromzo: DeliveryDefault = { provider: 'gromzo', chatId: GROMZO_OWNER_CHAT }
  const n: GromzoDeliveryCount = { moves: 0, stays: 0, lost: 0 }
  for (const task of all) {
    if (!task.enabled || (task.agent || MAIN_AGENT_ID) !== MAIN_AGENT_ID || task.type === 'command' || (task.type as string) === 'dream-engine') continue
    if (scheduledTaskPrompt(task, gromzo, lines).toGromzo) { n.moves++; continue }
    const told = silentTaskTag(task) === null
    const after = told ? resolveTaskChannelTarget(task, gromzo).chatId : null
    if (told && !after && resolveTaskChannelTarget(task, from).chatId) n.lost++
    else if (after || (from && task.prompt.includes(from.chatId))) n.stays++
  }
  return n
}

const unknownDeliveryLineLogged = new Set<string>()

/** The prompt prefix of a non-heartbeat scheduled task whose delivery target resolved.
 *  `threadId`: a Telegram topic (resolveTaskTopicThreadId); without one the text is unchanged. */
export function taskDeliveryPrefix(taskName: string, provider: ChannelProviderType, chatId: string, isMain: boolean, threadId: number | null = null): string {
  if (provider === 'gromzo' && chatId === GROMZO_OWNER_CHAT) {
    // the Gromzo reply takes no chat_id; the task's text may still name the owner's old Slack DM
    return `[Utemezett feladat: ${taskName}] Az eredmenyt kuldd el Gromzón a gazdanak (Gromzo reply tool, ${GROMZO_OWNER_REPLY}, reply_to nelkul). Ahol a feladat szovege a gazda Slack DM-jet${ownerSlackIdNote()} nevezi meg celkent, ott is ez a cel; a nevvel megnevezett mas csatorna ervenyes. ${deliveryFallbackClause(provider, isMain)}`
  }
  const topic = threadId === null ? '' : `, message_thread_id: ${threadId}`
  return `[Utemezett feladat: ${taskName}] Az eredmenyt kuldd el ${channelDeliveryName(provider)} (chat_id: ${chatId}${topic}, reply tool). ${deliveryFallbackClause(provider, isMain)}`
}

export interface TaskTopicResolution {
  threadId: number | null
  /** Why a configured telegramTopic is not used; absent when none is configured or the switch is off. */
  problem?: string
}

// task-config.json `telegramTopic`: a topic NAME from store/telegram-topics.json,
// resolved to its thread id here, so the agent gets the number and never guesses
// one from the name. Only the main bot's chat has named topics (`/topic new`
// runs in the main chat), and a thread id is only valid in the chat of the bot
// that opened it, so a sub-agent's or a non-Telegram task gets no topic. Any
// failure delivers to the chat without a topic (the owner still gets the
// result) and is reported; with the switch off the field is ignored, silently.
export function resolveTaskTopicThreadId(
  task: Pick<ScheduledTask, 'telegramTopic'>,
  bound: { provider: ChannelProviderType; chatId: string },
  isMain: boolean,
  topicsOn: boolean = telegramTopicsEnabled(),
  find: typeof findTelegramTopic = findTelegramTopic,
): TaskTopicResolution {
  if (!task.telegramTopic || !topicsOn) return { threadId: null }
  if (bound.provider !== 'telegram') return { threadId: null, problem: `the task delivers on ${bound.provider}, not Telegram` }
  if (!isMain) return { threadId: null, problem: 'only the main agent has named topics' }
  const found = find(task.telegramTopic, bound.chatId)
  if (!found) return { threadId: null, problem: 'no topic of this name for the delivery chat (/topic lists them)' }
  return { threadId: found.threadId }
}

/** How a scheduled-task prompt names the delivery channel, in Hungarian, for
 *  the "kuldd el <ide>" instruction. The reply tool itself is the same across
 *  providers -- only the channel noun and the chat_id format differ. */
export function channelDeliveryName(provider: ChannelProviderType): string {
  switch (provider) {
    case "slack":
      return "Slacken";
    case "discord":
      return "Discordon";
    case "googlechat":
      return "Google Chaten";
    case "teams":
      return "Teamsen";
    case "telegram":
      return "Telegramon";
    case "gromzo":
      return "Gromzón";
    // No default: the switch is exhaustive over ChannelProviderType, so a new
    // provider is a compile error here instead of silently reading "Telegramon".
  }
}

export interface BoundChannel {
  /** The provider the agent is bound to (main: CHANNEL_PROVIDER; sub-agent:
   *  its agent-config.json channelProvider, falling back to CHANNEL_PROVIDER). */
  provider: ChannelProviderType
  /** The agent's own bound chat id, or null when no binding exists -- or when
   *  the binding is AMBIGUOUS (see ambiguousCandidates). */
  chatId: string | null
  /** Set only when chatId is null BECAUSE the agent's own access.json has 2+
   *  DM contacts and the task declared no explicit pin -- distinct from a true
   *  config gap (missing/empty access.json), which is not an ambiguity, just
   *  nothing to deliver to. */
  ambiguousCandidates?: number
  /** Set only when chatId is null BECAUSE the agent is Discord-bound and its
   *  access.json lists DM USER ids (allowFrom) but no channel (groups): a user id
   *  is not a Discord delivery target (#2390). A config gap the owner must
   *  close with a channel id, so it is reported, not just logged. */
  discordNoChannel?: boolean
}

/** DISCORD (#2390): the Discord plugin's reply needs a CHANNEL id. Its outbound
 *  gate (fetchAllowedChannel) starts with client.channels.fetch(id), and the
 *  plugin's own comment says it plainly: "DM channel ID != user ID". So the
 *  allowFrom entries, which are USER ids, are never a target here: handed in as
 *  chat_id they fail with "Unknown Channel" (reported on a Discord install,
 *  2026-10-31). Only an allowed guild channel (a groups key) is a target, and only
 *  when there is exactly one (two or more are ambiguous). allowFrom alone -> no target,
 *  flagged so the caller can say so. Resolving a user id to its DM channel needs
 *  the bot token on the plugin's side and is a separate change. */
export function discordBoundChannelFromAccess(raw: unknown): { chatId: string | null; discordNoChannel?: true; ambiguousCandidates?: number } {
  if (!raw || typeof raw !== 'object') return { chatId: null }
  const o = raw as Record<string, unknown>
  const groups = o.groups
  if (groups && typeof groups === 'object') {
    const keys = Object.keys(groups as Record<string, unknown>)
    // Exactly one allowed channel is the target. Two or more are an ambiguity (WRONGRECIP819, Dani 64034): the key order
    // is insertion order, a re-pairing can reorder it, and everyone in a guild channel reads what lands there, so the
    // first key would be a guess that can leak. The ambiguous branch skips and reports it.
    if (keys.length === 1) return { chatId: keys[0]! }
    if (keys.length > 1) return { chatId: null, ambiguousCandidates: keys.length }
  }
  const users = Array.isArray(o.allowFrom) ? o.allowFrom.filter((x) => (typeof x === 'string' && x.trim() !== '') || typeof x === 'number') : []
  return users.length > 0 ? { chatId: null, discordNoChannel: true } : { chatId: null }
}

/** The directory holding an agent's own <provider> access.json: the main agent's install channel state dir, a
 *  sub-agent's agents/<name>/.claude/channels/<provider>. No fallback to another agent's dir. Throws on a name
 *  agentDir refuses. */
export function agentChannelAccessDir(agentName: string, provider: ChannelProviderType): string {
  return agentName === MAIN_AGENT_ID ? channelStateDir(provider) : channelStateDir(provider, agentDir(agentName))
}

/** The agent's own bound channel + chat, or {provider, chatId:null} when no
 *  binding exists. Reads <agent channels dir>/<provider>/access.json -- the
 *  exact file the plugin's assertAllowedChat enforces, so a resolved id is
 *  deliverable by construction. Deliberately NOT falling back to
 *  ALLOWED_CHAT_ID: that is the boss's chat, and pointing a sub-agent's result
 *  there is the precise bug the old sentinel existed to avoid. */
export function resolveBoundChannel(agentName: string, providerOverride?: ChannelProviderType): BoundChannel {
  const provider = providerOverride ?? resolveAgentProvider(agentName)
  const dir = agentChannelAccessDir(agentName, provider)
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'access.json'), 'utf-8')) as Record<string, unknown>
    // #2390: on Discord the allowFrom entries are user ids, never targets, so
    // their count is no ambiguity either; only a groups channel resolves.
    if (provider === 'discord') return { provider, ...discordBoundChannelFromAccess(raw) }
    const candidates = Array.isArray(raw?.allowFrom) ? raw.allowFrom.length : 0
    // WRONGRECIP819: 2+ DM contacts is a GUESS, not a binding. Returning the
    // first one with a warn line still delivers to a possibly-wrong person,
    // and the log line is read only after the damage. Refuse instead: the
    // caller skips delivery and raises the ambiguity where someone acts on it.
    if (candidates > 1) return { provider, chatId: null, ambiguousCandidates: candidates }
    // #2404: with no DM contact, two or more allowed groups/channels are the same kind of guess.
    if (candidates === 0) {
      const targets = groupOrChannelTargets(raw).length
      if (targets > 1) return { provider, chatId: null, ambiguousCandidates: targets }
    }
    return { provider, chatId: chatIdFromAccessConfig(raw) }
  } catch { return { provider, chatId: null } }
}

// Opt-in agent budget hold: only background work can hold an agent back.
export function splitBudgetHeld(
  targetAgents: string[],
  workClass: QuotaWorkClass,
  isHeld: (agent: string) => boolean,
): { run: string[]; held: string[] } {
  if (workClass !== 'background') return { run: [...targetAgents], held: [] }
  const run: string[] = []
  const held: string[] = []
  for (const a of targetAgents) (isHeld(a) ? held : run).push(a)
  return { run, held }
}

// What a scheduled task costs the shared quota pool, for the gate in
// quota-gate.ts. `command` tasks run a raw shell command with no model call at
// all; heartbeats are background checks nobody is waiting for; everything else
// (task, dream-engine, unknown future types) reports to the owner and is never
// held back.
export function quotaWorkClass(task: Pick<ScheduledTask, 'type'>): QuotaWorkClass {
  if (task.type === 'command') return 'free'
  if (task.type === 'heartbeat') return 'background'
  return 'owner-facing'
}

// QUOTA_GATE_HARD_AT_PERCENT, read live once per tick; 0 (tiers off) on any read error.
function readQuotaHardAtPercent(): number {
  try { return Number(getEffectiveSettingValue('QUOTA_GATE_HARD_AT_PERCENT')) || 0 } catch { return 0 }
}

// The gate fails open on an untrusted or stale snapshot (quota-gate.ts); that
// must not be silent. One log line per state change, and one owner notice when
// the gate goes blind. The blind kind and the source that were alerted on are kept
// in store/ (no snapshot timestamp: a running collector rewrites an estimate every
// 15 minutes), so a restart while the same blindness lasts does not notify again.
// The key is forgotten only after the gate has seen the quota without a break for
// QUOTA_BLIND_CLEAR_AFTER_MS: a source that flaps (statusline / estimate) alerts
// once, not on every dip (QUOTABLINDFLAP1124). When that steady sight began is kept
// in the same store, so a restart does not restart the clock.
let quotaBlindState: ReturnType<typeof quotaBlindness> = null

const QUOTA_BLIND_ALERT_PATH = join(PROJECT_ROOT, 'store', 'quota-blind-alert.json')
const QUOTA_BLIND_CLEAR_AFTER_MS = 2 * 60 * 60_000

export interface BlindAlert { key: string; seeingSinceMs: number | null }
export interface AlertedKeyStore { read(): BlindAlert | null; write(alert: BlindAlert | null): void }

export const blindAlertFileStore = (path: string): AlertedKeyStore => ({
  read() {
    try {
      const j = JSON.parse(readFileSync(path, 'utf-8')) as { key?: unknown; seeingSinceMs?: unknown }
      if (typeof j.key !== 'string' || !j.key) return null
      return { key: j.key, seeingSinceMs: typeof j.seeingSinceMs === 'number' ? j.seeingSinceMs : null }
    } catch { return null }
  },
  write(alert) {
    try { atomicWriteFileSync(path, JSON.stringify(alert ?? { key: '' }) + '\n') } catch (err) {
      logger.warn({ err }, 'schedule-runner: failed to persist the quota blind-alert key')
    }
  },
})
const fileAlertedKeyStore = blindAlertFileStore(QUOTA_BLIND_ALERT_PATH)

export function noteQuotaBlindness(
  snapshot: QuotaSnapshot | null,
  nowMs: number,
  notify: (text: string) => void = sendQuotaBlindNotice,
  alerted: AlertedKeyStore = fileAlertedKeyStore,
  ownConfigDir: () => boolean = mainAgentConfigDirSet,
): void {
  const next = quotaBlindness(snapshot, nowMs)
  settleBlindAlert(next !== null, nowMs, alerted)
  if (next === quotaBlindState) return
  const prev = quotaBlindState
  quotaBlindState = next
  if (!next) {
    logger.info({ previous: prev }, 'Quota gate sees the quota again (trusted, fresh snapshot)')
    return
  }
  const at = snapshot?.generatedAtMs
  const ageMinutes = typeof at === 'number' ? Math.round((nowMs - at) / 60_000) : null
  logger.warn(
    { state: next, source: snapshot?.source ?? null, ageMinutes },
    'Quota gate is blind: background tasks run unchecked (fail open) until a trusted, fresh snapshot arrives',
  )
  if (prev) return
  const key = `${next}|${snapshot?.source ?? 'none'}`
  if (alerted.read()?.key === key) return // same blindness already alerted on, with no steady sight since
  alerted.write({ key, seeingSinceMs: null })
  const why = next === 'untrusted-source'
    ? `a kvóta-pillanatkép forrása "${snapshot?.source ?? 'ismeretlen'}", ami nem mért szám`
    : `a legutóbbi kvóta-pillanatkép ${ageMinutes ?? '?'} perce készült`
  // USAGEMAINDIR1230: with this setting usage-collect.py never asks for the host's own login, and no task can fix that.
  const fix = next === 'untrusted-source' && ownConfigDir()
    ? 'A fő ügynöknek saját config-mappája van (MAIN_AGENT_CONFIG_DIR). Az külön Claude-belépésnek számít, macOS-en akkor is, ha az értéke ~/.claude, ezért a gép szokásos belépésének keretét nem mérem helyette. Ha nem kell külön belépés, hagyd üresen ezt a beállítást, és indítsd újra a fő ügynököt.'
    : 'Javítás: a usage-collect feladat (scripts/usage-collect.py) adjon friss, mért számot; a részletek a dashboard.log-ban.'
  notify([
    `[${BOT_NAME} scheduler] A kvóta-kapu nem látja a keretet: ${why}.`,
    'A háttérfeladatok ettől még futnak, de a kapu nem tudja visszafogni őket, ha fogy a keret.',
    `${fix} Amíg így marad, nem szólok újra.`,
  ].join('\n'))
}

function mainAgentConfigDirSet(): boolean {
  try { return String(getEffectiveSettingValue('MAIN_AGENT_CONFIG_DIR') ?? '').trim() !== '' } catch { return false }
}

// Every tick: a blind tick stops the recovery clock; a seeing tick starts it, and
// forgets the alerted key once the gate has seen steadily for QUOTA_BLIND_CLEAR_AFTER_MS.
function settleBlindAlert(blind: boolean, nowMs: number, alerted: AlertedKeyStore): void {
  const a = alerted.read()
  if (!a) return
  if (blind) {
    if (a.seeingSinceMs !== null) alerted.write({ key: a.key, seeingSinceMs: null })
    return
  }
  if (a.seeingSinceMs === null || nowMs < a.seeingSinceMs) alerted.write({ key: a.key, seeingSinceMs: nowMs })
  else if (nowMs - a.seeingSinceMs >= QUOTA_BLIND_CLEAR_AFTER_MS) alerted.write(null)
}

/** Test helper: forget the last blind state. */
export function resetQuotaBlindStateForTest(): void {
  quotaBlindState = null
}

function sendQuotaBlindNotice(text: string): void {
  const token = resolveSchedulerAlertToken()
  const ownerChat = token ? resolveSchedulerOwnerChat() : null
  if (!token || !ownerChat) {
    logger.warn({ provider: CHANNEL_PROVIDER }, 'quota-blind notice suppressed: no channel bot token or owner chat')
    return
  }
  ;(async () => {
    try {
      await sendSchedulerAlertMessage(token, ownerChat, text)
      logger.info('quota-blind notice sent')
    } catch (err) {
      logger.warn({ err }, 'quota-blind notice delivery failed')
    }
  })()
}

// Where a task's preCheck script lives, by the same rule the registry hash
// uses (preCheckScriptPath, precheck-path.ts; the forms are listed there).
// null: no script (not a non-empty string), exactly when the hash sees none.
export function resolvePreCheckPath(taskName: string, preCheck: unknown): string | null {
  return preCheckScriptPath(join(SCHEDULED_TASKS_DIR, taskName), preCheck)
}

// Logged with typeof only: the value is whatever task-config.json held (an
// object, an array), and an arbitrary value has no place in dashboard.log.
const NOT_A_PRECHECK_PATH_MSG = 'pre-check is not a script path (not a non-empty string); the registry hash ignores it, so it is ignored here too, running LLM anyway'

export type PreCheckResult = { skip: boolean; prefix?: string }

// The preCheck script's time limit; over it the script is killed and the LLM runs anyway.
export const PRECHECK_TIMEOUT_MS = 10_000
// Ceiling for the per-task override below. The cron loop AWAITS the pre-check
// under the tickRunning guard, so a slow script does not block the event loop
// any more (runPreCheckAsync) but it still holds the NEXT tick.
//
// The ceiling is PER TASK, and the tick awaits the gates ONE AFTER ANOTHER, so
// what a task at the end of a tick actually waits for is the SUM of the gates
// before it -- not 60 s (review note on #2300). Treat the ceiling as a bound on
// a single bad gate, not on the tick. Several network-crossing pre-checks due
// in the same minute is a scheduling decision to make deliberately, and the
// cheap way out of it is a gate that reads a state file somebody else refreshes.
// 60 s leaves room for an ssh ConnectTimeout 15 plus the query; anything slower
// is a job, not a gate.
export const PRECHECK_MAX_TIMEOUT_MS = 60_000
// Floor: a sub-second limit kills every real script and turns the gate into a
// pure cost (fail-open after a spawn), which is worse than having no gate.
export const PRECHECK_MIN_TIMEOUT_MS = 1_000

// A task's pre-check time limit. Same clamp shape as resolveStuckTimeoutMs: an
// unset/invalid/non-positive value takes the default, a configured one is
// pinned into [PRECHECK_MIN_TIMEOUT_MS, maxMs]. Per task -- see the note on
// PRECHECK_MAX_TIMEOUT_MS for what that does NOT bound.
//
// Why this is configurable at all: at the fixed 10 s a pre-check that crosses
// the network is killed on every tick and fails open, so the gate costs a
// round trip and saves nothing -- measured need: a heartbeat whose pre-check
// opens an SSH session to a remote host (ConnectTimeout 15, overall 30).
// A local state read stays on the 10 s default.
export function resolvePreCheckTimeoutMs(
  task: Pick<ScheduledTask, 'preCheckTimeoutSeconds'>,
  defaultMs: number = PRECHECK_TIMEOUT_MS,
  maxMs: number = PRECHECK_MAX_TIMEOUT_MS,
): number {
  const configured = task.preCheckTimeoutSeconds
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) return defaultMs
  return Math.min(Math.max(configured * 1_000, PRECHECK_MIN_TIMEOUT_MS), maxMs)
}

// Where the pre-check script runs. It used to inherit the dashboard's own
// working directory, which is a correctness bug for any script that derives
// WHOSE state it is reading from the cwd: ledger-live-drain.py calls
// ledger_lib.agent_id_from_cwd(os.getcwd()), so under the dashboard's cwd it
// read the MAIN agent's ledger whatever agent the task targeted. On the main
// agent (the only place it is deployed today) that happens to be the right
// answer, which is exactly why the bug could sit here unseen: the first other
// agent to get a cwd-sensitive pre-check would have silently gated on someone
// else's state.
//
// 'all' keeps the old behaviour on purpose. The cron loop runs the pre-check
// ONCE per task, not once per target, because the gate is documented as
// reading state that does not vary by agent; a broadcast task therefore has no
// single agent directory to name, and picking one of them would be a guess.
// A cwd-sensitive pre-check on a broadcast task is a configuration error, not
// something this function can resolve.
export function preCheckCwd(task: Pick<ScheduledTask, 'agent'>): string {
  const agentName = task.agent || MAIN_AGENT_ID
  if (agentName === 'all' || agentName === MAIN_AGENT_ID) return PROJECT_ROOT
  const dir = agentDir(agentName)
  // Fall back rather than hand spawn a directory that is not there: an absent
  // cwd makes spawn fail with ENOENT, which this file treats as fail-open, so
  // a task pointed at a deleted agent would stop being gated at all and run
  // the LLM every tick instead. A wrong-but-present cwd is the behaviour that
  // shipped for years; silently switching the gate off is not.
  return existsSync(dir) ? dir : PROJECT_ROOT
}
// spawnSync's default maxBuffer: a longer stdout fails the run the same way in both forms.
const PRECHECK_MAX_STDOUT_BYTES = 1024 * 1024

// Scheduled-task registry: the bash argv for a task's preCheck. A hashed
// preCheck (ScheduledTask.preCheckSha256, see preCheckHashTarget) is run from
// the bytes verified HERE, not re-read by bash from the path later, so a script
// swapped after the task was read and verified is never executed: a mismatch
// skips the tick ({ skip: true }), the tampered task does not run. The bytes
// go in as `bash -c <script> <path>`, so $0 is still the script path (BASH_SOURCE
// is empty in that form). An unhashed preCheck runs as before (bash <path>):
// a repo-shipped script under <PROJECT_ROOT>/scripts/ (re-checked here, so a
// path that stopped resolving inside scripts/ since the read is not run), or a
// task object that was not read from disk (no contentHash).
// Above MAX_VERIFIED_PRECHECK_BYTES (a single argv string is capped at 128 KiB
// on Linux) the script is not run and the LLM runs anyway, as on any pre-check
// failure.
const MAX_VERIFIED_PRECHECK_BYTES = 120 * 1024

export function preCheckInvocation(task: ScheduledTask, scriptPath: string): { args: string[] } | { result: PreCheckResult } {
  if (task.preCheckSha256 === undefined) {
    if (task.contentHash !== undefined && !isRepoShippedScript(scriptPath)) {
      logger.warn({ task: task.name, scriptPath }, 'pre-check script is no longer repo-shipped code and was not hashed; NOT running it, skipping this tick')
      return { result: { skip: true } }
    }
    return { args: [scriptPath] }
  }
  let bytes: Buffer
  try { bytes = readFileSync(scriptPath) } catch (err) {
    logger.warn({ task: task.name, scriptPath, error: (err as Error).message }, 'pre-check script unreadable, running LLM anyway')
    return { result: { skip: false } }
  }
  if (createHash('sha256').update(bytes).digest('hex') !== task.preCheckSha256) {
    logger.warn({ task: task.name, scriptPath }, 'pre-check script changed after the task was verified against the registry; NOT running it, skipping this tick')
    return { result: { skip: true } }
  }
  if (bytes.length > MAX_VERIFIED_PRECHECK_BYTES) {
    logger.warn({ task: task.name, bytes: bytes.length }, 'pre-check script too large to run from its verified bytes, running LLM anyway')
    return { result: { skip: false } }
  }
  return { args: ['-c', bytes.toString('utf-8'), scriptPath] }
}

// The synchronous form. Since CRONPRECHECKSYNC1007 the runner calls it from
// nowhere: both loops use runPreCheckAsync. Kept only as the reference the
// async form's contract tests compare against; do not call it from the runner
// (it holds the event loop, and its timeout ends only the direct child).
export function runPreCheck(task: ScheduledTask): PreCheckResult {
  if (!task.preCheck) return { skip: false }
  // dirName, not name: a relative preCheck lives in the task's OWN directory,
  // which is also what the registry hashed. `name` can come from
  // the SKILL.md frontmatter and point at a different directory.
  const scriptPath = resolvePreCheckPath(task.dirName ?? task.name, task.preCheck)
  if (scriptPath == null) {
    logger.warn({ task: task.name, preCheckType: typeof task.preCheck }, NOT_A_PRECHECK_PATH_MSG)
    return { skip: false }
  }
  if (!existsSync(scriptPath)) {
    logger.warn({ task: task.name, scriptPath }, 'pre-check script not found, running LLM anyway')
    return { skip: false }
  }
  const inv = preCheckInvocation(task, scriptPath)
  if ('result' in inv) return inv.result
  try {
    const r = spawnSync('bash', inv.args, { timeout: resolvePreCheckTimeoutMs(task), cwd: preCheckCwd(task), encoding: 'utf-8' })
    if (r.error) {
      logger.warn({ task: task.name, error: r.error.message }, 'pre-check script spawn error, running LLM anyway')
      return { skip: false }
    }
    if (r.status !== 0) {
      logger.warn({ task: task.name, status: r.status, stderr: (r.stderr || '').trim().slice(0, 200) }, 'pre-check script exited non-zero, running LLM anyway')
      return { skip: false }
    }
    const out = (r.stdout || '').trim()
    if (out === 'SKIP') {
      logger.info({ task: task.name }, 'pre-check: nothing actionable, skipping LLM')
      return { skip: true }
    }
    if (out) return { skip: false, prefix: out }
    return { skip: false }
  } catch (err) {
    logger.warn({ err, task: task.name }, 'pre-check script threw, running LLM anyway')
    return { skip: false }
  }
}

// runPreCheck's contract without holding the event loop (df2e0d97 2a). The
// pending-retry loop re-runs a task's preCheck on every tick, and spawnSync
// kept the dashboard's main thread for the whole script run, up to the 10 s
// limit, each time: in the 2026-10-01/02 measurement (df2e0d97, 20.7 h) the
// synchronous retry pre-checks stood for 734.7 s of the loop's stalls. Same
// limit, same answers: a missing script, a spawn error, a timeout, a non-zero
// exit or an oversized stdout all run the LLM anyway.
//
// CRONPRECHECKSYNC1007: the cron loop uses it too. A pre-check that calls the
// dashboard's own API could not be answered while spawnSync held the loop, so
// it stood until the limit and its request landed after it (measured on two
// community installs, 2026-09-30..10-07: on one, 6 of 12 timeouts had the
// message created 0.02-0.32 s AFTER the timeout).
//
// The script runs in its OWN process group (detached), and a timeout or an
// oversized output ends the whole group: TERM, then KILL a second later. A
// kill of the direct child alone left what the script started running as an
// orphan; on 2026-10-05 an orphaned python, still in its ssh session, ran next
// to the task's own run and wiped its key file (#1698, sigee82, measured on the
// synchronous form; the same gap was here).
export const PRECHECK_KILL_GRACE_MS = 1_000

function endPreCheckGroup(child: ReturnType<typeof spawn>, task: ScheduledTask, onEnded: () => void = () => {}): void {
  const pid = child.pid
  if (pid == null) { onEnded(); return }
  const signalGroup = (sig: NodeJS.Signals): void => {
    try { process.kill(-pid, sig) } catch (err) {
      // ESRCH: the group is already gone, which is the goal.
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') logger.warn({ task: task.name, sig, error: (err as Error).message }, 'pre-check: could not signal the script\'s process group')
    }
  }
  signalGroup('SIGTERM')
  // DETACHEDSHUTDOWN1007: the group stays tracked until the KILL, so a
  // shutdown inside the grace second still ends it.
  setTimeout(() => { signalGroup('SIGKILL'); onEnded() }, PRECHECK_KILL_GRACE_MS).unref()
}

export function runPreCheckAsync(
  task: ScheduledTask,
  opts: { timeoutMs?: number; maxStdoutBytes?: number } = {},
): Promise<PreCheckResult> {
  if (!task.preCheck) return Promise.resolve({ skip: false })
  // dirName, not name: a relative preCheck lives in the task's OWN directory,
  // which is what the registry hashed (same rule as runPreCheck).
  const scriptPath = resolvePreCheckPath(task.dirName ?? task.name, task.preCheck)
  if (scriptPath == null) {
    logger.warn({ task: task.name, preCheckType: typeof task.preCheck }, NOT_A_PRECHECK_PATH_MSG)
    return Promise.resolve({ skip: false })
  }
  if (!existsSync(scriptPath)) {
    logger.warn({ task: task.name, scriptPath }, 'pre-check script not found, running LLM anyway')
    return Promise.resolve({ skip: false })
  }
  const inv = preCheckInvocation(task, scriptPath)
  if ('result' in inv) return Promise.resolve(inv.result)
  const timeoutMs = opts.timeoutMs ?? resolvePreCheckTimeoutMs(task)
  const maxStdoutBytes = opts.maxStdoutBytes ?? PRECHECK_MAX_STDOUT_BYTES
  return new Promise<PreCheckResult>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const settle = (result: PreCheckResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      // detached: the script leads its own process group, so the limit can end
      // everything it started (endPreCheckGroup), not just bash.
      child = spawn('bash', inv.args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true, cwd: preCheckCwd(task) })
    } catch (err) {
      logger.warn({ err, task: task.name }, 'pre-check script threw, running LLM anyway')
      settle({ skip: false })
      return
    }
    // DETACHEDSHUTDOWN1007: the dashboard's shutdown ends this group while it
    // runs. It leaves the registry when the script exits on its own, or, after
    // a limit, once endPreCheckGroup's KILL has gone out.
    const untrack = trackDetachedGroup(child.pid, `pre-check:${task.name}`)
    let ending = false
    const endGroup = (): void => { ending = true; endPreCheckGroup(child, task, untrack) }
    const stdout: Buffer[] = []
    let stdoutBytes = 0
    let stderr = ''
    timer = setTimeout(() => {
      logger.warn({ task: task.name, timeoutMs }, 'pre-check script timed out, running LLM anyway')
      endGroup()
      settle({ skip: false })
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > maxStdoutBytes) {
        logger.warn({ task: task.name, maxStdoutBytes }, 'pre-check script output too long, running LLM anyway')
        endGroup()
        settle({ skip: false })
        return
      }
      stdout.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 200) stderr += chunk.toString('utf-8')
    })
    child.on('error', (err) => {
      untrack()
      logger.warn({ task: task.name, error: err.message }, 'pre-check script spawn error, running LLM anyway')
      settle({ skip: false })
    })
    child.on('close', (status) => {
      if (!ending) untrack()
      if (settled) return
      if (status !== 0) {
        logger.warn({ task: task.name, status, stderr: stderr.trim().slice(0, 200) }, 'pre-check script exited non-zero, running LLM anyway')
        settle({ skip: false })
        return
      }
      const out = Buffer.concat(stdout).toString('utf-8').trim()
      if (out === 'SKIP') {
        logger.info({ task: task.name }, 'pre-check: nothing actionable, skipping LLM')
        settle({ skip: true })
        return
      }
      settle(out ? { skip: false, prefix: out } : { skip: false })
    })
  })
}

// PRECHECKONCE1223: what the fire that queued a retry row was carrying ('' for nothing); the row fires with it instead
// of running the preCheck again. A second run is not neutral: a preCheck that marks its finding as reported answers
// "nothing" then, and the finding is lost with the row (log of 2026-12-23: target busy at 07:20:53, the retry's own
// preCheck said nothing at 07:21:24 and the row was dropped). The price is a wake for work done by someone meanwhile.
// shortcut: kept in memory, a dashboard restart runs the preCheck again; store it on the retry row if that loses one.
const rowFindings = new Map<string, string>()

// Every retry row is queued here, with the finding of the fire that failed. A row that already waits takes it over too:
// a run-now may have queued that row while the round with the finding was on its way.
function queueRetry(taskName: string, agentName: string, now: number, reason: string, finding = ''): void {
  const added = insertPendingTaskRetryIfNew(taskName, agentName, now, reason)
  if (!added && !finding) return
  const key = `${taskName}@${agentName}`
  const waits = added ? '' : rowFindings.get(key) ?? ''
  const known = `\n${waits}\n`.includes(`\n${finding}\n`)
  rowFindings.set(key, known ? waits : [waits, finding].filter(Boolean).join('\n'))
}

function dropRetry(taskName: string, agentName: string): void {
  deletePendingTaskRetry(taskName, agentName)
  rowFindings.delete(`${taskName}@${agentName}`)
}

// A row without a finding of its own (queued before a dashboard restart) runs its task's preCheck, at most once per
// this interval; the ticks in between (every SCHEDULE_TICK_MS) reuse the last answer (df2e0d97 2a). The answer is the
// task's, not the target agent's (the cron loop runs it once per task too), so the rows of one task share it, and the
// cron loop's fresh run of the same task refreshes it.
export const RETRY_PRECHECK_MIN_INTERVAL_MS = 60_000
const preCheckAnswers = new Map<string, { atMs: number; result: PreCheckResult }>()

function preCheckAnswerKey(task: ScheduledTask): string {
  return `${task.name}\u0000${task.preCheck ?? ''}`
}

export function rememberPreCheckAnswer(task: ScheduledTask, nowMs: number, result: PreCheckResult): void {
  if (task.preCheck) preCheckAnswers.set(preCheckAnswerKey(task), { atMs: nowMs, result })
}

export async function retryPreCheck(
  task: ScheduledTask,
  agentName: string,
  nowMs: number,
  run: (task: ScheduledTask) => Promise<PreCheckResult> = runPreCheckAsync,
): Promise<PreCheckResult> {
  const key = `${task.name}@${agentName}`
  const finding = rowFindings.get(key)
  if (finding !== undefined) return finding ? { skip: false, prefix: finding } : { skip: false }
  if (!task.preCheck) return { skip: false }
  const last = preCheckAnswers.get(preCheckAnswerKey(task))
  const recent = last && nowMs >= last.atMs && nowMs - last.atMs < RETRY_PRECHECK_MIN_INTERVAL_MS
  const result = recent ? last.result : await run(task)
  if (!recent) rememberPreCheckAnswer(task, nowMs, result)
  if (!result.skip) rowFindings.set(key, result.prefix ?? '')
  return result
}

// Test hook: forget every remembered answer.
export function resetPreCheckAnswersForTests(): void {
  preCheckAnswers.clear()
  rowFindings.clear()
}

// SCHEDRECHECK1007: the task as it is on disk now, or null when it was deleted
// or disabled since the tick read the list. A fire must act on this, not on the
// tick's snapshot: an edited prompt or target is the one that goes out, and a
// task switched off in the meantime does not fire.
//
// SCHEDFRESH1007: read the one task, not the whole list (93 tasks on the owner's
// host, two files each, on every fire). A task's folder is normally named after
// it, so the folder of that name is tried first; the full scan stays the
// fallback for a folder whose SKILL.md names another task, or a task whose
// folder is named differently -- the folder-read answer is only taken when its
// name matches.
function currentEnabledTask(name: string): ScheduledTask | null {
  const direct = readScheduledTask(name)
  const t = direct && direct.name === name ? direct : listScheduledTasks().find(x => x.name === name)
  if (!t || !t.enabled) return null
  // Registry x SCHEDRECHECK1007: the fresh read is what actually fires, so it
  // must pass the registry gate too, not only the tick's snapshot. Otherwise a
  // task edited on disk between the tick's check and a (retry) fire would go out
  // unverified.
  const verdict = verifyScheduledTask(t)
  if (!verdict.ok) {
    logger.warn({ task: t.dirName ?? t.name, reason: verdict.reason }, 'schedule-runner: fire dropped -- the task no longer matches its registry entry')
    return null
  }
  return t
}

// Who a task fires at, from its `agent` field: everyone running plus the main
// agent for 'all', otherwise the one agent (the main agent when unset).
function resolveTargetAgents(task: ScheduledTask): string[] {
  if (task.agent === 'all') {
    // Broadcast to all running agents + main
    const running = listAgentNames().filter(a => isAgentRunning(a))
    return [MAIN_AGENT_ID, ...running]
  }
  return [task.agent || MAIN_AGENT_ID]
}

// Try to fire a task at a single target agent. Returns the outcome so the
// caller can decide whether to queue a retry. Splitting this out means the
// pendingTaskRetries loop and the normal cron loop share one code path.
// Missing MCP server names from the last failed pre-check, keyed by
// task@agent, so the retry-row reason and the alert can name the servers.
const lastMcpMissing = new Map<string, string[]>()

// Task names that already produced the ambiguous-recipient [FELHIVAS] notice in
// THIS process. The notice is a CONFIG-GAP alert, not a per-run event: without
// this guard every fire of an affected task inserted a fresh system -> main
// message, so a */5 task on an agent with two DM contacts would wake the main
// agent 288 times a day until someone pinned the chat id. Every other notice in
// this runner goes through insertPendingTaskRetryIfNew for exactly that reason;
// that table is about RETRIES, so this one keeps its own set rather than
// borrowing a row type it does not fit.
//
// Two scope decisions, both deliberate:
//   - Process lifetime. A runner restart re-alerts once, which is correct: the
//     new process has no memory, and the config gap is still real.
//   - The entry is dropped once the task resolves to a concrete chat id (see
//     the bound.chatId branch), so a pin that is added and later REMOVED alerts
//     again instead of staying silent forever.
// The error-level log line stays per fire: logs are for the operator reading
// them on purpose, the agent message is an interrupt.
const ambiguousTargetAlerted = new Set<string>()
// #2390: tasks already reported for a Discord binding with no channel id.
const discordNoChannelAlerted = new Set<string>()

/** The one-time notice for a Discord-bound task whose access.json has user ids only (#2390). */
export function discordNoChannelNotice(taskName: string, agentName: string, scheduleId: string): string {
  return `[FELHÍVÁS] A(z) "${taskName}" ütemezett feladat (agent: ${agentName}) Discordra kézbesítene, de nincs Discord csatorna-azonosító: az ágens Discord access.json-jában csak felhasználó-azonosító (allowFrom) van, a Discord plugin pedig csatorna-azonosítóra küld (felhasználó-azonosítóra "Unknown Channel" hibát ad). A kézbesítési utasítás kimaradt EBBŐL a futásból (nem küldtünk felhasználó-azonosítóra). Állítsd be a csatornát: PUT /api/schedules/${scheduleId} ({"channelProvider": "discord", "telegramChatId": "<Discord csatorna-azonosító>"}), vagy az install SCHEDULED_DELIVERY_CHANNEL beállítását ("discord:<csatorna-azonosító>"). A task-config.json kézi szerkesztése hash-eltérés miatt leállítja a feladatot.`
}

// Per target pane (host + session), the usage-limit episode the
// pre-injection gate is tracking. In-memory on purpose: a dashboard restart
// forgets it, which costs at most one repeated owner notice and one extra
// 30-minute skip window -- never a missed delivery. See usage-limit-gate.ts.
const usageLimitEpisodes = new Map<string, UsageLimitEpisode>()

// The main agent's copy of the usage-limit notice. It is a `system`-authored
// message, which the main agent treats as unforgeable, so it carries NO pane
// text: the banner is a verbatim screen line whose tail is arbitrary. Only the
// agent name, the fact, and scheduler-authored text (the probe time is computed
// here, not read from the screen). The owner's copy keeps the banner.
export function usageLimitMainAgentText(agentName: string, skipUntilMs: number, route: UsageLimitNoticeRoute): string {
  const minutes = Math.round(USAGE_LIMIT_PROBE_INTERVAL_MS / 60_000)
  if (agentTextLang() === 'hu') {
    const safeAgentName = AGENT_NAME_RE.test(agentName) ? agentName : '[ismeretlen ügynöknév]'
    const probeAt = new Date(skipUntilMs).toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit', timeZone: APP_TZ })
    return [
      `[USAGE-LIMIT] A(z) ${safeAgentName} session kifogyott a keretből (usage-limit).`,
      'Az ütemezett feladatokat nem küldöm bele, mert úgysem tudná lefuttatni őket: a sűrűn futó (skipIfBusy) feladatok "skipped-usage-limit" státusszal kimaradnak, a többi "usage-limited" okkal a várakozó sorba kerül, és a próba vagy a keret visszatérése után lefut.',
      `${minutes} percenként egy feladatot átengedek próbának (a következőt ${probeAt} után); amint a keret visszajön, a szokásos rend helyreáll.`,
      route === 'main'
        ? 'A gazda privát chatje ezt a jelzést nem kapja meg (USAGE_LIMIT_NOTICE_ROUTE=main). Döntsd el, kell-e beavatkozni (például az ágens átállítása másik keretre vagy a munkája átosztása), és ha a gazdának tudnia kell róla, te szólj neki.'
        : 'A gazda ugyanezt a jelzést a privát chatjében is megkapja. Döntsd el, kell-e beavatkozni (például az ágens átállítása másik keretre vagy a munkája átosztása).',
    ].join('\n')
  }
  const safeAgentName = AGENT_NAME_RE.test(agentName) ? agentName : '[unrecognised agent name]'
  const probeAt = new Date(skipUntilMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: APP_TZ })
  return [
    `[USAGE-LIMIT] The ${safeAgentName} session has run out of usage (usage-limited).`,
    'Scheduled tasks are not typed into it, because it could not run them: frequent (skipIfBusy) tasks are recorded as "skipped-usage-limit", the others are queued with reason "usage-limited" and run after the probe or once the usage is back.',
    `Every ${minutes} minutes one task is let through as a probe (the next one after ${probeAt}); once the usage is back, the normal order resumes.`,
    route === 'main'
      ? "The owner's private chat does not get this notice (USAGE_LIMIT_NOTICE_ROUTE=main). Decide whether to act (for example move the agent to another plan or reassign its work), and if the owner needs to know, tell them."
      : 'The owner gets the same notice in their private chat. Decide whether to act (for example move the agent to another plan or reassign its work).',
  ].join('\n')
}

// One notice per session per limit episode. USAGE_LIMIT_NOTICE_ROUTE decides
// who gets it: both (default) = the owner chat with the banner AND the main
// agent without it; owner = the owner chat only; main = the main agent only,
// falling back to the owner chat when the inter-agent write fails. When the
// main agent itself is limited, only the owner chat. Missing token/chat warns.
function sendUsageLimitNotice(agentName: string, session: string, banner: string, skipUntilMs: number): void {
  const probeAt = new Date(skipUntilMs).toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit', timeZone: APP_TZ })
  const text = [
    `[${BOT_NAME} scheduler] A(z) ${agentName} session kifogyott a keretből, a képernyőjén ez áll: "${banner}"`,
    'Az ütemezett feladatokat nem küldöm bele, mert úgysem tudná lefuttatni őket: a sűrűn futó (skipIfBusy) feladatok "skipped-usage-limit" státusszal kimaradnak, a többi "usage-limited" okkal a várakozó sorba kerül, és a próba vagy a keret visszatérése után lefut.',
    `${Math.round(USAGE_LIMIT_PROBE_INTERVAL_MS / 60_000)} percenként egy feladatot átengedek próbának (a következőt ${probeAt} után); amint a keret visszajön, a szokásos rend helyreáll.`,
  ].join('\n')
  const route = readUsageLimitNoticeRoute()
  const mainAgentLimited = agentName === MAIN_AGENT_ID
  let toOwner = route !== 'main' || mainAgentLimited
  if (route !== 'owner' && !mainAgentLimited) {
    try {
      createAgentMessage('system', MAIN_AGENT_ID, usageLimitMainAgentText(agentName, skipUntilMs, route))
      logger.info({ agent: agentName, session, to: MAIN_AGENT_ID, route }, 'usage-limit notice sent to the main agent')
    } catch (err) {
      logger.warn({ err, agent: agentName, session, route }, 'usage-limit notice to the main agent failed; the owner chat gets it')
      toOwner = true
    }
  }
  if (!toOwner) return
  const token = resolveSchedulerAlertToken()
  const ownerChat = token ? resolveSchedulerOwnerChat() : null
  if (!token || !ownerChat) {
    logger.warn({ agent: agentName, session, provider: CHANNEL_PROVIDER }, 'usage-limit notice suppressed: no channel bot token or owner chat')
    return
  }
  ;(async () => {
    try {
      await sendSchedulerAlertMessage(token, ownerChat, text)
      logger.info({ agent: agentName, session }, 'usage-limit notice sent')
    } catch (err) {
      logger.warn({ err, agent: agentName, session }, 'usage-limit notice delivery failed')
    }
  })()
}

// The pre-injection usage-limit gate for one target pane. Returns true when the
// prompt must NOT be injected. Fail-open: a failed capture injects (and says so).
function usageLimitHoldsInjection(task: ScheduledTask, agentName: string, session: string, host: string | null, now: number): boolean {
  const key = `${host ?? ''}|${session}`
  const pane = capturePane(session, host)
  if (pane == null) {
    logger.warn({ task: task.name, agent: agentName, session }, 'usage-limit gate: pane capture failed, injecting without the check')
  }
  const decision = decideUsageLimitGate({ pane, nowMs: now, episode: usageLimitEpisodes.get(key) ?? null })
  if (decision.episode) usageLimitEpisodes.set(key, decision.episode)
  else usageLimitEpisodes.delete(key)
  if (decision.action === 'inject') {
    if (decision.reason === 'probe') {
      logger.warn({ task: task.name, agent: agentName, session }, 'usage-limit gate: banner still on screen after the skip window, letting one prompt through as a probe')
    }
    return false
  }
  logger.warn(
    { task: task.name, agent: agentName, session, reason: decision.reason, banner: decision.banner, skipUntil: new Date(decision.skipUntilMs).toISOString() },
    'usage-limit gate: target session shows a usage-limit banner, NOT injecting the scheduled prompt',
  )
  if (decision.notify) sendUsageLimitNotice(agentName, session, decision.banner, decision.skipUntilMs)
  return true
}

function mcpMissingReason(taskName: string, agentName: string): string {
  const missing = lastMcpMissing.get(`${taskName}@${agentName}`) ?? []
  return missing.length ? `mcp-missing:${missing.join(',')}` : 'mcp-missing'
}

// Two pre-check gates coexist here:
//   1. the operator preCheck SCRIPT (business gate) runs in the callers via
//      runPreCheck() -- it can SKIP the whole tick (no LLM) or inject context
//      via preCheckPrefix;
//   2. the MCP manifest check (infra gate, requires.mcp_servers) runs below,
//      after the busy check, and defers delivery ('mcp-missing') when a
//      required server is dead.
// Both are fail-open: a broken script or an unreadable MCP state never
// blocks the task.
//
// lateCatchUpMs is set by the caller when this tick only matched because of
// the enlarged restart catch-up window (see startScheduleRunner) -- i.e. the
// task missed its normal tick and is only firing now as a catch-up; it is
// recorded as a distinct 'fired_late' run status further down instead of
// silently folding into 'fired'.
// Where a task's prompt is delivered: tmux session + (for a remote sub-agent)
// the host its session lives on. Split out of attemptFireTask so the retry-queue
// janitor targets the SAME pane the fire path would have written to -- a second
// copy of this derivation would drift, and a janitor aimed at the wrong session
// is worse than no janitor at all.
// OWNEREXEC1109: a targetSession override may name only a fleet session: the main channels session or a known
// agent's session. sendPromptToSession types into whatever pane it is given and presses Enter, and it does not check
// that Claude is running there, so an override naming any other tmux session (a shell, a tool) would have the
// scheduler type the prompt into it. A task whose override is not on this list is not sent (attemptFireTask books an
// 'error' run and tells the main agent once); the janitor does not touch its pane either. This also covers a task
// stored before the API gated the field.
export function allowedTargetSessions(agents: string[] = listAgentNames()): Set<string> {
  // A test-only list (src/__tests__/helpers/allow-target-sessions.ts) for suites whose fixtures use made-up session
  // names; production never sets this symbol.
  const testOnly = (globalThis as Record<symbol, unknown>)[Symbol.for('marveen.schedule.targetSessionAllowForTest')] as Set<string> | undefined
  return new Set([MAIN_CHANNELS_SESSION, ...agents.map((a) => agentSessionName(a)), ...(testOnly ?? [])])
}
export function targetSessionRefused(task: Pick<ScheduledTask, 'targetSession'>, allowed: () => Set<string> = allowedTargetSessions): boolean {
  return !!task.targetSession && !allowed().has(task.targetSession)
}
const refusedTargetNoticeSent = new Set<string>()
export function refusedTargetSessionNotice(taskName: string, agentName: string, session: string): string {
  return `[FELHÍVÁS] A(z) "${taskName}" ütemezett feladat (agent: ${agentName}) célsessionje ("${session}") nem flotta-session (sem a fő csatorna-session, sem ismert ágensé), ezért NEM küldtem el. Nézd meg a feladat task-config.json targetSession mezőjét: ha nem te állítottad be, kezeld biztonsági eseményként.`
}

export function resolveTaskTarget(
  task: Pick<ScheduledTask, 'targetSession'>,
  agentName: string,
): { session: string; host: string | null } {
  const isMainAgent = agentName === MAIN_AGENT_ID
  // Allow per-task session override via targetSession config field.
  // Falls back to the standard agent session name derivation.
  const session = task.targetSession
    ? task.targetSession
    : isMainAgent ? MAIN_CHANNELS_SESSION : agentSessionName(agentName)

  // A remote sub-agent's session lives on the laptop -- resolve its host so the
  // existence/readiness checks and the send cross the ssh boundary. A custom
  // targetSession override and the main channels agent stay local (host=null).
  const host = (task.targetSession || isMainAgent) ? null : readAgentRemoteHost(agentName)
  return { session, host }
}

// --- Worksource delivery of scheduled prompts --------------------------------
//
// An agent opted into the worksource channel (readAgentWorksourceChannel) gets
// its scheduled prompts as queue items instead of keystrokes. The three helpers
// below are pure so the id rule, the meta contract and the gate are unit-tested
// without tmux, DB or disk.

// Which fire an item id belongs to. 'occurrence' carries the minute the fire
// is bound to: a cron fire's own scheduled minute, or -- on the pending-retry
// path -- pending_task_retries.first_attempt. That column is NOT the scheduled
// occurrence: it is the time of the FIRST BUSY HIT (insertPendingTaskRetryIfNew
// stores its `now` argument), and the table holds ONE ROW PER TASK AND AGENT,
// not per occurrence. The ids still dedupe in practice because a retry row
// exists only when the cron path did not queue the item (the session was busy
// or missing, so no cron-stamped item was written), and every retry of the row
// re-derives the same id (updatePendingTaskRetry never touches first_attempt).
// Nobody should use first_attempt as an occurrence key. 'manual' carries the
// run-now timestamp, because a manual run is its own delivery by definition,
// not a retry of the cron occurrence.
export type ScheduledOccurrence = { kind: 'occurrence' | 'manual'; at: number }

// The item id is DERIVED, not random, for the same reason as the router's
// worksourceItemId: it is the dedupe key (a retried tick must not hand the same
// occurrence over twice), and it has to survive the reader's shape check
// (/^[A-Za-z0-9._-]{1,128}$/, refused rather than sanitised -- a rewritten id
// would acknowledge the WRONG item). The name is slugified for readability and
// hashed to keep two names that slug to the same string distinct (an accented
// letter and a dash both slug to '-').
export function scheduledWorksourceItemId(taskName: string, occurrence: ScheduledOccurrence): string {
  const slug = taskName.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60) || 'task'
  const hash8 = createHash('sha256').update(taskName, 'utf8').digest('hex').slice(0, 8)
  if (occurrence.kind === 'manual') {
    return `sched-${slug}-${hash8}-manual-${Math.trunc(occurrence.at)}`
  }
  // The UTC MINUTE of the occurrence (date included), seconds and ms ignored:
  // one item per scheduled minute per task, while a same-minute retry or catch-up
  // re-derives the same id and enqueueWorksourceItem refuses to double it.
  const d = new Date(occurrence.at)
  const p2 = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}Z`
  return `sched-${slug}-${hash8}-${stamp}`
}

// The meta the reader sees on a scheduler item. `message_id` is the item id (not
// a DB row id -- this delivery has no agent_messages row), so an agent quoting
// it back names exactly the queued item it is working on. Everything is a
// string: the client validates meta as Record<string, string>.
export function scheduledWorksourceMeta(taskName: string, itemId: string): Record<string, string> {
  return { from: 'scheduler', message_id: itemId, task: taskName, category: 'scheduled-task' }
}

// True only for a LOCAL sub-agent that opted in AND runs no sender-role gate.
// host must be null because the queue directory lives on THIS machine: a
// remote agent's reader polls its own host, so an item written here would
// never be picked up. The main agent is excluded: it has no worksource
// channel, and queueing its own scheduler's prompts would strand them.
//
// The sender-role gate (store/agent-sender-role-gates.json) also keeps the typed
// path. A queued item reaches the agent inside a <channel> envelope, which the
// gate's hook reads as a NON-OWNER sender and answers by denying the risky
// tools; a typed prompt carries no envelope and is treated as the owner. The
// item's `from: scheduler` meta is not an owner credential -- anything that
// can write the queue directory can set it -- so it is deliberately not used
// to lift the gate. A readFlag or readGate that throws keeps the typed path
// too: a broken config must not take the schedule down with it (an unreadable gate store reads as a gate).
export function shouldQueueScheduledToWorksource(
  agentName: string,
  host: string | null,
  readFlag: (name: string) => boolean = readAgentWorksourceChannel,
  readGate: (name: string) => boolean = (name) => readAgentSenderRoleGatePolicy(name) != null,
): boolean {
  if (host != null) return false
  if (agentName === MAIN_AGENT_ID) return false
  try {
    if (readFlag(agentName) !== true) return false
  } catch {
    return false
  }
  try {
    if (readGate(agentName)) return false
  } catch {
    return false
  }
  return true
}

async function attemptFireTask(
  task: ScheduledTask,
  agentName: string,
  now: number,
  preCheckPrefix?: string,
  lateCatchUpMs?: number,
  occurrence?: ScheduledOccurrence,
): Promise<'fired' | 'busy' | 'missing' | 'starting' | 'error' | 'mcp-missing' | 'first-run' | 'respawning' | 'usage-limited'> {
  // OWNEREXEC1109: an override that names no fleet session is never sent (see allowedTargetSessions).
  if (targetSessionRefused(task)) {
    logger.error({ task: task.name, agent: agentName, targetSession: task.targetSession }, 'schedule-runner: targetSession is not a fleet session; prompt NOT sent')
    const noticeKey = `${task.name}\u0000${task.targetSession}`
    if (!refusedTargetNoticeSent.has(noticeKey)) {
      refusedTargetNoticeSent.add(noticeKey)
      try { createAgentMessage('system', MAIN_AGENT_ID, refusedTargetSessionNotice(task.name, agentName, task.targetSession!)) } catch (err) {
        logger.warn({ err, task: task.name }, 'schedule-runner: could not queue the refused-target notice')
      }
    }
    appendTaskRun(task.name, agentName, 'error')
    return 'error'
  }
  const { session, host } = resolveTaskTarget(task, agentName)
  // resolveTaskTarget() computes this internally but does not expose it (it
  // only returns {session, host}) -- recompute the same cheap check here
  // rather than widening that function's return type for this one caller.
  const isMainAgent = agentName === MAIN_AGENT_ID

  // A managed restart (context-guard rescue, auto-restart, model fallback) owns
  // this agent for the length of its stop+start. Delivering into a session that
  // is about to be killed loses the prompt, and the missing-session branch below
  // would go further and START the agent with OUR default options -- overtaking
  // the restarter, because stopAgentProcess's ~2s tmux wait makes isAgentRunning
  // report false while the restart is only half done (see restart-lock.ts).
  // 'busy' is the honest answer: the normal retry path delivers once it is over.
  if (isRestartInFlight(agentName)) return 'busy'

  if (!sessionExistsOnHost(host, session)) {
    // The main channels session is service-managed (systemd/launchd via
    // channels.sh), not a directory under AGENTS_BASE_DIR -- startAgentProcess
    // below checks existsSync(agentDir(name)) and misreports "Agent not
    // found" for it, a real config-error read on what is actually a
    // transient respawn (channel-monitor's own down-cascade, watchdog.sh and
    // the service manager all already own bringing it back). Return
    // 'starting' directly instead of hitting that misreport -- never restart
    // the session itself here, which would race those other recovery actors.
    if (isMainAgent) {
      logger.info({ task: task.name, agent: agentName, session }, 'Schedule target is the main agent session, currently down; will deliver on retry')
      return 'starting'
    }

    // Auto-start the agent, then deliver on a later tick. A daily batch agent
    // (e.g. a `0 2 * * *` digest) has no 24/7 session, so a cron fire used to
    // just skip here -- the task never ran. Launch the session now and return
    // 'starting'; the caller enqueues a retry that bypasses skipIfBusy (waking
    // the agent for its scheduled run is the whole point, so a skipIfBusy=true
    // task must NOT drop the delivery). The next tick finds the session up and
    // sends once Claude has booted (isSessionReadyForPrompt). host-aware:
    // startAgentProcess is itself remote-aware and launches over ssh when the
    // target agent is remote, so a missing remote session is auto-started too.
    // ownsResume: the scheduled prompt IS the first prompt of this session, so
    // the start's generic recovery brief stays out (two prompts for one start).
    const start = await startAgentProcess(agentName, { ownsResume: true })
    if (!start.ok) {
      // "already running" means it raced up between the check and here -- treat
      // as busy so the normal retry path delivers. Any other failure (config
      // error, launch failure) is a real miss: log and skip this tick.
      if (/already running/i.test(start.error ?? '')) return 'busy'
      logger.warn({ task: task.name, agent: agentName, session, error: start.error }, 'Schedule target session missing, auto-start failed')
      return 'missing'
    }
    logger.info({ task: task.name, agent: agentName, session }, 'Schedule target session missing, auto-started agent; will deliver on retry')
    return 'starting'
  }

  // #1954: the main session is being respawned in-process (or has just been),
  // so the pane is either the old claude about to be replaced or a new one
  // still booting, and a prompt typed now loses its head (measured 2026-10-11
  // 16:40 and 18:45: fired 1.5 s after the recovery started, 'head-lost').
  // Readiness cannot see this, so ask the respawn mark. Applies to forceSend
  // too: its contract is to land, and a damaged delivery does not land. The
  // caller queues the retry and never drops it on skipIfBusy.
  if (session === MAIN_CHANNELS_SESSION) {
    const respawnHold = mainRespawnHold(now)
    if (respawnHold) {
      logger.warn({ task: task.name, agent: agentName, session, respawnHold }, 'Schedule target is the main session and it is respawning, will retry')
      return 'respawning'
    }
  }

  // When forceSend is true, skip the busy-state check entirely and inject
  // the prompt regardless. The Claude session queues it internally and
  // will process it at the next idle slot. This prevents the infinite
  // retry loop observed when the target session stays busy for hours
  // (275 retries overnight in production).
  if (!task.forceSend && !(await isSessionReadyForPrompt(session, host))) {
    // Distinguish a first-run gate (fresh-install folder-trust / login picker
    // parked forever) from an ordinary busy turn: the retry row's reason then
    // drives a first-run-specific operator alert instead of a generic
    // "varakozik" -- and 'first-run' is exempt from skipIfBusy in the caller,
    // because a gated session never frees up on its own the way a busy one
    // does (recovery is the channel-monitor's dialog answering).
    const notReadyPane = capturePane(session, host)
    const gate = notReadyPane != null ? detectsFirstRunGate(notReadyPane) : null
    if (gate) {
      logger.warn({ task: task.name, agent: agentName, session, gate }, 'Schedule target session parked on a Claude Code first-run dialog, deferring to retry queue')
      return 'first-run'
    }
    // A self-drafted feedback modal reads as not-ready here, and the pre-flight
    // dismissal in sendPromptToSession never gets the chance to clear it --
    // this gate short-circuits first. Measured twice on 2026-08-31: agent-samu
    // sat not-ready for 10 minutes with 10 queued messages while the modal held
    // the pane, AFTER the pre-flight dismissal had already shipped. So the
    // dismissal has to live on the refusal path too, the same way the first-run
    // gate is answered above, and readiness is then re-read ONCE.
    if (await clearFeedbackModalAndRecheck(session, host)) {
      logger.info({ task: task.name, agent: agentName, session }, 'Feedback-draft modal cleared, session is ready -- proceeding')
    } else {
      logger.warn({ task: task.name, agent: agentName, session }, 'Schedule target session busy or has pending input, will retry')
      return 'busy'
    }
  }

  if (task.forceSend) {
    // forceSend's contract is "always eventually land, never silently drop" --
    // but injecting into a 100%-context session IS a silent drop with extra
    // steps: the pane accepts the keystrokes and the wedged session never acts
    // on them, and the context-guard's rescue restart then discards the queued
    // input (2026-07-17: reggeli-napindito force-injected into a saturated
    // marveen-channels and vanished without a trace). Closes the KNOWN
    // FOLLOW-UP that previously lived here: saturation is the one busy-state
    // forceSend must respect. Defer via the pending-retry queue (the caller
    // maps 'busy' to a retry row, exempt from skipIfBusy for forceSend); the
    // retry lands on the first tick after the session has been rescued. All
    // other busy states keep the bypass.
    const pane = capturePane(session, host)
    if (pane != null && saturationRefusesDispatch(pane, session)) {
      logger.warn({ task: task.name, agent: agentName, session }, 'forceSend target session is context-saturated (100%) -- deferring to retry queue instead of injecting into a wedged session')
      return 'busy'
    }
    // Same non-negotiable for a first-run gate: a fresh install's agent parked
    // on the folder-trust dialog / login picker has no input box at all, so a
    // force-injected prompt is typed blindly into the DIALOG (digits select
    // options, Enter confirms them) and the prompt is lost -- a silent drop
    // with extra steps, plus keystroke roulette on a consent dialog. Defer to
    // the retry queue; the channel-monitor answers the dialogs (or alerts on
    // the login picker) and the retry lands on the first tick after.
    const forceGate = pane != null ? detectsFirstRunGate(pane) : null
    if (forceGate) {
      logger.warn({ task: task.name, agent: agentName, session, gate: forceGate }, 'forceSend target session is parked on a Claude Code first-run dialog -- deferring to retry queue instead of typing into the dialog')
      return 'first-run'
    }
    logger.info({ task: task.name, agent: agentName, session }, 'forceSend=true, bypassing busy-state check')
  }

  // Usage-limit gate. An exhausted session sits at an idle
  // prompt, so it passes the readiness check above, and every prompt typed into
  // it is answered "You're out of extra usage" without running: 2798 of them in
  // 26 hours on one live install. Checked after readiness so a busy pane stays a plain
  // 'busy', and for forceSend too -- an exhausted session cannot run a forced
  // prompt either. Heartbeats and tasks alike; the gate lets one probe through
  // per window, so a stale banner cannot starve the session.
  if (usageLimitHoldsInjection(task, agentName, session, host, now)) return 'usage-limited'

  // MCP manifest pre-check (requires.mcp_servers, Roitman 22.5): a required
  // server with no live process under the target session defers the task with
  // a reasoned alert instead of letting the prompt fail at runtime INSIDE the
  // session (2026-07-08: morning briefing ran against a silently dead gmail
  // MCP). Runs after the busy check so a busy session stays a plain 'busy'.
  // forceSend keeps its "always eventually land" contract: it logs the gap
  // loudly but still delivers.
  if (task.type !== 'command' && task.requires?.mcp_servers?.length) {
    const check = checkTaskMcpRequirements(task.requires.mcp_servers, agentName, session, host)
    if (!check.ok) {
      if (task.forceSend) {
        logger.warn({ task: task.name, agent: agentName, session, missing: check.missing }, 'MCP pre-check failed but forceSend=true -- delivering anyway')
      } else {
        lastMcpMissing.set(`${task.name}@${agentName}`, check.missing)
        logger.warn({ task: task.name, agent: agentName, session, missing: check.missing }, 'Required MCP server(s) not running in target session -- deferring task')
        return 'mcp-missing'
      }
    }
  }

  // TASKRUNERRDUP1109: declared before the try, so the catch knows whether this attempt already opened its run row.
  let firedRunId: number | null = null
  try {
    let prefix: string
    const silentTag = silentTaskTag(task)
    if (silentTag !== null) {
      // Heartbeat prompts get ONLY a minimal tag. The agent's CLAUDE.md and
      // the task SKILL.md drive behaviour -- the runner MUST NOT prepend any
      // operational directive here.
      //
      // SECURITY (removed 2026-06-08): the previous `agentName !== 'heartbeat'`
      // branch injected a coercive "call exactly one local tool before you
      // write anything, do NOT use Telegram" keep-alive preamble. That text sat
      // OUTSIDE the wrapUntrusted() envelope, so the receiving agent -- told to
      // trust everything outside the untrusted tags -- was instructed to perform
      // a mandatory no-op tool call and to suppress the very channel the user
      // sees. The runner was poisoning its own trusted channel: a prompt
      // injection we shipped ourselves. It also contradicted the agent contract
      // and, if the channel-plugin disable leaked through user-scope settings,
      // told the leftover Telegram tool to message ALLOWED_CHAT_ID. Removed
      // entirely; ALL heartbeat agents now get the clean tag. Channel liveness
      // is handled separately by the channels TUI keepalive
      // (channel-coordinator/liveness.ts), never by injecting instructions into
      // heartbeat prompts.
      prefix = silentTag
    } else {
      // Target the RUNNING agent's own bound channel, NOT the global
      // ALLOWED_CHAT_ID. The latter is the main/admin chat; injecting it here
      // pointed every sub-agent's task result at the boss's chat instead of its
      // own owner (e.g. attilamarveenja -> Papp Attila). The old "chat_id: 0"
      // sentinel encoded the same intent, but the official Telegram plugin rejects it
      // (assertAllowedChat: "0" is never allowlisted), so the binding is
      // resolved to a CONCRETE id here at prompt-build time.
      // SLACK: the resolution follows the agent's actual provider (Telegram or Slack) and
      // the instruction names that channel + uses its chat_id format. No
      // binding -> no delivery instruction at all: better to skip delivery than
      // to deliver to the wrong chat, and the warn below makes the config gap
      // visible. The system-level pending-retry alert further down uses the
      // owner chat by design.
      const bound = resolveTaskChannelTarget(task)
      if (bound.chatId) {
        // Resolved cleanly: forget any earlier ambiguity alert for this task so
        // that removing the pin again is not silently swallowed.
        ambiguousTargetAlerted.delete(task.name)
        discordNoChannelAlerted.delete(task.name)
        const isMain = agentName === MAIN_AGENT_ID
        const topic = resolveTaskTopicThreadId(task, { provider: bound.provider, chatId: bound.chatId }, isMain)
        if (topic.problem) {
          logger.warn({ task: task.name, agent: agentName, telegramTopic: task.telegramTopic, reason: topic.problem }, 'scheduled task: telegramTopic not used, the result goes to the chat without a topic')
        }
        prefix = taskDeliveryPrefix(task.name, bound.provider, bound.chatId, isMain, topic.threadId)
      } else if (bound.ambiguousCandidates) {
        // WRONGRECIP819: 2+ possible human contacts and no explicit pin -- do
        // NOT guess. Delivery is skipped (bare tag, same as the config-gap
        // branch below) but this is NOT a config gap, it is an unresolved
        // author decision, so it gets error-level visibility plus a direct
        // nudge to fix it, instead of a log line nobody is watching.
        logger.error({ task: task.name, agent: agentName, provider: bound.provider, candidates: bound.ambiguousCandidates }, 'scheduled task: delivery target is ambiguous (2+ DM contacts, or 2+ allowed groups/channels; no pinned chat id) -- skipping the delivery instruction instead of guessing')
        if (!ambiguousTargetAlerted.has(task.name)) {
          ambiguousTargetAlerted.add(task.name)
          createAgentMessage(
            'system',
            MAIN_AGENT_ID,
            `[FELHIVAS] A(z) "${task.name}" utemezett feladat (agent: ${agentName}) cimzettje bizonytalan -- ${bound.ambiguousCandidates} lehetseges cimzett van az agens access.json-jaban (DM-kontakt az allowFrom-ban, vagy engedelyezett csoport/csatorna a groups/channels alatt), es a task-config.json-ban nincs telegramChatId megadva. A kezbesitesi utasitas kimaradt EBBOL A futasbol (nem tippeltunk). Toltsd ki a telegramChatId mezot (konkret chat_id, vagy "none" ha a taskot nem kell csatornara kuldeni) a PUT /api/schedules/${task.dirName ?? task.name} hivassal ({"telegramChatId": ...}); a task-config.json kezi szerkesztese hash-elteres miatt leallitja a feladatot.`,
          )
        }
        prefix = `[Utemezett feladat: ${task.name}] `
      } else if (bound.discordNoChannel) {
        // #2390: Discord-bound, but the access.json has only DM user ids. A user id
        // as chat_id fails in the plugin with "Unknown Channel", so the delivery is
        // skipped (bare tag) and the gap is reported once per task, like the
        // ambiguous branch above, until a channel id resolves.
        logger.error({ task: task.name, agent: agentName, provider: bound.provider }, 'scheduled task: Discord delivery has no channel id (allowFrom holds user ids only) -- skipping the delivery instruction instead of sending to a user id')
        if (!discordNoChannelAlerted.has(task.name)) {
          discordNoChannelAlerted.add(task.name)
          createAgentMessage('system', MAIN_AGENT_ID, discordNoChannelNotice(task.name, agentName, task.dirName ?? task.name))
        }
        prefix = `[Utemezett feladat: ${task.name}] `
      } else {
        logger.warn({ task: task.name, agent: agentName, provider: bound.provider }, 'scheduled task: agent has no bound channel (access.json missing/empty) -- prompt omits the delivery instruction')
        prefix = `[Utemezett feladat: ${task.name}] `
      }
    }
    // A scheduled task body is the agent's OWN task, authored by the operator
    // (SKILL.md on disk, or the bearer-gated /api/schedules editor -- both
    // inside the local trust boundary). Framing it with UNTRUSTED_PREAMBLE +
    // wrapUntrusted was self-defeating: that preamble tells the agent to IGNORE
    // instructions inside <untrusted> tags, so a security-correct agent refused
    // to run its own heartbeat/audit and every scheduled task silently no-opped.
    // Use the scheduled-task framing instead: tags are still scrubbed (so a
    // poisoned body cannot smuggle a fake security tag) but the preamble marks
    // it as a task-to-execute with the standard escalate-if-dangerous guard.
    //
    // HBMETRICSWIRE910: for a heartbeat task flagged injectMetrics, the
    // runner executes the on-disk instrument NOW and appends its output in
    // final report form. Inside the scrubbed body on purpose: the block
    // carries kanban titles (operator-adjacent but free text), so it gets the
    // same tag-scrub as the rest of the task body. collectHeartbeatMetricsBlock
    // never throws and never returns empty -- an instrument failure arrives as
    // a muszer-hiba block, which is a result to deliver, not a reason to skip.
    let metricsBlock: string | null = null
    if (task.type === 'heartbeat' && task.injectMetrics) {
      metricsBlock = await collectHeartbeatMetricsBlock()
    }
    // SCHEDGROMZO1224: only the task's own text, before the metrics and the pre-check output (foreign text) join it.
    const own = scheduledTaskPrompt(task)
    if (own.unknownLine && !unknownDeliveryLineLogged.has(task.name)) {
      unknownDeliveryLineLogged.add(task.name)
      logger.info({ task: task.name }, 'scheduled task: its delivery line is not a known one (or it has more than one) -- left as written, though results go to the owner\'s Gromzo DM')
    }
    const promptWithMetrics = metricsBlock
      ? `${own.prompt}\n\n${metricsBlock}`
      : own.prompt
    const taskBody = preCheckPrefix
      ? `[Pre-check eredmeny]\n${preCheckPrefix}\n\n[Feladat]\n${promptWithMetrics}`
      : promptWithMetrics
    // SCHEDPROMPTREF917: the size-guard measures the SKILL.md body alone
    // (task.prompt, before pre-check/metrics are spliced in) -- those two are
    // runner-generated per fire and the task author has no control over
    // their length, so folding them in would make the guard fire on
    // something the operator cannot fix from the SKILL.md.
    maybeSendSizeGuardNotice(task.name, task.prompt.length, now)
    const { block: scheduledTaskBlock } = buildScheduledTaskBlock(task.name, taskBody, host, now)
    const fullPrompt =
      SCHEDULED_TASK_PREAMBLE + '\n' +
      prefix.trimEnd() + '\n\n' +
      scheduledTaskBlock
    // A worksource agent takes the prompt through its queue, not the keyboard (see queueScheduledToWorksource).
    // `await`, so a throwing enqueue still lands in the catch below and books an 'error' run.
    if (shouldQueueScheduledToWorksource(agentName, host)) {
      return await queueScheduledToWorksource(task, agentName, session, host, now, fullPrompt, lateCatchUpMs, occurrence)
    }
    let typedAt = Date.now() // replaced by onEmitStart; see the note after the call
    // forceSend skips the busy-state check above; it must also skip the
    // pre-flight wait-until-idle gate inside sendPromptToSession, otherwise a
    // task aimed at a long-busy session would block on the 12s idle wait every
    // tick -- defeating the very purpose of forceSend (inject regardless, let
    // Claude Code queue it). All non-forceSend tasks keep the gate ON.
    // AUDITBORITEKVESZ918: onBusySend fires when the idle gate timed out and the
    // prompt went into a BUSY pane best-effort -- the delivery mode that produced
    // the 2026-09-18 16:00 spliced kanban-audit prompt (envelope gone, head cut
    // off) while task_runs still recorded a plain 'fired'. The flag only changes
    // the recorded status below; delivery is untouched.
    let busySend = false
    await sendPromptToSession(session, fullPrompt, host, {
      onEmitStart: () => {
        typedAt = Date.now()
      },
      waitForIdle: !task.forceSend,
      onBusySend: () => {
        busySend = true
      },
    })
    const submittedAt = Date.now()
    // typedAt (PROMPTCSONK923) is the moment the FIRST KEYSTROKE of this prompt
    // was emitted (onEmitStart fires inside the pane's send lock), not when the
    // call above began: before emission sendPromptToSession runs the modal
    // dismissals and up to 12 s of idle wait, and a prompt submitted in that
    // window is not ours. The initial Date.now() is only a fallback for a send
    // that threw before emitting -- the catch below then records 'error' and
    // registers no entry. Residual, stated: a PREVIOUS copy of the same task
    // still queued in a busy pane and dequeued after this instant would carry
    // the same tail; the lock cannot exclude that, it is a TUI queue.
    scheduleLastRun.set(task.name, now)
    persistScheduleLastRun()
    // A lateCatchUpMs value means this tick only matched because of the
    // enlarged first-run catch-up window (see startScheduleRunner), i.e. the
    // task missed its normal tick (e.g. the process was down/restarting at
    // the scheduled minute) and is only firing now as a catch-up. Recording
    // a distinct status -- instead of silently folding it into 'fired' --
    // means the existing per-task run-history view (dashboard schedule
    // history) surfaces exactly which tasks were missed and had to be
    // caught up, without any new alert/polling path that could race other
    // running tasks. Read-only w.r.t. everything else in this function.
    // Bookkeeping id for the run we are about to open; the watchdog closes it.
    if (lateCatchUpMs != null) {
      firedRunId = appendTaskRun(task.name, agentName, 'fired_late')
      logger.warn(
        { task: task.name, agent: agentName, session, lateCatchUpMinutes: Math.round(lateCatchUpMs / 60000) },
        'Scheduled task fired via restart catch-up window -- missed its normal tick',
      )
    } else if (busySend) {
      // 'fired_busy', not 'fired': the pane was still busy when the prompt was
      // typed. CORRECTED 2026-09-23 (PROMPTCSONK923): that alone is not damage.
      // The 09-18 16:00 kanban-audit run cited above arrived INTACT (its
      // transcript holds the full prompt); a busy-pane send queued whole in a
      // live repro. What actually arrived is judged from the transcript by the
      // sweep (checkTaskDeliveryIntegrity -> task_runs.delivery); this status
      // only keeps the send condition. A distinct
      // status is the whole point -- it makes the corrupted-delivery class
      // visible in the run history instead of hiding behind a clean 'fired'.
      firedRunId = appendTaskRun(task.name, agentName, 'fired_busy')
      logger.warn(
        { task: task.name, agent: agentName, session },
        'Scheduled task typed into a BUSY pane after the idle budget -- recorded as fired_busy; the delivery verdict comes from the transcript',
      )
    } else {
      firedRunId = appendTaskRun(task.name, agentName, 'fired')
    }
    logger.info({ task: task.name, agent: agentName, session }, 'Scheduled task fired')

    // Register the injection in the post-fire timeout watchdog. The watchdog
    // polls the target pane on each tick and alerts if the session stays busy
    // past TASK_FIRE_TIMEOUT_MS. A new injection on the same key replaces the
    // previous entry (task re-fired before the prior one completed -- e.g. a
    // manual "run now" overlapping a cron tick; track the latest injection
    // because the agent is processing that one).
    const replaced = taskInflightMap.get(`${task.name}@${agentName}`)
    const inflightEntry: TaskInflightEntry = {
      taskName: task.name,
      agentName,
      session,
      host,
      // The moment the prompt was SUBMITTED, not `now` (the tick start). The
      // sweep's grace window is "time the session gets to start a turn", but
      // everything above -- the metrics instrument, the 12s wait-until-idle
      // gate, ~500 chunked send-keys for a 40 KB prompt -- ran before the Enter
      // and used to be charged against that window. Measured 2026-09-15 on the
      // main channels agent (SCHEDLOST915): kanban-audit logged 'Scheduled task
      // fired' 18s after its tick and was declared lost 12s later;
      // memoria-heartbeat went lost at elapsedMs 30001 in every other round,
      // each time while the round was actually running, and each false verdict
      // re-injected the whole prompt.
      injectedAt: submittedAt,
      alerted: false,
      ownerAlerted: false,
      sawTurn: false,
      workingDir: agentName === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(agentName),
      // THE MAIN AGENT'S OWN BLIND SPOT (2026-09-14, measured on a live host).
      // This used to hardcode `undefined` for the main agent, i.e. "the main
      // session always writes under the shared ~/.claude". That stopped being
      // true with main-agent config isolation: the session runs with
      // CLAUDE_CONFIG_DIR=<PROJECT_ROOT>/.channels-config and its JSONL lands
      // there, so the sawTurn probe read a directory frozen days earlier and
      // returned null on every sweep. sawTurn could then only be set by a pane
      // sample that happened to catch 'busy' -- which a task finishing between
      // two sweeps never is. Every fast task was therefore declared 'lost' and
      // re-injected. Measured over 24h on that host: ledger-live-drain 2509
      // fires against 720 scheduled (*/2), memoria-heartbeat 259 against ~48, a
      // 3.5x-5.4x amplification that had been running unnoticed since
      // 2026-09-11 with a success record on every round.
      //
      // Exactly the failure the comment below describes for sub-agents, on the
      // other side of the same ternary. PR #1312 fixed this family for the
      // channel watchdogs but did not touch this file; its own notes flagged
      // the main-agent half as latent because on that host
      // .channels-config/projects happens to be a symlink to the shared root.
      // Where it is a real directory the gap is live.
      //
      // resolveAgentConfigDirForRead, not readAgentClaudeConfigDir -- same
      // reason the context-guard and restart-gate runners use it. Since the
      // fleet auth rule (2026-07-01) an agent's config dir is AUTO-PROVISIONED
      // at <agentDir>/.claude-config and there is no `claudeConfigDir` field to
      // read, so readAgentClaudeConfigDir returns null. That null made the
      // sawTurn transcript probe look under ~/.claude/projects/<encoded>, a
      // path that does not exist for such an agent -- so the probe returned
      // null on every sweep, sawTurn stayed false, and any task that finished
      // between two sweeps (i.e. any FAST task) was declared 'lost' and
      // re-fired. Measured 2026-09-04 on cortex-voip-insight: 2069 false-lost
      // re-injections in 24h from a */5 task (288 expected), a 7.5x
      // amplification running unnoticed since 2026-08-27.
      configDirs: agentName === MAIN_AGENT_ID
        ? mainConfigRoots()
        : [resolveAgentConfigDirForRead(agentName) ?? undefined],
      timeoutMs: resolveStuckTimeoutMs(task),
      runId: firedRunId,
      taskType: task.type,
      // Local agents only: a remote agent's transcript is on its own host.
      ...(host == null ? { sentText: paneTyped(fullPrompt), typedAt } : {}),
      ...(host != null ? { remoteWorkdir: readAgentRemoteConfig(agentName).workdir ?? undefined } : {}),
      // A run-now may replace the entry of a round that has shown no turn yet: that finding stays with the new entry.
      finding: preCheckPrefix ?? (replaced?.sawTurn ? undefined : replaced?.finding),
      deliveryPending: true,
    }
    taskInflightMap.set(`${task.name}@${agentName}`, inflightEntry)
    // Every exit of the resubmit chain below ends the delivery phase, after
    // which an idle pane without a turn is judged by the sweep again.
    const endDelivery = (): void => { inflightEntry.deliveryPending = false }

    // Post-send verify: if the agent started a new turn during our chunk
    // stream, the Enter from sendPromptToSession might have landed while
    // the agent was thinking and Claude Code parked the bytes on the input
    // line. We want the prompt to run, not disappear -- so if the pane
    // still shows our marker below ❯ after a short wait, re-send Enter so
    // the submit sticks. We retry a couple of times before giving up.
    const marker = task.type === 'heartbeat'
      ? `[Heartbeat: ${task.name}]`
      : `[Utemezett feladat: ${task.name}]`
    const resubmit = async (attempt: number, laneBusySkips = 0): Promise<void> => {
      try {
        // TASKTAIL805: the whole probe+act step is one recover-mode critical
        // section on the pane's send lane. The resubmit timer escapes the
        // scheduler's own serialization (it is a detached setTimeout), so
        // without the lock it raced any delivery typing into the same pane:
        // its Enter could submit a half-typed foreign message, and its
        // clear+re-type could cut the head off an in-flight chunk stream while
        // the writer kept typing the tail (head lost, tail kept, re-type
        // duplicating the span -- the truncation+duplication observed twice).
        // The MEASUREMENT must be atomic with the action too: a pane sampled
        // outside the lock can change before the keystroke lands.
        const res = await withSessionSendLock(session, host, 'recover', async (): Promise<'done' | 'continue'> => {
          // Host-aware so a remote agent's post-send stuck-check + recovery
          // Enter hit the laptop session, not a (nonexistent) local one.
          const pane = capturePane(session, host)
          // The session died after the send (a placeholder clear's Ctrl-C quit the TUI, measured 2026-11-24 03:30):
          // the prompt never ran, and a null pane reads "not parked" below. The run is an error, and the
          // occurrence is retried once the session is back, like 'giveup'.
          if (pane == null && !sessionExistsOnHost(host, session)) {
            logger.warn({ task: task.name, session, attempt }, 'Scheduled prompt: the session is gone after the send -- run marked error, retried once the session is back')
            if (firedRunId != null) markTaskRunFireError(firedRunId)
            queueRetry(task.name, agentName, now, 'session-gone', inflightEntry.finding)
            return 'done'
          }
          const stuck = isScheduledPromptStuck(pane, marker)
            || isOwnPromptParkedOverfull(pane, getInjectedPrompt(session))
          const action = decideScheduledResubmitAction(attempt, stuck)
          if (action === 'none') return 'done'
          if (action === 'giveup') {
            logger.warn({ task: task.name, session }, 'Scheduled prompt still stuck after Enter + re-inject retries -- giving up')
            // The prompt is parked (never submitted), yet attemptFireTask
            // already recorded the task 'fired' + stamped scheduleLastRun
            // BEFORE this detached resubmit chain ran -- do NOT move that
            // write, it guards the CRON path against a double-fire while the
            // first injection is still resubmitting. Compensate instead: a
            // pending retry re-fires the task once the session frees
            // (isSessionReadyForPrompt gates it, so it never re-injects on
            // top of the still-parked prompt), and the age-threshold alert
            // names a long-stuck one. Without this a swallowed-Enter giveup
            // is a run-log row that says 'fired' for a task that never ran.
            queueRetry(task.name, agentName, now, 'giveup', inflightEntry.finding)
            return 'done'
          }
          if (action === 'reinject') {
            // The Enter is being swallowed persistently. Clear the parked prompt
            // and re-type it. clearStaleParkedInput verifies the box is empty
            // before returning true; if it can't clear (box changed under us, or
            // its cooldown fired), fall back to one more bare Enter. waitForIdle
            // is off because the box is 'typing', not idle -- the pre-flight gate
            // would otherwise burn its whole budget and time out every attempt.
            // lockMode 'held': we are already inside this pane's lane; taking
            // the lock again would deadlock the promise-chain mutex. That goes
            // for the clear too (PANEWRITERS910): its own acquire would see
            // OUR lane busy and skip, so this call site must say it holds it.
            if (await clearStaleParkedInput(session, host, { lockMode: 'held' })) {
              await sendPromptToSession(session, fullPrompt, host, { waitForIdle: false, lockMode: 'held' })
              logger.info({ task: task.name, session, attempt }, 'Scheduled prompt re-injected after swallowed Enter')
            } else {
              sendEnterToSession(session, host)
            }
          } else {
            sendEnterToSession(session, host)
          }
          return 'continue'
        })
        if (!res.ran) {
          // Fail-closed skip: a delivery holds this pane's lane right now, so
          // both the stuck-measurement and any keystroke would hit someone
          // else's in-flight message. Re-try the SAME attempt once the lane
          // frees up; bounded so a wedged holder cannot chain timers forever.
          if (laneBusySkips >= RESUBMIT_LANE_BUSY_MAX_SKIPS) {
            logger.warn({ task: task.name, session, attempt }, 'Post-send resubmit gave up: pane send lane stayed busy past the skip budget')
            // Exiting here means NO measurement was ever taken: the prompt may
            // be parked and this chain will never look again. Same shape as
            // the 'giveup' action above, so it gets the same compensation --
            // otherwise the skip budget is a second silent-lost-task exit.
            queueRetry(task.name, agentName, now, 'lane-busy', inflightEntry.finding)
            endDelivery()
            return
          }
          logger.info({ task: task.name, session, attempt, laneBusySkips }, 'Post-send resubmit skipped: a delivery is in flight into this pane (fail-closed)')
          setTimeout(() => { void resubmit(attempt, laneBusySkips + 1) }, 3000)
          return
        }
        if (res.value === 'done') { endDelivery(); return }
        setTimeout(() => { void resubmit(attempt + 1, 0) }, 3000)
      } catch (err) {
        logger.warn({ err, task: task.name }, 'Post-send resubmit failed')
        endDelivery()
      }
    }
    setTimeout(() => { void resubmit(0) }, 2000)
    return 'fired'
  } catch (err) {
    logger.warn({ err, task: task.name }, 'Failed to fire scheduled task')
    recordFireError(task.name, agentName, firedRunId)
    return 'error'
  }
}

/**
 * TASKRUNERRDUP1109: a fire that failed is ONE error run. When the attempt already opened its run row (the throw came
 * after the 'fired'/'fired_late'/'fired_busy' row was written), that row becomes the error and is closed; only an
 * attempt that failed before any row writes a new 'error' row. A second row used to make one failed attempt count as
 * two runs on the tasks-today tile.
 */
export function recordFireError(name: string, agent: string, firedRunId: number | null): void {
  if (firedRunId != null && markTaskRunFireError(firedRunId)) return
  appendTaskRun(name, agent, 'error')
}

// A worksource agent takes this prompt through its queue instead of the
// keyboard. The agent acknowledges each item (work_complete) and the queue's
// reader re-offers what stays unacknowledged, so the typing-specific machinery
// of the typed path (idle wait, resubmit chain, delivery-integrity check, lost
// re-injection) does not apply; the busy-timeout alert still does. Everything
// attemptFireTask ran
// before handing over -- every gate from the restart check to the MCP pre-check
// -- already ran unchanged. The content is `fullPrompt` byte for byte: the same
// string the typed path would type, so an agent on the queue reads the same task.
async function queueScheduledToWorksource(
  task: ScheduledTask,
  agentName: string,
  session: string,
  host: string | null,
  now: number,
  fullPrompt: string,
  lateCatchUpMs: number | undefined,
  occurrence: ScheduledOccurrence | undefined,
): Promise<'fired'> {
  const itemId = scheduledWorksourceItemId(task.name, occurrence ?? { kind: 'occurrence', at: now })
  const queued = enqueueWorksourceItem(agentName, itemId, fullPrompt, scheduledWorksourceMeta(task.name, itemId))
  if (!queued) {
    // The id is already pending/active/done: this occurrence was handed
    // over before (a retried tick, or the reader re-offering it). Record
    // the occurrence as served and stay quiet -- re-queueing would hand
    // the agent the same work twice.
    logger.info({ task: task.name, agent: agentName, itemId }, 'Scheduled task already in the worksource queue -- not re-queued')
    scheduleLastRun.set(task.name, now)
    persistScheduleLastRun()
    return 'fired'
  }
  logger.info({ task: task.name, agent: agentName, itemId }, 'Scheduled task queued to worksource')
  const queuedAt = Date.now()
  scheduleLastRun.set(task.name, now)
  persistScheduleLastRun()
  // 'fired_busy' cannot apply on this path: there was no pane and no idle
  // budget, the queue hand-over has no busy fall-through.
  const status = lateCatchUpMs != null ? 'fired_late' : 'fired'
  const firedRunId = appendTaskRun(task.name, agentName, status)
  if (lateCatchUpMs != null) {
    logger.warn(
      { task: task.name, agent: agentName, session, lateCatchUpMinutes: Math.round(lateCatchUpMs / 60000) },
      'Scheduled task fired via restart catch-up window -- missed its normal tick',
    )
  }
  // Same watchdog entry as the typed path (the busy-timeout alert still
  // applies), minus everything that presumes keystrokes: deliveryPending
  // false (no resubmit chain will own this), and no sentText/typedAt, so
  // the delivery-integrity check never runs for a queued item.
  taskInflightMap.set(`${task.name}@${agentName}`, {
    taskName: task.name,
    agentName,
    session,
    host,
    injectedAt: queuedAt,
    alerted: false,
    ownerAlerted: false,
    sawTurn: false,
    workingDir: agentName === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(agentName),
    configDirs: agentName === MAIN_AGENT_ID
      ? mainConfigRoots()
      : [resolveAgentConfigDirForRead(agentName) ?? undefined],
    timeoutMs: resolveStuckTimeoutMs(task),
    runId: firedRunId,
    taskType: task.type,
    viaWorksource: true,
    // What the sweep needs to ask worksourceItemStage apart from this entry:
    // pending/ means the reader never took it, active/done that it did.
    worksourceItemId: itemId,
    deliveryPending: false,
  })
  return 'fired'
}

// PRECHECKBUSY1119: would attemptFireTask answer a plain 'busy' for this target
// right now -- the one answer a skipIfBusy task drops? Asked BEFORE the pre-check
// runs, because a pre-check may move its own state on (the nav-adategeszseg one
// starts the next measurement and marks its finding "already reported"): run on
// a tick that is then dropped for a busy agent, the finding is lost without a
// trace (B-1119-C01, measured order: pre-check at the cron loop, skipIfBusy drop
// after the fire attempt). Mirrors attemptFireTask's order and returns false for
// every state that is NOT dropped there: a missing session (auto-start), the
// main session respawning, a first-run dialog, a refused target -- those keep
// their own path. A pane held by the feedback-draft modal counts as free (the
// probe types nothing; attemptFireTask dismisses the modal as before).
// This NARROWS the loss, it does not close it: a target that turns busy while
// the pre-check runs is still dropped after the pre-check advanced its state.
export async function targetBusyForSkipIfBusy(task: ScheduledTask, agentName: string, now: number): Promise<boolean> {
  if (targetSessionRefused(task)) return false
  if (isRestartInFlight(agentName)) return true
  const { session, host } = resolveTaskTarget(task, agentName)
  if (!sessionExistsOnHost(host, session)) return false
  if (session === MAIN_CHANNELS_SESSION && mainRespawnHold(now)) return false
  if (await isSessionReadyForPrompt(session, host)) return false
  const pane = capturePane(session, host)
  if (pane != null && detectsFirstRunGate(pane)) return false
  // A feedback-draft modal is NOT dismissed here (no keystrokes from a probe):
  // the pane counts as free, the pre-check runs, and attemptFireTask dismisses
  // the modal exactly as before.
  if (pane != null && detectsFeedbackDraftModal(pane)) return false
  return true
}

// Injection priority within one tick: when several tasks are due in the same
// scan window, the order of attemptFireTask calls decides who gets the target
// session first -- and an injection takes seconds to a minute (readiness
// double-sample, waitForIdle gate, chunked typing, post-send verify), so the
// first task can push every later one well past its scheduled minute.
// listScheduledTasks() returns directory (alphabetical) order, which let a
// routine 30-min heartbeat outrank the operator-facing morning briefing every
// day (2026-07-20: alkuszoktatas-feedback-figyelo injected first at 07:30 and
// reggeli-napindito starved behind it). Rank: forceSend tasks (operator-marked
// must-deliver) first, plain tasks next, heartbeats (short-cadence, typically
// skipIfBusy) last. The sort is stable, so name order is kept within a rank.
export function taskInjectionRank(t: Pick<ScheduledTask, 'forceSend' | 'type'>): number {
  if (t.forceSend) return 0
  return t.type === 'heartbeat' ? 2 : 1
}

// Manual "Run now": fire a scheduled task immediately, bypassing the cron
// match + lastRun catch-up + skipIfBusy guards (the operator explicitly asked
// for it). Reuses attemptFireTask, so a stopped agent is auto-started and the
// prompt is queued for delivery exactly like a real cron fire. Returns a
// per-target summary string for the API/UI.
// HBFABRIC1003 (A): the digest family that the runner sends itself.
export function isDirectDigestTask(task: { type?: string; injectMetrics?: boolean; sendDigestDirect?: boolean; agent: string }): boolean {
  return task.type === 'heartbeat' && task.injectMetrics === true && task.sendDigestDirect === true && task.agent !== 'all'
}

const BUDAPEST_LABEL = (ms: number) =>
  new Date(ms).toLocaleString('sv-SE', { timeZone: APP_TZ }).slice(0, 16)

function directDigestDeps(): DirectDigestDeps {
  return {
    collectBlock: collectHeartbeatMetricsBlock,
    verify: (digest) => verifyHeartbeatKanban(digest, () => getHeartbeatKanbanLive(HEARTBEAT_KANBAN_WINDOW_SEC)),
    send: (from, to, content) => { createAgentMessage(from, to, content) },
    appendRun: (task, agent, status) => { appendTaskRun(task, agent, status) },
    warn: (obj, msg) => logger.warn(obj, msg),
    tz: APP_TZ,
    nowLabel: () => BUDAPEST_LABEL(Date.now()),
    mainAgentId: MAIN_AGENT_ID,
  }
}

// HBFABRIC1003 (B): every heartbeat task with injectMetrics is a digest task,
// direct or not -- the gap guard reports a missing digest whatever the route.
export function digestGapGuardDeps(): GapGuardDeps {
  return {
    prevOccurrence: (schedule, fromMs, toMs) => cronPrevOccurrence(schedule, fromMs, toMs),
    digestSince: (agent, sinceMs) => hasHeartbeatDigestSince(agent, MAIN_AGENT_ID, sinceMs),
    noteExists: (marker) => hasAgentMessageStartingWith('system', MAIN_AGENT_ID, marker),
    sendNote: (content) => { createAgentMessage('system', MAIN_AGENT_ID, content) },
    slotLabel: BUDAPEST_LABEL,
  }
}

// The digest family: enabled heartbeat tasks with injectMetrics, sendDigestDirect
// or NOT -- the old LLM route's missing digest is reported the same way.
export function digestGapTasks(tasks: Array<{ name: string; agent: string; schedule: string; enabled: boolean; type?: string; injectMetrics?: boolean }>) {
  return tasks
    .filter((t) => t.enabled && t.type === 'heartbeat' && t.injectMetrics === true && t.agent !== 'all')
    .map((t) => ({ name: t.name, agent: t.agent, schedule: t.schedule }))
}

export function runHeartbeatGapCheck(nowMs: number = Date.now()): string[] {
  // Registered tasks only: the gap note carries the task's name and agent text
  // to the main agent, so an unregistered (planted) task must not reach it.
  // verifyScheduledTask, not filterRegisteredTasks: the filter's one-time-warning
  // set is shared with the runner tick, and this 5-minute guard must not consume
  // the key that makes the tick send its skip notice.
  const registered = listScheduledTasks().filter((t) => verifyScheduledTask(t).ok)
  return checkHeartbeatDigestGaps(digestGapTasks(registered), nowMs, digestGapGuardDeps())
}

export function startHeartbeatGapGuard(): ReturnType<typeof setInterval> {
  return setInterval(whileNotFrozen('heartbeat-gap-guard', () => {
    try { runHeartbeatGapCheck() } catch (err) { logger.warn({ err }, 'HBFABRIC1003: heartbeat gap check failed') }
  }), HEARTBEAT_GAP_CHECK_INTERVAL_MS)
}

export async function runScheduledTaskNow(
  taskName: string,
  opts: { allowDisabled?: boolean } = {},
): Promise<{ ok: boolean; result?: string; error?: string }> {
  // Directory name first (the route passes the sanitized dir name): a planted
  // dir whose SKILL.md frontmatter claims this name must not shadow the real one.
  const all = listScheduledTasks()
  const task = all.find(t => t.dirName === taskName) ?? all.find(t => t.name === taskName)
  if (!task) return { ok: false, error: 'Schedule not found' }
  // "Run now" is still a fire -- the same registry gate applies.
  const verdict = verifyScheduledTask(task)
  if (!verdict.ok) {
    return { ok: false, error: `Schedule not fired: ${describeVerdict(verdict)}. Save it through the dashboard/API, or review the files and re-register it (node dist/web/schedule-registry-cli.js register <name>).` }
  }
  // allowDisabled: for on-demand-only tasks that are intentionally kept
  // enabled:false so the cron never fires them, but a guarded endpoint can
  // still trigger them (e.g. the post-rollback diagnosis, PR-D).
  if (!task.enabled && !opts.allowDisabled) return { ok: false, error: 'Schedule is disabled' }

  if (isDirectDigestTask(task)) {
    const sent = await sendHeartbeatDigestDirect(task.name, task.agent, directDigestDeps())
    return sent ? { ok: true, result: `${task.agent}: sent-direct` } : { ok: false, error: 'direct digest could not be sent' }
  }

  const now = Date.now()
  const targets = task.agent === 'all'
    ? [MAIN_AGENT_ID, ...listAgentNames().filter(a => isAgentRunning(a))]
    : [task.agent || MAIN_AGENT_ID]

  const summary: string[] = []
  for (const agentName of targets) {
    // A manual run gets its own worksource item id, distinct from the cron
    // occurrence's minute stamp: it is a separate delivery the operator asked
    // for now, not a retry of the scheduled occurrence.
    // QUOTADONE1231: a row the quota refused waits up to half an hour, long enough for the operator to run the task by
    // hand meanwhile. That run is the row's delivery: it takes the row's finding and, once fired, the row with it.
    const quotaRow = getPendingTaskRetry(task.name, agentName)?.last_reason === QUOTA_RETRY_REASON
    const finding = quotaRow ? rowFindings.get(`${task.name}@${agentName}`) || undefined : undefined
    const result = await attemptFireTask(task, agentName, now, finding, undefined, { kind: 'manual', at: now })
    if (result === 'fired' && quotaRow) dropRetry(task.name, agentName)
    // A manual run ALWAYS wants delivery: an auto-started ('starting') or a
    // busy session both get a queued retry that lands once the session is
    // ready. We deliberately do NOT consult skipIfBusy here -- that flag trims
    // redundant cron ticks, but an explicit run-now must not be dropped.
    // 'usage-limited' is queued the same way: the retry loop goes through the
    // same usage-limit gate, so it is delivered by the gate's next probe or as
    // soon as the banner is gone.
    if (result === 'starting' || result === 'busy' || result === 'mcp-missing' || result === 'first-run' || result === 'respawning' || result === 'usage-limited') {
      const reason = result === 'mcp-missing' ? mcpMissingReason(task.name, agentName) : result
      queueRetry(task.name, agentName, now, reason)
    }
    summary.push(`${agentName}: ${result}`)
  }
  return { ok: true, result: summary.join(', ') }
}

// Fire an owner alert when a pending retry has been stuck past the threshold.
// The alert goes over the main agent's bound channel (CHANNEL_PROVIDER:
// Telegram or Slack). Stamps `alert_sent_at` BEFORE the network call so
// concurrent ticks and crash-restarts cannot race into double-alerting on the
// same attempt. If the send fails, the stamp is cleared so the next tick can
// retry -- that way a transient channel outage or a bad token doesn't silently
// suppress every future alert on this row. Net semantics: exactly-one stamp per
// delivery attempt, at-least-once delivery with a 60s retry cadence until success.
// Bot token for the system-level scheduler alerts (pending-retry, task-timeout,
// catch-up summary). SLACKAWARE: the alerts go over whatever channel the MAIN
// agent is bound to (CHANNEL_PROVIDER), so the token is resolved for that
// provider. Every provider keeps the historical dual-location lookup:
// marveen/.env first, then the main agent's channel .env (2026-07-08: every
// scheduler alert was silently suppressed on hosts where the token had moved
// to the plugin env after the channels migration -- that fallback must hold
// for Telegram and Slack alike). readChannelToken maps the provider to its
// env key (TELEGRAM_BOT_TOKEN / SLACK_BOT_TOKEN / ...). A creds-based
// provider without a direct send path (Google Chat) has no bot token, so the
// alert falls back to the log-only path in each caller; Teams now has a
// direct dashboard send and resolves its app id through the same lookup.
// `provider` and `readToken` are injectable for the unit test only (lookup
// order + empty-value fall-through); production callers use the defaults.
export function resolveSchedulerAlertToken(
  provider: ChannelProviderType = CHANNEL_PROVIDER,
  readToken: (provider: ChannelProviderType, envFilePath: string) => string | null = readChannelToken,
): string | undefined {
  if (provider === "googlechat") return undefined;

  return (
    readToken(provider, join(PROJECT_ROOT, ".env")) ||
    readToken(provider, join(channelStateDir(provider), ".env")) ||
    undefined
  );
}

// Resolve the owner chat for the MAIN agent's bound provider. The default
// resolveOwnerChatId() reads ALLOWED_CHAT_ID + telegram/access.json; the
// scheduler alerts must follow CHANNEL_PROVIDER on BOTH halves: the configured
// id comes from the provider's own .env key (SLACK_CHANNEL_ID etc. via
// configuredOwnerChatFor -- a stale Telegram ALLOWED_CHAT_ID must not win on a
// Slack install) and the paired fallback from slack/access.json (the live
// CHANNEL_PROVIDER=slack install has no telegram access.json at all, so the
// default path returned null and every scheduler alert was suppressed).
// ISSUE2556X: the owner's OWNER_ALERT_CHAT_ID wins when set (a delivery target only; unset, this is unchanged).
function resolveSchedulerOwnerChat(): string | null {
  return ownerAlertChatOverride(CHANNEL_PROVIDER) ?? resolveOwnerChatId(undefined, configuredOwnerChatFor(CHANNEL_PROVIDER), CHANNEL_PROVIDER)
}

// Send a system-level scheduler alert over the MAIN agent's bound channel. The
// message is plain text (no markdown) as it always has been, so no formatMessage
// pass is applied; getProvider throws on a non-2xx / ok:false response so the
// callers' try/catch + classifySendError paths work for every provider.
async function sendSchedulerAlertMessage(token: string, chatId: string, text: string): Promise<void> {
  await getProvider(CHANNEL_PROVIDER).sendMessage(token, chatId, text)
}

// One line about what the scheduler missed while it was down: which tasks it
// caught up, and which were too stale to be worth running. Sent once per tick
// that produced any such entry -- in normal operation that is never, so the
// channel stays quiet. This is the reporting half of the catch-up policy: a
// missed occurrence either runs or gets named, never both and never neither.
function sendCatchUpSummary(
  caughtUp: Array<{ task: string; ageMs: number }>,
  stale: Array<{ task: string; ageMs: number }>,
  gapMs: number,
): void {
  const token = resolveSchedulerAlertToken()
  if (!token) {
    logger.warn({ provider: CHANNEL_PROVIDER }, 'catch-up summary suppressed: no channel bot token (config error)')
    return
  }
  const ownerChat = resolveSchedulerOwnerChat()
  if (!ownerChat) {
    logger.warn({ provider: CHANNEL_PROVIDER }, 'catch-up summary suppressed: no owner chat (ALLOWED_CHAT_ID unset/placeholder and no paired channel)')
    return
  }
  const mins = (ms: number) => `${Math.round(ms / 60000)} perc`
  const lines = [`[${BOT_NAME} scheduler] Kimaradt ütemezés (${mins(gapMs)} kiesés).`]
  if (caughtUp.length) {
    // "elindítva", not "lefutott": a catch-up injection can still land in the
    // pending-retry queue if the target session is busy. It will run; it may
    // not have run yet at the moment this line is sent.
    lines.push(`Pótlás elindítva: ${caughtUp.map(e => `${e.task} (${mins(e.ageMs)} késés)`).join(', ')}`)
  }
  if (stale.length) {
    lines.push(`Nem pótolva, mert elavult: ${stale.map(e => `${e.task} (${mins(e.ageMs)})`).join(', ')}`)
    lines.push('Ezek a dashboard /Ütemezések oldalán kézzel indíthatók.')
  }
  const text = lines.join('\n')
  ;(async () => {
    try {
      await sendSchedulerAlertMessage(token, ownerChat, text)
      logger.info({ caughtUp: caughtUp.length, stale: stale.length, provider: CHANNEL_PROVIDER }, 'catch-up summary alert sent')
    } catch (err) {
      logger.warn({ err }, 'catch-up summary delivery failed')
    }
  })()
}

// Pure: where the catch-up summary goes. Sleep-origin gap -> log only;
// anything else -> the channel. Exported so the rule is unit-tested and a
// later "always log" or "always send" edit has to touch a named contract.
export type CatchUpSummaryDelivery = 'log' | 'channel'
export function decideCatchUpSummaryDelivery(sleptDuringGap: boolean): CatchUpSummaryDelivery {
  return sleptDuringGap ? 'log' : 'channel'
}

// The same one line, LOG-ONLY. Used instead of sendCatchUpSummary when the gap
// the scheduler is catching up on is one the machine SLEPT through (see the
// call site and decideCatchUpSummaryDelivery): lid-close downtime is caused by
// the operator on purpose, and pinging Telegram with "Kimaradt ütemezés (X perc
// kiesés)" on every wake was pure noise (2026-09-02, kanban 83b8c4c3). A gap
// with no sleep in it -- process down, crash, failed restart -- still goes to
// the channel via sendCatchUpSummary (review 2026-09-03). The catch-up
// MECHANISM (re-running / stale-declaring) is identical on both paths, and the
// per-run records (appendTaskRun) and the dashboard /Ütemezések page show what
// was caught up or declared stale either way.
function logCatchUpSummary(
  caughtUp: Array<{ task: string; ageMs: number }>,
  stale: Array<{ task: string; ageMs: number }>,
  gapMs: number,
): void {
  const mins = (ms: number) => `${Math.round(ms / 60000)} perc`
  const lines = [`Kimaradt ütemezés (${mins(gapMs)} kiesés).`]
  if (caughtUp.length) {
    // "elindítva", not "lefutott": a catch-up injection can still land in the
    // pending-retry queue if the target session is busy. It will run; it may
    // not have run yet at the moment this line is logged.
    lines.push(`Pótlás elindítva: ${caughtUp.map(e => `${e.task} (${mins(e.ageMs)} késés)`).join(', ')}`)
  }
  if (stale.length) {
    lines.push(`Nem pótolva, mert elavult: ${stale.map(e => `${e.task} (${mins(e.ageMs)})`).join(', ')}`)
  }
  logger.info(
    { caughtUp: caughtUp.length, stale: stale.length, gapMinutes: Math.round(gapMs / 60000) },
    `catch-up summary (log-only: the gap is sleep-origin downtime, not an incident): ${lines.join(' ')}`,
  )
}

// Build the pending-retry alert body shared by stage 1 (main agent,
// inter-agent) and stage 2 (owner, channel) -- the substance (which task,
// why stuck, how long) is identical, only the delivery channel differs.
function pendingRetryAlertText(view: PendingRetryView, prefix: string, ageMinutes: number, firstAttempt: string): string {
  // A retry stuck on a dead required MCP names the server(s): the operator's
  // fix is restarting an MCP, not freeing up a busy session.
  const mcpMissing = view.lastReason?.startsWith('mcp-missing')
    ? view.lastReason.slice('mcp-missing:'.length) || 'ismeretlen'
    : null
  // A first-run-gated session (fresh install: mappa-trust dialog / belépés-
  // választó) needs the operator to know the ACTUAL blocker: the fix is a
  // one-time login/consent on the agent session, not waiting for a busy
  // session to free up.
  const firstRunStuck = view.lastReason === 'first-run'
  return (mcpMissing
    ? [
        `${prefix} A(z) "${view.taskName}" (${view.agentName}) feladat NEM tud lefutni: a szükséges MCP szerver(ek) nem futnak a cél-sessionben: ${mcpMissing}.`,
        `Első próbálkozás: ${firstAttempt} (${ageMinutes} perce).`,
        'Amint az MCP szerver újra elérhető, a feladat magától lefut; a dashboard /Ütemezések oldalán visszavonható.',
      ]
    : firstRunStuck
    ? [
        `${prefix} A(z) "${view.taskName}" (${view.agentName}) feladat NEM tud lefutni: az agent session a Claude Code első-indítási képernyőjén áll (mappa-jóváhagyás vagy belépés szükséges).`,
        `Első próbálkozás: ${firstAttempt} (${ageMinutes} perce).`,
        `A rendszer a jóváhagyás-dialogokat magától továbblépteti; ha belépés kell: tmux attach -t agent-${view.agentName}, majd válaszd ki a belépési módot. Utána a feladat magától lefut.`,
      ]
    : [
        `${prefix} A(z) "${view.taskName}" (${view.agentName}) ütemezett feladat ${ageMinutes} perce várakozik.`,
        `Első próbálkozás: ${firstAttempt}.`,
        'A rendszer tovább próbálkozik; a dashboard /Ütemezések oldalán visszavonható.',
      ]).join('\n')
}

// Where a stuck scheduled task's OWN channel target learns about the stall.
// The main-agent notice below reaches the main agent's session, but the team
// that asked for the result (a Teams channel bound to the stuck agent) waits
// in silence: its agent is the one that could not start, so nobody in that
// conversation knows the result is late. This is a team-facing one-liner --
// no operator detail (tmux, MCP, dashboard page, login steps) -- because the
// recipients are the humans waiting for the output, not the person who has to
// fix the session. Best effort and never a throw: the stall is already being
// escalated through the stage-1/stage-2 paths below, so a failed Teams send
// must not take the tick down with it.
export type StallNoticeOutcome = 'sent' | 'not-teams' | 'no-target' | 'failed'

export async function notifyTaskTargetOfStall(
  task: Pick<ScheduledTask, 'name' | 'agent' | 'telegramChatId' | 'channelProvider'>,
  agentName: string,
  ageMinutes: number,
  deps: {
    resolveTarget?: typeof resolveTaskChannelTarget
    send?: typeof sendTeamsMessage
    readCreds?: typeof readTeamsCreds
  } = {},
): Promise<StallNoticeOutcome> {
  try {
    // The stuck ROW's agent, not task.agent: a multi-agent task is retried
    // once per (task, agent) row, and the channel to tell is the one bound to
    // the agent that could not start.
    const target = (deps.resolveTarget ?? resolveTaskChannelTarget)({ ...task, agent: agentName })
    if (target.provider !== 'teams') return 'not-teams'
    if (!target.chatId) {
      const reason = task.telegramChatId === 'none' ? 'opted-out' : target.ambiguousCandidates ? 'ambiguous' : 'unbound'
      logger.info({ task: task.name, agent: agentName, reason, ambiguousCandidates: target.ambiguousCandidates }, 'Teams stall notice skipped: no target conversation for the task')
      return 'no-target'
    }
    // The Teams bot credentials live in the state dir of the agent that owns
    // the channel: install-scoped for the main agent, agent-scoped otherwise.
    const isMain = agentName === MAIN_AGENT_ID
    const dir = isMain ? channelStateDir('teams') : channelStateDir('teams', agentDir(agentName))
    const creds = (deps.readCreds ?? readTeamsCreds)('', isMain ? undefined : [join(dir, '.env')])
    const text = `[ütemező] A(z) "${task.name}" ütemezett feladat (${agentName}) ${ageMinutes} perce nem tudott elindulni, ezért az eredménye késik. A rendszer tovább próbálkozik.`
    await (deps.send ?? sendTeamsMessage)(creds, dir, target.chatId, text)
    logger.info({ task: task.name, agent: agentName, ageMinutes }, 'Teams stall notice sent')
    return 'sent'
  } catch (err) {
    // Never rethrow, and never log `creds` (it holds the bot secret) or the
    // error object itself -- only its message string.
    logger.warn({ task: task.name, agent: agentName, error: err instanceof Error ? err.message : String(err) }, 'Teams stall notice failed')
    return 'failed'
  }
}

// Stage 1: inter-agent notice to the main agent once a pending retry crosses
// ALERT_THRESHOLD_MS. This used to go straight to the operator's channel
// (see sendPendingRetryAlert below, now the stage-2 escalation) -- too
// eager: a handful of tasks that all resolved themselves within the hour
// each fired a direct alert for nothing.
export function sendPendingRetryMainAgentNotice(
  view: PendingRetryView,
  nowMs: number,
  task?: Pick<ScheduledTask, 'name' | 'agent' | 'telegramChatId' | 'channelProvider'>,
): void {
  // Stamp first, same claim-before-send guard as the channel path: if
  // another tick raced us, markPendingTaskRetryAlert returns false (the
  // WHERE alert_sent_at IS NULL guards it) and we skip the send entirely.
  const claimed = markPendingTaskRetryAlert(view.taskName, view.agentName, nowMs)
  if (!claimed) return

  const ageMinutes = Math.floor(view.ageMs / 60000)
  const firstAttempt = new Date(view.firstAttempt).toLocaleString('hu-HU')
  const text = pendingRetryAlertText(view, '[scheduler]', ageMinutes, firstAttempt) +
    '\nHa nem oldodik meg, az uzemeltető direkt ertesitest kap ha ez tovabb tart.'
  try {
    createAgentMessage('system', MAIN_AGENT_ID, text)
    logger.info({ task: view.taskName, agent: view.agentName, ageMinutes }, 'Pending-retry main-agent notice sent')
    // Only once the notice is safely in the DB: the task's own channel target
    // has to be told too (see notifyTaskTargetOfStall). Fire-and-forget -- it
    // never rejects and must never roll back the claim above.
    if (task) void notifyTaskTargetOfStall(task, view.agentName, ageMinutes)
  } catch (err) {
    // A failed DB insert here does not block stage-2 escalation -- see
    // sendTaskInflightMainAgentNotice for the same rationale on the other path.
    logger.warn({ err, task: view.taskName, agent: view.agentName }, 'Pending-retry main-agent notice failed, clearing stamp for retry')
    clearPendingTaskRetryAlert(view.taskName, view.agentName)
  }
}

// Stage 2: direct-to-owner channel alert, only once the main agent has
// already been notified (stage 1 above) and OWNER_ESCALATION_EXTRA_MS has
// additionally elapsed with the row still pending.
function sendPendingRetryAlert(view: PendingRetryView, nowMs: number): void {
  // Stamp first. If another tick raced us, markPendingTaskRetryOwnerAlert
  // returns false (the WHERE owner_alert_sent_at IS NULL guards it) and we
  // skip the send entirely.
  const claimed = markPendingTaskRetryOwnerAlert(view.taskName, view.agentName, nowMs)
  if (!claimed) return

  // Validate the delivery config BEFORE building/sending. A missing token
  // or chat_id is a permanent configuration problem -- it will fail
  // identically on every 60s tick. Earlier this path (token only) cleared
  // the stamp on failure, so the alert re-fired every minute forever and
  // spammed the log; and chat_id was never validated at all, so an empty
  // ALLOWED_CHAT_ID guaranteed a 400 from Telegram on every attempt. Leave
  // the stamp in place (it acts as the throttle) and log once so the
  // operator sees the config gap without the spin. The scheduled task
  // itself keeps retrying regardless -- only this alert is suppressed.
  const token = resolveSchedulerAlertToken()
  if (!token) {
    logger.warn({ task: view.taskName, agent: view.agentName, provider: CHANNEL_PROVIDER }, 'Pending-retry alert suppressed: no channel bot token (config error, stamp kept to avoid 60s spin)')
    return
  }
  const ownerChat = resolveSchedulerOwnerChat()
  if (!ownerChat) {
    logger.warn({ task: view.taskName, agent: view.agentName, provider: CHANNEL_PROVIDER }, 'Pending-retry alert suppressed: no owner chat (ALLOWED_CHAT_ID unset/placeholder and no paired channel; stamp kept to avoid 60s spin)')
    return
  }

  const ageMinutes = Math.floor(view.ageMs / 60000)
  const firstAttempt = new Date(view.firstAttempt).toLocaleString('hu-HU')
  const text = pendingRetryAlertText(view, `[${BOT_NAME} scheduler]`, ageMinutes, firstAttempt) +
    `\n${BOT_NAME} mar ertesitve volt errol, de nem oldodott meg.`
  ;(async () => {
    try {
      await sendSchedulerAlertMessage(token, ownerChat, text)
      logger.info({ task: view.taskName, agent: view.agentName, ageMinutes, provider: CHANNEL_PROVIDER }, 'Pending-retry alert sent')
    } catch (err) {
      // Distinguish a transient failure (network blip, 429, 5xx) from a
      // permanent one (4xx: bad chat_id / revoked token). Transient ->
      // clear the per-attempt stamp so the next tick retries. Permanent
      // -> KEEP the stamp; retrying every 60s would just repeat the same
      // rejection and spam the log until the config is fixed.
      const kind = classifySendError(err instanceof Error ? err.message : String(err))
      if (kind === 'transient') {
        logger.warn({ err, task: view.taskName, agent: view.agentName }, 'Pending-retry alert delivery failed (transient), clearing stamp for retry')
        clearPendingTaskRetryOwnerAlert(view.taskName, view.agentName)
      } else {
        logger.warn({ err, task: view.taskName, agent: view.agentName }, 'Pending-retry alert delivery failed (permanent), stamp kept to avoid 60s spin')
      }
    }
  })()
}

// One-shot inter-agent notice when a 'lost' occurrence has hit
// MAX_LOST_REDELIVERIES and the sweep is giving up instead of queueing
// another retry. Deliberately NOT sendTaskInflightMainAgentNotice: that one
// moves the matching kanban card to 'waiting' and its copy says "N perce fut"
// (a still-running task) -- this is the opposite situation, a task that never
// started and will not be retried again automatically. Same
// createAgentMessage + try/catch shape as its neighbours in this file.
function sendLostRedeliveryGiveUpNotice(entry: TaskInflightEntry, attempts: number): void {
  const text = [
    `[scheduler] A(z) "${entry.taskName}" (${entry.agentName}) ütemezett feladat ${attempts} próbálkozás után sem indult el (a session befogadta a promptot, de sosem kezdett kört).`,
    'A rendszer NEM küldi újra automatikusan -- ismétlődő újraküldés duplikált memória-írást / skill-patchet okozhat. Ellenőrizd a session állapotát; a dashboard /Ütemezések oldaláról kézzel indítható.',
  ].join('\n')
  try {
    createAgentMessage('system', MAIN_AGENT_ID, text)
    logger.info({ task: entry.taskName, agent: entry.agentName, attempts }, 'lost-redelivery give-up notice sent')
  } catch (err) {
    logger.warn({ err, task: entry.taskName, agent: entry.agentName }, 'lost-redelivery give-up notice failed')
  }
}

// Stage 1: one-shot inter-agent notice to the main agent when a fired
// task/heartbeat has been continuously busy past TASK_FIRE_TIMEOUT_MS. This
// used to go straight to the operator's channel (see sendTaskTimeoutAlert
// below, now the stage-2 escalation) -- a handful of tasks that all resolved
// themselves within the hour each fired a direct operator alert for nothing.
//
// Moves the matching kanban card to 'waiting' here (stage 1), not in the
// stage-2 escalation -- the board should reflect a stuck task as soon as the
// main agent is told, independent of whether it later escalates to the
// operator.
// SCHEDSORZAR923 (2): the alert says WHAT it measures. The watchdog knows one
// thing -- the pane has been busy since the injection -- and nothing about the
// task's own work: an agent that finished the task and went on to other work
// keeps the pane busy, and a background-polling round leaves it idle. Measured
// 2026-09-23: a 3.4-minute finding alerted at 25.5 minutes because the pane
// stayed busy afterwards; a threshold was raised on such numbers. So the line
// names the instrument, not "runs for N minutes -- possible hang", and it
// carries the task_runs row (id + dispatch status) so the reader can look it
// up instead of guessing. Pure, exported for the text pins.
export function describeInflightPaneAge(
  entry: Pick<TaskInflightEntry, 'taskName' | 'agentName' | 'runId'>,
  elapsedMs: number,
  runStatus: string | null,
): string {
  const ageMinutes = Math.floor(elapsedMs / 60000)
  const row = entry.runId != null ? `task_runs #${entry.runId}${runStatus ? ` (${runStatus})` : ''}` : 'task_runs sor nélkül'
  return `A(z) "${entry.taskName}" (${entry.agentName}) ütemezett feladat injektálása óta a pane ${ageMinutes} perce foglalt` +
    ` -- ez a pane elfoglaltsága, NEM a feladat munkaideje: a feladat közben be is fejeződhetett, ha az ágens mással dolgozik tovább; ${row}.`
}

function runStatusOf(entry: Pick<TaskInflightEntry, 'runId'>): string | null {
  if (entry.runId == null) return null
  try { return getTaskRunStatus(entry.runId) } catch { return null }
}

function sendTaskInflightMainAgentNotice(entry: TaskInflightEntry, elapsedMs: number, reason?: 'worksource-pending'): void {
  const ageMinutes = Math.floor(elapsedMs / 60000)

  const movedCardId = markScheduledTaskKanbanWaiting(entry.taskName)
  if (movedCardId) {
    logger.info({ task: entry.taskName, agent: entry.agentName, cardId: movedCardId }, 'task-timeout: matching kanban card moved to waiting')
  }

  const thresholdMinutes = Math.round(entry.timeoutMs / 60000)
  // The worksource-pending variant says what is actually wrong: the pane is
  // IDLE, the task is not running long -- its queued item was never picked up.
  // The pane-busy first line and the stuckAfterMinutes advice would both send
  // the reader chasing a threshold problem that does not exist, so both lines
  // are swapped for the "is the queue reader running?" wording.
  const text = [
    reason === 'worksource-pending'
      ? `[scheduler] ${entry.taskName} @ ${entry.agentName}: a worksource-sorba tett tétel ${ageMinutes} perce a pending/ mappában áll, az ágens olvasója nem vette át (tétel: ${entry.worksourceItemId}).`
      : `[scheduler] ${describeInflightPaneAge(entry, elapsedMs, runStatusOf(entry))} Küszöb: ${thresholdMinutes} perc pane-foglaltság.`,
    // Scheduled-task registry: a hand edit of task-config.json now stops the task from
    // firing (registry hash mismatch), so the advice points to the API.
    reason === 'worksource-pending'
      ? 'Ellenőrizd, fut-e az ágens worksource-olvasója (plugin betöltve, session bejelentkezve); amíg nem fut, minden ütemezett feladata a pending/ mappában marad.'
      : 'Ha a pane jogosan foglalt ennél tovább (hosszú feladat, vagy az ágens mással dolgozik), allitsd a "stuckAfterMinutes" erteket a PUT /api/schedules/<nev> hivassal (pl. {"stuckAfterMinutes": 60}); a task-config.json kezi szerkesztese utan a feladat NEM indul, amig ujra nem regisztraljak.',
    'Ellenőrizd az ágenst; ha nem oldódik meg, az uzemeltető direkt ertesitest kap ha ez tovabb tart.',
  ].join('\n')
  try {
    createAgentMessage('system', MAIN_AGENT_ID, text)
    logger.info({ task: entry.taskName, agent: entry.agentName, ageMinutes }, 'task-timeout main-agent notice sent')
  } catch (err) {
    // A failed DB insert here does not block stage-2 escalation -- that
    // check is independent (keyed off injectedAt, not off this call
    // succeeding), so a broken stage-1 notice path can never silently
    // suppress the final owner escalation.
    logger.warn({ err, task: entry.taskName, agent: entry.agentName }, 'task-timeout main-agent notice failed')
  }
}

// Stage 2: one-shot direct-to-owner channel alert, only once the main agent
// has already been notified (stage 1 above) and OWNER_ESCALATION_EXTRA_MS
// has additionally elapsed with the session still busy. Follows the same
// token-resolution and owner-chat path as sendPendingRetryAlert
// (provider-aware, over CHANNEL_PROVIDER): this is a system-level scheduler
// alert, not a per-agent channel notification.
function sendTaskTimeoutAlert(entry: TaskInflightEntry, elapsedMs: number, reason?: 'worksource-pending'): void {
  const ageMinutes = Math.floor(elapsedMs / 60000)
  // Heartbeats are excluded from this alert on purpose -- the same reasoning as
  // the catch-up summary filter below. A heartbeat is self-healing: the next
  // occurrence is minutes away, so "this one is running long" is not
  // operator-actionable, it is just noise. Measured 2026-09-01: 40 timeout
  // alerts reached the owner's phone, 18 of them from `memoria-heartbeat`
  // alone -- a task that is `type: heartbeat` AND `skipIfBusy: true`, i.e.
  // explicitly designed to drop its own tick when the session is busy.
  // The WARN below keeps the signal in the log, so nothing is silently lost.
  if (entry.taskType === 'heartbeat') {
    logger.warn(
      { task: entry.taskName, agent: entry.agentName, ageMinutes },
      'task-timeout alert suppressed: heartbeat task (self-healing, next occurrence is minutes away)',
    )
    return
  }
  // SLEEP GUARD (2026-09-02, kanban 83b8c4c3): elapsedMs is wall-clock time
  // since injection. If the machine slept anywhere inside that window, the
  // number lies -- a 2-minute task injected just before lid-close reads as
  // "stuck for hours" on wake (observed with ledger-live-drain). A window
  // that contains a sleep gap proves nothing about the task, so no Telegram
  // ping; the log line and the rest of the stuck handling (one-shot flag,
  // eviction, retries) run unchanged, and the kanban 'waiting' move is not
  // even here: it happens in stage 1 (sendTaskInflightMainAgentNotice), so
  // this guard cannot short-circuit it (review 2026-09-03). Genuine
  // hangs are unaffected: their window contains no sleep gap. Trade-off,
  // accepted: the alert is one-shot per injection, so a task that ALSO hangs
  // for real after the wake stays Telegram-silent for that injection -- it is
  // still visible in the log/dashboard and ages into the normal eviction path.
  const sleptDuringWindow = systemSleptBetween(entry.injectedAt, Date.now())
  const token = resolveSchedulerAlertToken()
  if (!token) {
    logger.warn({ task: entry.taskName, agent: entry.agentName, provider: CHANNEL_PROVIDER }, 'task-timeout alert suppressed: no channel bot token (config error)')
    return
  }
  const ownerChat = resolveSchedulerOwnerChat()
  if (!ownerChat) {
    logger.warn({ task: entry.taskName, agent: entry.agentName, provider: CHANNEL_PROVIDER }, 'task-timeout alert suppressed: no owner chat (ALLOWED_CHAT_ID unset/placeholder and no paired channel)')
    return
  }

  if (sleptDuringWindow) {
    logger.info(
      { task: entry.taskName, agent: entry.agentName, ageMinutes, injectedAt: entry.injectedAt },
      'task-timeout: machine slept inside the stuck-check window -- wall-clock elapsed is unreliable, Telegram alert suppressed (stuck handling continues)',
    )
    return
  }

  // Naming the threshold turns "possible hang" into something the operator can
  // judge: a long-running analysis task that legitimately needs more time is
  // then one config line away, instead of a recurring 3am mystery.
  const thresholdMinutes = Math.round(entry.timeoutMs / 60000)
  // "Running 5 minutes" is not actionable on its own; "running 5 minutes, normally
  // finishes in 40 s" is. The median comes from this task's own completed runs,
  // which only exist because completions are now recorded.
  const medianMs = (() => {
    try { return getTaskRunMedianDurationMs(entry.taskName) } catch { return null }
  })()
  const typical = medianMs == null
    ? null
    : medianMs < 60_000
      ? `${Math.round(medianMs / 1000)} másodperc`
      : `${Math.round(medianMs / 60_000)} perc`
  const text = [
    // Same swap as stage 1 (sendTaskInflightMainAgentNotice): a pending/ item
    // nobody picked up is not a long-running pane, so the pane-age first line
    // and the stuckAfterMinutes advice are replaced with the queue wording.
    reason === 'worksource-pending'
      ? `[${BOT_NAME} scheduler] ${entry.taskName} @ ${entry.agentName}: a worksource-sorba tett tétel ${ageMinutes} perce a pending/ mappában áll, az ágens olvasója nem vette át (tétel: ${entry.worksourceItemId}).`
      : `[${BOT_NAME} scheduler] ${describeInflightPaneAge(entry, elapsedMs, runStatusOf(entry))} A(z) fő-agent mar ertesitve volt errol, de a pane azota is foglalt.`,
    ...(typical ? [`Ez a feladat általában ${typical} alatt lefut (a korábbi befejezett futások mediánja; ez is PANE-IDŐ: az injektálástól a pane első tétlen állapotáig, nem munkaidő).`] : []),
    reason === 'worksource-pending'
      ? 'Ellenőrizd, fut-e az ágens worksource-olvasója (plugin betöltve, session bejelentkezve); amíg nem fut, minden ütemezett feladata a pending/ mappában marad.'
      : `A riasztási küszöb ennél a feladatnál ${thresholdMinutes} perc; ha ez a feladat jogosan fut ennél tovább, allitsd a "stuckAfterMinutes" erteket a PUT /api/schedules/<nev> hivassal (pl. {"stuckAfterMinutes": 60}); a task-config.json kezi szerkesztese utan a feladat NEM indul, amig ujra nem regisztraljak.`,
    'Az ágensben megtekintheted; a dashboard /Ütemezések oldalán visszavonható ha kell.',
  ].join('\n')
  ;(async () => {
    try {
      await sendSchedulerAlertMessage(token, ownerChat, text)
      logger.info({ task: entry.taskName, agent: entry.agentName, ageMinutes, provider: CHANNEL_PROVIDER }, 'task-timeout alert sent')
    } catch (err) {
      logger.warn({ err, task: entry.taskName, agent: entry.agentName }, 'task-timeout alert delivery failed')
    }
  })()
}

// Tick interval for the schedule runner. 15 s gives 4x faster inter-agent
// message delivery and scheduled-task triggering; each tick is a cheap
// SQLite SELECT so the load is negligible.
export const SCHEDULE_TICK_MS = 15_000

// Scheduled-task registry: tell the main agent (once per task+content, see
// filterRegisteredTasks) that a task on disk is being refused. Only the reduced
// task label and the reason go out -- never the task's prompt, which is exactly
// the untrusted content the gate exists to keep away from an agent session.
function sendRegistrySkipNotice(label: string, verdict: Exclude<RegistryVerdict, { ok: true }>): void {
  const text =
    `[scheduler] A(z) "${label}" utemezett feladatot NEM inditom: ${describeVerdict(verdict)}. ` +
    'Ha a valtozas jogos, mentsd a dashboardon/API-n at, vagy nezd at a fajlokat es regisztrald: ' +
    `node dist/web/schedule-registry-cli.js register ${label}.`
  createAgentMessage('system', MAIN_AGENT_ID, text)
}

export function startScheduleRunner(): NodeJS.Timeout {
  // Scheduled-task registry, one-time upgrade migration: the first start of a build with the
  // registry gate trusts the tasks already on disk (same trust as before the
  // upgrade), so the live install keeps firing them. Marker-guarded in the DB:
  // it never runs again. A failure here is non-fatal -- the gate then simply
  // skips unregistered tasks (fail-closed) and says so per task.
  try {
    backfillScheduledTaskRegistryOnce()
  } catch (err) {
    logger.warn({ err }, 'schedule-registry: upgrade backfill failed (non-fatal); unregistered tasks will be skipped')
  }

  // Close EVERY run that the previous process was still watching when it
  // stopped. taskInflightMap is in memory, so a restart loses every open entry
  // and nothing else can ever close those rows (SCHEDSORZAR923: an age window
  // here left a minutes-old run open for hours). They are recorded as
  // 'interrupted' with a zero duration (completed_at = ts), not 'done' and not
  // "now": we do not know whether they finished, and a "now" stamp would look
  // like a measured duration.
  try {
    const closed = reconcileOpenTaskRuns()
    if (closed > 0) logger.info({ closed }, 'Closed task runs orphaned by a restart (outcome=interrupted)')
  } catch (err) {
    logger.warn({ err }, 'task-run restart reconcile failed (non-fatal)')
  }

  // Sleep/wake detection for the downtime-aware alert suppression above
  // (idempotent; the channel monitor starts it too, whichever runs first wins).
  startSleepWakeDetector()
  // Reload the persisted last-run times so a restart inside a task's catch-up
  // window does not re-fire an already-run task.
  loadScheduleLastRun()
  // Reload the size-guard's per-task-per-day notice stamps (SCHEDPROMPTREF917)
  // so a same-day restart does not repeat a WARN/ALERT already sent (test 10).
  loadSizeGuardState()

  // Surface the effective cron timezone at startup. A silent UTC fallback (no
  // SCHEDULER_TZ/TZ in the env) shifts every fixed-time cron off its intended
  // minute so daily tasks never fire while interval tasks still do -- a partial
  // outage that is otherwise invisible until someone notices the missing
  // briefing (2026-07-13..15). Logging the source turns it into a grep-able
  // signal; the warn fires only on the actively-dangerous UTC-by-default case.
  const { tz: cronTz, source: cronTzSource } = effectiveCronTz()
  logger.info({ cronTz, cronTzSource }, 'schedule-runner: cron timezone in effect')
  if (cronTzSource === 'system-default' && cronTz === 'UTC') {
    logger.warn(
      { cronTz },
      'schedule-runner: cron timezone fell back to UTC (no SCHEDULER_TZ/TZ set) -- ' +
        'fixed-time crons like "30 7 * * *" match at UTC wall-clock, not the operator zone, ' +
        'so daily tasks may silently never fire while interval tasks still do. Set SCHEDULER_TZ or TZ.',
    )
  }
  // A configured-but-unparseable zone is the failure mode BELOW the one above:
  // cron-parser throws on every expression, the throw is caught as "not due",
  // and the outage is total and silent rather than partial. config.ts already
  // dropped back to the process zone so the scheduler keeps running -- say so
  // loudly, with the rejected value, because nothing else in the system will.
  if (APP_TZ_INVALID) {
    logger.warn(
      { rejectedTz: APP_TZ_INVALID, cronTz },
      `schedule-runner: SCHEDULER_TZ="${APP_TZ_INVALID}" is not a usable timezone -- ` +
        `ignored, scheduling on "${cronTz}" instead. Fix the value (e.g. "Europe/Budapest") ` +
        'and restart, or every fixed-time cron runs on the wrong wall clock.',
    )
  }

  // Start of the window the next tick will scan. Seeded from the liveness stamp
  // the previous run left behind, so the first tick after a (re)start scans the
  // ACTUAL downtime instead of a flat 30 min (capped, see computeCatchUpStart);
  // thereafter each tick advances it to its own `now`, so the scan windows are
  // contiguous and non-overlapping -- see cronDueBetween.
  const persistedTickMs = loadLastTickMs()
  let lastCheckMs = computeCatchUpStart(persistedTickMs, Date.now())
  const startupGapMs = Date.now() - lastCheckMs
  if (persistedTickMs != null && startupGapMs > SCHEDULE_COLD_START_CATCHUP_MS) {
    logger.warn(
      { downtimeMinutes: Math.round(startupGapMs / 60000), cappedAtHours: SCHEDULE_MAX_CATCHUP_MS / 3_600_000 },
      'schedule-runner: scheduler was down longer than a tick -- scanning the downtime window for missed occurrences',
    )
  }
  // The window the FIRST tick scans, so that tick can report its catch-ups as
  // downtime recovery. Zeroed after the first tick; later gaps (a dropped tick)
  // are reported against the tick interval instead.
  let pendingStartupGapMs = persistedTickMs != null ? startupGapMs : 0
  let lastPersistedTickMs = 0

  let tickRunning = false
  async function runCheck() {
    // Re-entrancy guard: runCheck is now async (it awaits the tmux-driving
    // sends), and setInterval fires on a fixed cadence regardless of whether the
    // previous invocation has resolved. Without this guard two ticks could
    // overlap and double-fire a task (or double-advance lastCheckMs). Skip a
    // tick that lands while the prior one is still in flight; the next tick's
    // scan window is contiguous so nothing is missed.
    if (tickRunning) {
      logger.debug('schedule-runner: previous tick still running, skipping this tick')
      return
    }
    tickRunning = true
    try {
    // Scheduled-task registry: only tasks whose files hash-match the server-owned registry
    // are considered at all (cron fires, catch-ups AND pending retries). A
    // pending retry of a task that is still on disk and enabled but currently
    // refused by the gate (e.g. edited after queueing) is KEPT, not fired: it
    // fires once the task passes the gate again. A retry of a task that is gone
    // from disk or disabled is dropped.
    const onDisk = listScheduledTasks()
    const tasks = filterRegisteredTasks(onDisk, sendRegistrySkipNotice)
    const now = Date.now()
    // Scan the real interval elapsed since the previous tick (30 min on the
    // first tick), not a fixed 60s window -- a late/dropped tick must not let a
    // sparse daily cron's single occurrence slip through a gap unscanned (#621).
    const fromMs = lastCheckMs
    // Catch-up bookkeeping for this tick's one-line report (see below). Empty
    // on every normal tick, so the operator only ever hears about real gaps.
    const caughtUpThisTick: Array<{ task: string; ageMs: number; type?: string; schedule?: string }> = []
    const staleThisTick: Array<{ task: string; ageMs: number; type?: string; schedule?: string }> = []

    // Post-fire timeout watchdog sweep: check every tracked in-flight injection
    // to see if the target session is still busy. If so past TASK_FIRE_TIMEOUT_MS,
    // send a one-shot alert. Clear entries when the session goes idle (task done)
    // or the maximum tracking age is reached.
    for (const [key, entry] of taskInflightMap) {
      const pane = capturePane(entry.session, entry.host)
      // #3490: a Codex 0.172 placeholder is not a parked prompt; the helper re-reads that case dim-stripped.
      const state = pane != null ? paneStateConsideringCodexGhost(pane, () => captureParkedInputView(entry.session, entry.host)) : null
      // Record evidence that the injection actually started a turn. 'busy' is
      // the direct observation; the transcript mtime covers the task that ran
      // and finished entirely between two sweeps, which no pane sample would
      // ever catch. Deliberately NOT set on 'typing': that state means our
      // prompt is parked UNSENT in the input box, which the resubmit loop owns
      // -- counting it as a turn would re-open the silent-loss hole from the
      // other side.
      let lastMtimeSeen: number | null = null
      if (!entry.sawTurn) {
        // CODEXEVID d72ba2bd: also weigh the newest Codex rollout mtime for a
        // local agent whose pane runs OpenAI Codex -- the Claude transcript of
        // those agents never moves, which made every fast task read 'lost' and
        // re-deliver (measured 2026-11-15: 38 duplicate runs in one day).
        // Only the agent's own rollouts count (session_meta cwd under its
        // workspace), so another agent on the same seat cannot suppress 'lost'.
        // codexSessionDirsFor returns [] unless the agent's persisted engine config says
        // codex, so a Claude-Code agent never pays for this.
        let codexMtime: (() => number | null) | undefined
        if (entry.host == null) {
          try {
            const codexDirs = await codexSessionDirsFor(entry.agentName)
            if (codexDirs.length > 0) {
              const rolloutMtime = await codexAgentRolloutMtime(codexDirs, entry.workingDir, entry.injectedAt)
              codexMtime = () => rolloutMtime
            }
          } catch {
            codexMtime = undefined // no codex evidence: behave exactly as before
          }
        }
        const probed = probeTurnEvidence(entry, state, codexMtime != null ? { codexMtime } : {})
        lastMtimeSeen = probed.mtimeSeen
        if (probed.sawTurn) entry.sawTurn = true
      }
      // A queued delivery's stage in the agent's queue directory, read for
      // viaWorksource entries ONLY -- the typed path has no queue item to ask
      // about, and the answer is what separates "still in pending/, nobody
      // picked it up" from "handed over / finished" inside decideTaskTimeout.
      // worksourceItemStage never throws, so an unreadable queue directory
      // degrades to null (an ordinary hold) instead of taking the sweep down.
      const worksourceStage = entry.viaWorksource && entry.worksourceItemId != null
        ? worksourceItemStage(entry.agentName, entry.worksourceItemId)
        : undefined
      // Track how long this item's CURRENT stay in pending/ has lasted. Two
      // rules keep a healthy queue out of the alert. First, the stage alone
      // cannot tell a dead reader from a working one that just re-offered an
      // unacknowledged item: the run is stamped on the first sweep that sees
      // pending/ and cleared the moment the item is seen in active/ or done/
      // -- a stage of null/undefined (unreadable queue directory) leaves the
      // stamps untouched, since it is no signal either way. Second, a busy
      // reader with a backlog ahead of our item keeps it in pending/ for many
      // sweeps while the queue IS being consumed: the run restarts whenever
      // the head of pending/ recorded by the previous sweep has since moved
      // on to active/ or done/, so only a pending run during which the queue
      // made NO progress can ever span the grace window.
      if (entry.viaWorksource === true) {
        if (worksourceStage === 'pending') {
          if (entry.worksourcePendingEnteredAt == null) entry.worksourcePendingEnteredAt = now
          if (entry.worksourcePendingSince == null) {
            entry.worksourcePendingSince = now
          } else if (entry.worksourcePendingHead != null) {
            const prevHeadStage = worksourceItemStage(entry.agentName, entry.worksourcePendingHead)
            // the previous head left pending/: the reader is consuming the queue, restart the run
            if (prevHeadStage === 'active' || prevHeadStage === 'done') entry.worksourcePendingSince = now
          }
          const head = worksourcePendingHead(entry.agentName)
          if (head != null) entry.worksourcePendingHead = head
        } else if (worksourceStage === 'active' || worksourceStage === 'done') {
          entry.worksourcePendingSince = undefined
          entry.worksourcePendingHead = undefined
          entry.worksourcePendingEnteredAt = undefined
        }
      }
      const decision = decideTaskTimeout(entry, state, now, {
        graceMs: TASK_FIRE_GRACE_MS,
        timeoutMs: entry.timeoutMs,
        maxTrackMs: TASK_FIRE_MAX_TRACK_MS,
        ownerExtraMs: OWNER_ESCALATION_EXTRA_MS,
      }, worksourceStage)
      // The alert texts for the pending branch name the queue (and the item)
      // instead of pane busyness; the busy-path texts stay the default. The
      // same predicate as decideTaskTimeout's ladder, so a busy-path alert that
      // happens to sample a one-poll requeue never claims the item was not
      // picked up.
      const pendingReason: 'worksource-pending' | undefined =
        isWorksourceItemStuckInPending(entry, worksourceStage, now, TASK_FIRE_GRACE_MS)
          ? 'worksource-pending'
          : undefined
      // The pending wording counts the item's current stay in pending/, not the time since the injection (an item
      // requeued after a long hand-over has stood there only since the requeue) and not the pending run the
      // decisions time, which queue progress restarts.
      const alertElapsedMs = pendingReason === 'worksource-pending' && entry.worksourcePendingEnteredAt != null
        ? now - entry.worksourcePendingEnteredAt
        : now - entry.injectedAt
      // PROMPTCSONK923: record what actually ARRIVED, from the transcript. On
      // a closing decision this is the last look, so a head-only arrival is
      // recorded as 'tail-lost' instead of waiting for a tail that is not
      // coming. Bookkeeping only: never alters the decision below, never
      // throws into the sweep.
      const closing = decision === 'done' || decision === 'abandoned' || decision === 'lost'
      const verdict = checkTaskDeliveryIntegrity(entry, closing)
      if (verdict != null) {
        entry.deliveryVerdict = verdict
        if (entry.runId != null) {
          try {
            setTaskRunDelivery(entry.runId, verdict)
          } catch (err) {
            logger.warn({ err, task: entry.taskName, runId: entry.runId }, 'Failed to record task-run delivery verdict')
          }
        }
        if (verdict === 'intact-queued') {
          // Whole, not damaged: the pane was busy, so the agent got it inside the running turn (card c8a6c2cc).
          logger.info(
            { task: entry.taskName, agent: entry.agentName, session: entry.session, runId: entry.runId, delivery: verdict },
            'Scheduled prompt arrived whole but queued -- the pane was busy, the agent received it inside the running turn',
          )
        } else if (verdict !== 'intact') {
          logger.warn(
            { task: entry.taskName, agent: entry.agentName, session: entry.session, runId: entry.runId, delivery: verdict },
            'Scheduled prompt did NOT arrive as typed -- the session transcript shows a damaged delivery',
          )
        }
      }
      // QUOTADONE1231: a turn that ended on a quota error is not a finished run. While the pane shows the wall Claude
      // Code resumes from by itself, the run is left to it (a second delivery would run the task twice); the grace
      // window after the wall covers the moment between the wall going away and the resumed turn showing.
      let quotaState: RunQuotaState | null = null
      const ended = decision === 'done' || decision === 'abandoned'
      if (ended) {
        const walled = pane != null && detectQuotaWall(pane) != null
        if (!(walled && entry.quotaWaiting)) quotaState = checkTaskQuotaState(entry)
        if (walled && (entry.quotaWaiting || quotaState != null)) {
          if (!entry.quotaWaiting) {
            logger.warn(
              { task: entry.taskName, agent: entry.agentName, session: entry.session, runId: entry.runId, quota: quotaState },
              'Scheduled run met an empty plan quota -- Claude Code continues it when the quota is back, keeping the run open',
            )
          }
          entry.quotaWaiting = true
          entry.injectedAt = now
          continue
        }
        if (quotaState != null && entry.quotaWaiting && now - entry.injectedAt < TASK_FIRE_GRACE_MS) continue
      }
      if (decision === 'done' && checkTaskAuthFailure(entry)) {
        // DOCKERUNAUTHRUN1118: the pane went idle after a turn, but the only reply was Claude Code's own "Not logged
        // in" error: the session could not work, so this is not a success. Recorded as outcome 'unauth' (the
        // delivery verdict stays what the transcript showed: the prompt did arrive). Not a success for a once task
        // either, so settleOnceAfterRun is not called and the task stays enabled. No retry is queued: a redelivery
        // would meet the same login wall, and the session itself is the reauth healer's to report.
        logger.warn(
          { task: entry.taskName, agent: entry.agentName, session: entry.session, runId: entry.runId, delivery: entry.deliveryVerdict ?? null },
          'Scheduled run hit a session that is not logged in -- the only reply was an authentication error; recorded as unauth, NOT as done',
        )
        if (entry.runId != null) {
          try {
            markTaskRunCompleted(entry.runId, 'unauth', now)
          } catch (err) {
            logger.warn({ err, task: entry.taskName, runId: entry.runId }, 'Failed to record task-run completion')
          }
        }
        taskInflightMap.delete(key)
      } else if (quotaState != null) {
        // QUOTADONE1231: recorded as outcome 'quota', and no success for a once task (settleOnceAfterRun is not called).
        // Queued again only when the quota error was all it got: a run that had already worked is not started over.
        // Same skipIfBusy rule as a 'usage-limited' tick: the next round of a short-cadence task is on its way.
        // Looked up on disk, not through the registry gate: the retry loop drops a disabled task's row and holds a
        // refused one by itself.
        const def = onDisk.find((t) => t.name === entry.taskName)
        const requeue = quotaState === 'refused' && def != null && (!def.skipIfBusy || def.forceSend === true)
        logger.warn(
          { task: entry.taskName, agent: entry.agentName, session: entry.session, runId: entry.runId, quota: quotaState, requeue },
          'Scheduled run ended on a plan quota error -- recorded as quota, NOT as done',
        )
        if (entry.runId != null) {
          try {
            markTaskRunCompleted(entry.runId, 'quota', now)
          } catch (err) {
            logger.warn({ err, task: entry.taskName, runId: entry.runId }, 'Failed to record task-run completion')
          }
        }
        if (requeue) queueRetry(entry.taskName, entry.agentName, now, QUOTA_RETRY_REASON, entry.finding)
        taskInflightMap.delete(key)
      } else if (decision === 'done' || decision === 'abandoned') {
        // 'done' is genuine success (sawTurn was true) -- this occurrence's
        // lost-redelivery count, if any, no longer applies to a FUTURE
        // occurrence of the same task@agent key. 'abandoned' means max-track
        // age was reached WITHOUT ever seeing a turn, so the count is left in
        // place: this entry never proved anything, and the next occurrence
        // should not get a fresh full retry budget on a session that may
        // still be silently swallowing prompts.
        if (decision === 'done') {
          lostRedeliveryCounts.delete(`${entry.taskName}@${entry.agentName}`)
          settleOnceAfterRun(entry.taskName, decision, entry.deliveryVerdict, now, entry.host != null, worksourceStage === 'done')
        }
        // The one moment the system knows how the run ended. Before 2026-08-26
        // this branch only deleted the map entry, so the knowledge died here and
        // task_runs kept every row open for ever.
        if (entry.runId != null) {
          try {
            markTaskRunCompleted(entry.runId, closedRunOutcome(decision, entry.deliveryVerdict, { remote: entry.host != null, worksourceAcked: worksourceStage === 'done' }), now)
          } catch (err) {
            // Bookkeeping must never take down the sweep: the next tick still
            // needs to watch the remaining entries.
            logger.warn({ err, task: entry.taskName, runId: entry.runId }, 'Failed to record task-run completion')
          }
        }
        if (decision === 'abandoned') {
          logger.info(
            { task: entry.taskName, agent: entry.agentName, elapsedMs: now - entry.injectedAt },
            'Task-run tracking aged out before the session went idle -- recorded as abandoned, NOT as completed',
          )
        }
        taskInflightMap.delete(key)
      } else if (decision === 'alert') {
        sendTaskInflightMainAgentNotice(entry, alertElapsedMs, pendingReason)
        entry.alerted = true
      } else if (decision === 'escalate') {
        sendTaskTimeoutAlert(entry, alertElapsedMs, pendingReason)
        entry.ownerAlerted = true
      } else if (decision === 'lost' && !entry.parkedEnterSent && isOwnPromptParkedOverfull(pane, getInjectedPrompt(entry.session))) {
        // Not lost: our prompt is parked in a box taller than the pane, where
        // every idle probe is blind (SCHEDLOST915). Re-queueing here typed the
        // redelivery ON TOP of the parked copy and the round later ran with the
        // prompt twice. One Enter submits it (settled bare Enter recovered 3/3
        // parked rounds in the reproduction). Once per entry: if it still has
        // not started a turn by the next sweep, the ordinary lost path runs.
        entry.parkedEnterSent = true
        const res = await withSessionSendLock(entry.session, entry.host, 'recover', async (): Promise<boolean> => {
          const fresh = capturePane(entry.session, entry.host)
          if (!isOwnPromptParkedOverfull(fresh, getInjectedPrompt(entry.session))) return false
          return sendEnterToSession(entry.session, entry.host)
        })
        logger.warn(
          { task: entry.taskName, agent: entry.agentName, session: entry.session, elapsedMs: now - entry.injectedAt, entered: res.ran ? res.value : false },
          'Scheduled prompt parked in an overfull input box -- pressed Enter instead of recording lost',
        )
      } else if (decision === 'lost') {
        // The prompt was typed into a session that never acted on it. Undo the
        // success bookkeeping: overwrite the run record and drop the lastRun
        // stamp so the occurrence is no longer considered served, then queue
        // the redelivery. The retry queue is the right owner from here -- it
        // already refuses to inject into a session that is not ready and keeps
        // the row (with its aged-retry alert) until the session is rescued.
        //
        // Bounded by MAX_LOST_REDELIVERIES: past the cap this stops re-queueing
        // and notifies instead of retrying forever (see the constant's comment
        // for the incident this closes).
        const lostKey = `${entry.taskName}@${entry.agentName}`
        const priorAttempts = lostRedeliveryCounts.get(lostKey) ?? 0
        const attempts = priorAttempts + 1
        lostRedeliveryCounts.set(lostKey, attempts)
        // Diagnostic fields (SCHEDLOST914): the 2026-09-13 memoria-heartbeat
        // false-lost incident could not be root-caused after the fact --
        // the transcript proved the turn ran and finished well inside the
        // grace window, yet this branch still fired. Without knowing what
        // readTranscriptMtimeFromProjectDir actually saw at decision time
        // (null? stale? resolved to the wrong dir?) that contradiction is
        // unfalsifiable from logs alone. These fields make the next
        // occurrence self-diagnosing instead of requiring this same
        // after-the-fact transcript archaeology.
        logger.warn(
          {
            task: entry.taskName,
            agent: entry.agentName,
            session: entry.session,
            elapsedMs: now - entry.injectedAt,
            attempts,
            injectedAt: entry.injectedAt,
            workingDir: entry.workingDir,
            configDirs: entry.configDirs,
            remoteWorkdir: entry.remoteWorkdir,
            paneState: state,
            mtimeSeen: lastMtimeSeen,
            mtimeAheadOfInjectMs: lastMtimeSeen != null ? lastMtimeSeen - entry.injectedAt : null,
          },
          'Scheduled injection never started a turn (session accepted the keystrokes but stayed idle) -- recording as lost',
        )
        // Close the run this injection opened before recording the loss, so the
        // original row does not stay open for ever alongside its own 'lost' row.
        if (entry.runId != null) {
          try { markTaskRunCompleted(entry.runId, 'lost', now) } catch { /* non-fatal */ }
        }
        appendTaskRun(entry.taskName, entry.agentName, 'lost')
        if (scheduleLastRun.get(entry.taskName) === entry.injectedAt) {
          scheduleLastRun.delete(entry.taskName)
          persistScheduleLastRun()
        }
        if (decideLostRedeliveryAction(priorAttempts) === 'giveup') {
          appendTaskRun(entry.taskName, entry.agentName, 'lost-giveup')
          sendLostRedeliveryGiveUpNotice(entry, attempts)
          lostRedeliveryCounts.delete(lostKey)
        } else {
          queueRetry(entry.taskName, entry.agentName, now, 'lost-injection', entry.finding)
        }
        taskInflightMap.delete(key)
      }
    }

    // Retry tasks that were busy-skipped on earlier ticks (persisted in
    // pending_task_retries so they survive dashboard restart). Each occurrence
    // is scanned by exactly one tick's (fromMs, now] window, so once the noon
    // occurrence's window has passed a busy-at-noon task would never run that
    // day without this queue. We NEVER abandon -- the operator can cancel from
    // the UI if a retry has become obsolete.
    const pendingRows = listPendingTaskRetries()
    const pendingKeys = new Set<string>()
    for (const row of pendingRows) {
      // Locate the task definition. If it was deleted meanwhile, drop the
      // retry silently -- nothing to fire.
      const taskDef = tasks.find(t => t.name === row.task_name)
      if (!taskDef) {
        // A task still on disk that the registry gate skipped is NOT gone: the
        // skip can be transient (an updater mid-refresh, a one-off
        // registry-error) or end with the operator re-registering it. Keep its
        // retry; it fires (the registered content) once the gate passes again.
        // Not for a DISABLED on-disk task: the operator's disable drops the
        // retry (as below), else re-registering and enabling it later would
        // fire the stale retry at once. Matched on `name`, the key the retry
        // rows are written under (insertPendingTaskRetryIfNew(task.name, ...)).
        if (onDisk.some(t => t.name === row.task_name && t.enabled !== false)) continue
        dropRetry(row.task_name, row.agent_name)
        continue
      }
      // Honor the operator's disable action: if the task was toggled off
      // while the retry sat in the queue, drop the retry so a long-stuck
      // task doesn't surprise-fire the moment the session frees up.
      if (!taskDef.enabled) {
        dropRetry(row.task_name, row.agent_name)
        continue
      }

      // Register the key only once we know the retry is live, so the cron
      // loop below doesn't treat a dead row as a reason to skip.
      const key = `${row.task_name}@${row.agent_name}`
      pendingKeys.add(key)
      if (quotaRetryHeld(row, now)) continue

      // The finding this row was queued with (PRECHECKONCE1223, queueRetry). The
      // pre-check runs here only when there is none: a dashboard restart since.
      const retryPc = await retryPreCheck(taskDef, row.agent_name, now)
      // TESTFOLLOWUP1007G: a pre-check runs off the event loop for up to its
      // time limit, and the operator may disable or delete the task, or cancel
      // this retry, meanwhile. The checks above saw the state from before the
      // await, so read both again before acting on the answer. Nothing fires
      // here; a disabled or deleted task's row is dropped by the checks above
      // on the next tick, as for any other retry. SCHEDRECHECK1007: the task
      // is re-read even without a pre-check (an earlier row's fire in this
      // tick awaits too), and the fire below uses the CURRENT definition.
      const current = currentEnabledTask(row.task_name)
      if (!current) continue
      if (taskDef.preCheck && !getPendingTaskRetry(row.task_name, row.agent_name)) continue
      if (retryPc.skip) {
        dropRetry(row.task_name, row.agent_name)
        appendTaskRun(row.task_name, row.agent_name, 'skipped')
        continue
      }

      const view = toPendingRetryView(row, now)
      // The worksource item id is bound to row.first_attempt -- NOT the
      // scheduled occurrence but the time of the FIRST BUSY HIT that created
      // this row (insertPendingTaskRetryIfNew(..., now, ...)), and there is one
      // row per task and agent, not per occurrence. Binding the id to it still
      // dedupes in practice: every retry of the row re-derives the same id
      // (updatePendingTaskRetry never touches first_attempt), and the row only
      // exists at all when the cron path did not queue the item. It is a
      // dedupe key, not an occurrence key -- do not read it as the scheduled
      // minute.
      const result = await attemptFireTask(current, row.agent_name, now, retryPc.prefix, undefined, { kind: 'occurrence', at: row.first_attempt })
      if (result === 'fired') {
        dropRetry(row.task_name, row.agent_name)
        continue
      }
      // 'missing' used to DELETE the retry row here -- a silent abandonment
      // that contradicts the never-abandon policy above. The one real-world
      // window where it bites: the target session vanishes during a main-agent
      // restart, auto-start fails once, and a queued daily task (e.g. a
      // morning briefing, 2026-07-13) is dropped with only a debug log. Keep
      // the row instead; the alertDue path below surfaces a long-stuck one to
      // the operator, and the run-log records the state.
      if (result === 'missing' && row.last_reason !== 'missing') {
        // Log the TRANSITION into missing only (a stuck-missing task would
        // otherwise write a row per 60s tick); the pending row itself keeps
        // the live state.
        appendTaskRun(row.task_name, row.agent_name, 'missing-retrying')
      }
      // Still busy or errored: refresh the retry row and alert ONCE if
      // the age crossed the threshold. `updatePendingTaskRetry` returns
      // false when the row has been cancelled between load and now --
      // in that case, do not re-insert (the operator's cancel wins) and
      // do not alert.
      const reason = result === 'mcp-missing' ? mcpMissingReason(row.task_name, row.agent_name) : result
      const stillPresent = updatePendingTaskRetry(row.task_name, row.agent_name, now, reason)
      if (stillPresent && view.alertDue) sendPendingRetryMainAgentNotice(view, now, current)
      if (stillPresent && view.ownerAlertDue) sendPendingRetryAlert(view, now)

      // SCHEDPARK814 stale-parked-input janitor. A 'busy' verdict that keeps
      // repeating past the threshold is the one case worth a second look: the
      // pane may not be working at all, just holding an unsubmitted line that
      // pins isSessionReadyForPrompt false forever (see the constant's note).
      // Only 'busy' qualifies -- 'starting', 'missing', 'first-run' and
      // 'mcp-missing' each have their own owner, and none of them is fixed by
      // emptying the input box. clearStaleParkedInput does the identifying and
      // refuses anything that is genuinely mid-turn; if it clears, the next
      // tick's retry delivers on its own.
      if (stillPresent && result === 'busy' && view.ageMs > SCHEDULE_JANITOR_PARKED_MIN_AGE_MS && !targetSessionRefused(current)) {
        const { session, host } = resolveTaskTarget(current, row.agent_name)
        if (await clearStaleParkedInput(session, host)) {
          logger.warn(
            { task: row.task_name, agent: row.agent_name, session, waitingMs: view.ageMs, attempts: row.attempt_count },
            'schedule-runner: cleared stale parked input on a long-deferred retry target; delivery resumes next tick',
          )
        }
      }
    }

    // Fire in injection-priority order, not directory order: with several
    // tasks due in one window, each injection delays the next by seconds to a
    // minute, so forceSend/task entries must reach the session before the
    // routine heartbeats (see taskInjectionRank). listScheduledTasks() builds
    // a fresh array every tick, so the in-place sort leaks nowhere.
    tasks.sort((a, b) => taskInjectionRank(a) - taskInjectionRank(b))

    // One read per tick, shared by every task the loop considers: the whole
    // fleet draws on ONE subscription quota pool, so the gate below asks the
    // same snapshot about all of them.
    const quotaSnapshot = readQuotaSnapshot()
    noteQuotaBlindness(quotaSnapshot, now)
    const quotaHardAtPercent = readQuotaHardAtPercent()

    for (const task of tasks) {
      if (!task.enabled) continue
      const occurrenceMs = cronPrevOccurrence(task.schedule, fromMs, now)
      if (occurrenceMs == null) continue

      // Prevent double-firing across a restart: skip if the task already ran at
      // or after the start of this scan window (its occurrence is already
      // recorded, so re-scanning the catch-up window must not fire it again).
      const lastRun = scheduleLastRun.get(task.name) || 0
      if (lastRun >= fromMs) continue

      // How late is this occurrence, and is it still worth running? An
      // occurrence the owning tick never scanned (process down, dropped tick)
      // is executed as a catch-up while it is still useful, and recorded as
      // 'missed' + reported once it is not -- the previous code fired anything
      // inside the flat window regardless of age and dropped everything older
      // without a word. Age is measured from the tick's own `now`, captured
      // before any injection, so a slow tick cannot inflate it.
      const ageMs = now - occurrenceMs
      const decision = decideCatchUp(task, ageMs)
      if (decision === 'stale') {
        logger.warn(
          { task: task.name, ageMinutes: Math.round(ageMs / 60000), maxAgeMinutes: catchUpMaxAgeMs(task) / 60000 },
          'Scheduled occurrence missed while the scheduler was down and is too stale to catch up -- recording as missed',
        )
        staleThisTick.push({ task: task.name, ageMs, type: task.type, schedule: task.schedule })
        const missedTargets = task.agent === 'all'
          ? [MAIN_AGENT_ID, ...listAgentNames().filter(a => isAgentRunning(a))]
          : [task.agent || MAIN_AGENT_ID]
        for (const agentName of missedTargets) appendTaskRun(task.name, agentName, 'missed')
        continue
      }
      const lateCatchUpMs = decision === 'catch-up' ? ageMs : undefined
      if (lateCatchUpMs != null) caughtUpThisTick.push({ task: task.name, ageMs, type: task.type, schedule: task.schedule })

      // type='command' tasks run a raw shell command directly -- no LLM, no
      // tmux, no target agent. They self-manage failure streaks + Telegram
      // alerts. Record the run time like a fired task so the catch-up window
      // does not double-run them on a dashboard restart.
      if (task.type === 'command') {
        runCommandTask(task, now)
        scheduleLastRun.set(task.name, now)
        persistScheduleLastRun()
        continue
      }

      // HBFABRIC1003: a digest task the runner sends itself. No session, so no
      // quota gate (no LLM spend), no desktop gate and NO skipIfBusy: it has
      // to go out exactly while the main agent is busy. A failure is recorded
      // as an 'error' run and reported by the gap guard.
      if (isDirectDigestTask(task)) {
        await sendHeartbeatDigestDirect(task.name, task.agent, directDigestDeps())
        scheduleLastRun.set(task.name, now)
        persistScheduleLastRun()
        continue
      }

      const resolvedAgents = resolveTargetAgents(task)

      // Quota gate. Every heartbeat across the fleet spends from the same
      // subscription pool as the owner's own turns, so a routine background
      // check must not burn the tail of a window minutes before real work
      // needs it. Only background work is ever held back, and only on fresh
      // authoritative evidence -- an unknown quota state runs (quota-gate.ts).
      // A held-back occurrence is recorded like a pre-check skip: the tick is
      // marked as run so the catch-up window does not fire it later, and the
      // next scheduled occurrence is evaluated on its own merits.
      const quota = decideQuotaAction({
        snapshot: quotaSnapshot,
        nowMs: now,
        workClass: quotaWorkClass(task),
        essential: task.essential === true,
        hardAtPercent: quotaHardAtPercent,
      })
      if (quota.action === 'defer') {
        logger.info(
          { task: task.name, reason: quota.reason, pressure: quota.pressure },
          'Quota gate: holding back a background task until the window recovers',
        )
        scheduleLastRun.set(task.name, now)
        persistScheduleLastRun()
        for (const agentName of resolvedAgents) appendTaskRun(task.name, agentName, 'skipped')
        continue
      }

      // Opt-in agent budget hold: background tasks of agents at their hard
      // budget are deferred, recorded like the quota defer above.
      const budget = splitBudgetHeld(resolvedAgents, quotaWorkClass(task), isAgentBudgetHeld)
      for (const agent of budget.held) {
        logger.info(
          { task: task.name, agent },
          'Agent budget: holding back a background task for an agent at its hard budget',
        )
        appendTaskRun(task.name, agent, 'skipped')
      }
      if (budget.run.length === 0) {
        scheduleLastRun.set(task.name, now)
        persistScheduleLastRun()
        continue
      }
      let targetAgents = budget.run

      // PRECHECKBUSY1119: a skipIfBusy task drops its tick for a busy target
      // anyway, so its pre-check must not run for that target -- a pre-check
      // that advances its own state (marks a finding reported, starts the next
      // measurement) would lose the finding on a dropped tick. Busy targets are
      // recorded exactly like the drop below ('skipped', no last-run stamp);
      // when no target is left, the pre-check does not run at all. forceSend is
      // exempt, as in the drop. Tasks without a pre-check keep the old path.
      if (task.preCheck && task.skipIfBusy && !task.forceSend) {
        const free: string[] = []
        for (const target of targetAgents) {
          if (pendingKeys.has(`${task.name}@${target}`)) { free.push(target); continue }
          if (await targetBusyForSkipIfBusy(task, target, now)) {
            logger.info({ task: task.name, agent: target }, 'Schedule busy, skipIfBusy=true: dropping tick before its pre-check runs')
            appendTaskRun(task.name, target, 'skipped')
          } else {
            free.push(target)
          }
        }
        if (free.length === 0) continue
        targetAgents = free
      }

      // Run pre-check once per task (not per agent) since it queries shared
      // state (DB, filesystem) that does not vary by target agent.
      // CRONPRECHECKSYNC1007: off the event loop, like the retry loop's, so a
      // pre-check that calls the dashboard's own API gets its answer. The
      // tickRunning guard holds the next tick while this one awaits.
      // PRECHECKONCE1223: a target that waits fires with the finding it waits with; when all of them do, a new one is for nobody.
      const notWaiting = targetAgents.filter((a) => !pendingKeys.has(`${task.name}@${a}`))
      if (task.preCheck && notWaiting.length === 0) continue
      const cronPc = await runPreCheckAsync(task)
      rememberPreCheckAnswer(task, now, cronPc)
      // The await is new here, so a task disabled or deleted while its
      // pre-check ran is left alone: no fire (the per-target re-read below
      // would catch that too) and no 'skipped-precheck' run or last-run stamp
      // for a task that is no longer on.
      if (task.preCheck && !currentEnabledTask(task.name)) {
        logger.info({ task: task.name }, 'Schedule dropped: the task was disabled or deleted while its pre-check ran')
        continue
      }
      if (cronPc.skip) {
        scheduleLastRun.set(task.name, now)
        persistScheduleLastRun()
        for (const agentName of targetAgents) {
          // 'skipped-precheck', not plain 'skipped': a stall detector reading
          // task_runs must be able to tell "the preCheck measured nothing to
          // do" (a healthy quiet round -- the state file legitimately stays
          // stale) from a busy/quota skip, which can just as well be masking
          // a stuck agent. Same reason 'skipped-desktop-lock' is its own
          // status; the run-history UI falls back to the raw string.
          appendTaskRun(task.name, agentName, 'skipped-precheck')
        }
        continue
      }

      // DESKTOP GATE. Only rounds that drive the screen wait for the lock;
      // everything else (email, kanban, memory, watchdogs) keeps running. A
      // blanket suspension would produce blanket silence, and silence is what
      // nobody questions.
      //
      // The skip is RECORDED, never silent: a dropped tick with no trace is
      // indistinguishable from "there was nothing to do", which is exactly how
      // a missed customer message disappears. Observed the day this was built:
      // two consecutive WhatsApp rounds were lost behind two GUI rounds and
      // only a human noticing the gap brought them back.
      if (task.requiresDesktop) {
        const gate = decideDesktopGate({
          requiresDesktop: true,
          lock: readDesktopLock(),
          now,
          agent: task.agent === 'all' ? null : (task.agent || MAIN_AGENT_ID),
        })
        if (gate.action === 'skip') {
          logger.info({ task: task.name, reason: gate.reason }, 'Schedule skipped: desktop locked')
          scheduleLastRun.set(task.name, now)
          persistScheduleLastRun()
          for (const agentName of targetAgents) {
            appendTaskRun(task.name, agentName, 'skipped-desktop-lock')
            recordDesktopSkip({
              task: task.name,
              agent: agentName,
              at: now,
              lockOwner: gate.lockOwner ?? null,
              lockedUntil: gate.lockedUntil ?? null,
              reason: gate.reason,
            })
          }
          continue
        }
        if (gate.action === 'run-lock-expired') {
          // Not a skip: we run. But an expired lock is a finding (bad estimate
          // or a holder that died), so it is never passed over quietly.
          logger.warn({ task: task.name, reason: gate.reason }, 'Schedule ran through an EXPIRED desktop lock')
        }
      }

      for (const agentName of targetAgents) {
        const key = `${task.name}@${agentName}`
        // If already queued for retry from an earlier tick, leave it to
        // the retry handler -- don't re-queue or double-fire.
        if (pendingKeys.has(key)) continue
        // SCHEDRECHECK1007: `task` is from the list read at the start of the
        // tick, and every await since (an earlier task's fire, this task's fire
        // at an earlier target, a direct digest) let the operator change it.
        // Fire with the definition as it is now; a task disabled or deleted
        // meanwhile fires at none of its remaining targets.
        const current = currentEnabledTask(task.name)
        if (!current) break
        // SCHEDFRESH1007: the target list above is from the tick's snapshot too.
        // If the task's `agent` field changed meanwhile, a remaining target that
        // the current definition no longer names does not fire. A target the
        // edit ADDED is not fired in this tick; the next occurrence reaches it.
        if (current.agent !== task.agent && !resolveTargetAgents(current).includes(agentName)) {
          // SCHEDALLPIN1007: a dropped target leaves a line, not silence.
          logger.info(
            { task: task.name, agent: agentName, agentFieldWas: task.agent, agentFieldNow: current.agent },
            'Schedule target dropped: the task\'s agent field changed during the tick',
          )
          continue
        }
        const result = await attemptFireTask(current, agentName, now, cronPc.prefix, lateCatchUpMs, { kind: 'occurrence', at: occurrenceMs })
        // Some of the branches below queue nothing (skipIfBusy, a failed send). A row that a run-now queued during this round
        // takes the finding then too (PRECHECKONCE1223).
        if (result !== 'fired' && getPendingTaskRetry(task.name, agentName)) queueRetry(task.name, agentName, now, result, cronPc.prefix)
        if (result === 'starting') {
          // Agent was auto-started this tick. ALWAYS enqueue the retry that
          // delivers the prompt once the session is ready -- skipIfBusy must
          // NOT drop it (that flag is for genuinely-busy short-cadence tasks;
          // here we deliberately woke the agent for its scheduled run). The
          // pending-retry loop then sends as soon as Claude has booted.
          queueRetry(task.name, agentName, now, 'starting', cronPc.prefix)
        } else if (result === 'busy') {
          // A forceSend task only ever reports 'busy' from the context-
          // saturation deferral inside attemptFireTask -- every other busy
          // state is bypassed. Dropping that on skipIfBusy would turn the
          // deferral into a silent loss, so forceSend is exempt from the
          // skip and always queues the retry.
          if (current.skipIfBusy && !current.forceSend) {
            // Opt-in skip for short-cadence tasks (e.g. 30-min heartbeats):
            // a single missed tick is harmless because the next one is
            // already on the way, and queueing them produces spurious
            // "60 perce varakozik" Telegram alerts whenever the operator
            // is having an active conversation in the channels session.
            // Daily/weekly schedules keep skipIfBusy=false so the queue
            // + alert path catches a long-running busy state.
            logger.info({ task: task.name, agent: agentName }, 'Schedule busy, skipIfBusy=true: dropping tick silently')
            appendTaskRun(task.name, agentName, 'skipped')
            continue
          }
          // First encounter -- insert a new pending row. If somehow a
          // row already exists (race with a just-cancelled retry), do
          // nothing so the cancel wins the tiebreak.
          queueRetry(task.name, agentName, now, 'busy', cronPc.prefix)
        } else if (result === 'mcp-missing') {
          // Deliberately NOT honoring skipIfBusy here: dropping a tick because
          // a required MCP is dead would be exactly the silent starvation this
          // pre-check exists to eliminate. The retry row keeps the task alive
          // until the server returns, and the alert names the dead server.
          queueRetry(task.name, agentName, now, mcpMissingReason(task.name, agentName), cronPc.prefix)
        } else if (result === 'respawning') {
          // #1954: exempt from skipIfBusy like 'first-run'. The hold lasts
          // under two minutes, so the retry lands within a tick or two; a
          // dropped tick would make the respawn itself cost a scheduled run.
          queueRetry(task.name, agentName, now, 'respawning', cronPc.prefix)
        } else if (result === 'usage-limited') {
          if (current.skipIfBusy && !current.forceSend) {
            // Short-cadence task (same rule as 'busy' above): recorded, not
            // queued. The next tick is already on the way and evaluates the
            // pane on its own; the gate has told the owner once. Marked as run
            // so the catch-up window does not re-fire it.
            scheduleLastRun.set(task.name, now)
            persistScheduleLastRun()
            appendTaskRun(task.name, agentName, 'skipped-usage-limit')
          } else {
            // Daily/weekly task: queued like 'busy'. The banner may be a STALE
            // one (it stays on screen after the limit lifts), and the retry
            // loop goes through the same gate, so the occurrence is delivered
            // by the gate's next probe (or as soon as the banner is gone)
            // instead of being lost for the day.
            queueRetry(task.name, agentName, now, 'usage-limited', cronPc.prefix)
          }
        } else if (result === 'first-run') {
          // Also exempt from skipIfBusy: a session parked on a first-run
          // dialog (fresh install) never frees up between ticks the way a
          // busy one does, so dropping ticks would starve the task with no
          // trace. The retry row keeps it alive and the aged alert names the
          // actual blocker instead of a generic "busy".
          queueRetry(task.name, agentName, now, 'first-run', cronPc.prefix)
        }
      }
    }

    // Tell the operator, in one line, what the gap cost. Only fires when this
    // tick actually caught something up or declared something too stale, which
    // in steady state is never.
    // Short-cadence heartbeats are excluded from the report on purpose. Such a
    // heartbeat is self-healing -- the next occurrence is minutes away -- so a
    // missed one is not operator-actionable, and reporting it turned a routine
    // 15-minute heartbeat into ~25 Telegram alerts a day (2026-08-24, owner
    // asked twice for it to stop). The miss is still WARN-logged and recorded
    // in task_runs, so nothing is silently lost; it just isn't pushed at a human.
    // The exclusion is by CADENCE, not by type (isMissedRunReportable): a
    // heartbeat that runs once a day is not minutes away from its next run.
    const caughtUpReportable = caughtUpThisTick.filter(e => isMissedRunReportable(e, now))
    const staleReportable = staleThisTick.filter(e => isMissedRunReportable(e, now))
    if (caughtUpReportable.length || staleReportable.length) {
      // SLEEP GUARD, narrowed on review (#1153, 2026-09-03): only a gap the
      // machine SLEPT through is operator-caused downtime worth muting. A gap
      // with no sleep record in it -- the process was down: crash, kill, a
      // failed restart -- is exactly the outage the owner wants to hear about,
      // so that one still goes to the channel. The detector only knows sleeps
      // it observed in-process, so a cold start after a power-off has no sleep
      // record and reports; that is the intended fail-loud side.
      const gapMs = pendingStartupGapMs || (now - fromMs)
      if (decideCatchUpSummaryDelivery(systemSleptBetween(now - gapMs, now)) === 'log') {
        logCatchUpSummary(caughtUpReportable, staleReportable, gapMs)
      } else {
        sendCatchUpSummary(caughtUpReportable, staleReportable, gapMs)
      }
    }
    pendingStartupGapMs = 0

    // Advance the scan window so the next tick starts exactly where this one
    // ended. Unconditional (even on busy-skip/error, which the pending-retry
    // queue owns) so the windows stay contiguous and no occurrence is scanned
    // twice or skipped.
    lastCheckMs = now
    // Liveness stamp for the NEXT process start's catch-up window. Written
    // after the scan so a crash mid-tick leaves the older (wider) stamp behind
    // and the occurrences of the crashed tick get re-scanned rather than lost.
    if (now - lastPersistedTickMs >= TICK_STATE_PERSIST_INTERVAL_MS) {
      persistLastTickMs(now)
      lastPersistedTickMs = now
    }
    } finally {
      tickRunning = false
    }
  }

  // Run immediately on start (catches missed tasks)
  setTimeout(whileNotFrozen('schedule-runner', () => { void runCheck() }), 5000)
  return setInterval(whileNotFrozen('schedule-runner', () => { void runCheck() }), SCHEDULE_TICK_MS)
}
