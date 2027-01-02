import { tmuxStderr } from './tmux-stderr.js'
import { writeMainExtraPluginsSettings } from './main-extra-plugins-settings.js'
import { decideSkipTrace, decideMenuPassTrace, type SkipTraceState } from './monitor-trace.js'
import { releaseOwnRespawnStamp, type OwnRespawnStamp } from './respawn-stamp-release.js'
import { existsSync, readFileSync, statSync, writeFileSync, utimesSync } from 'node:fs'
import { hostname, loadavg, cpus, homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { makeLazyBinResolver } from '../platform.js'
import { WEB_PORT } from '../config.js'
import { logger } from '../logger.js'
import { mainRelaunchSucceeded } from '../auto-restart.js'
import { MAIN_AGENT_ID, SERVICE_ID, BOT_NAME, CHANNEL_PROVIDER, PROJECT_ROOT, RESPAWN_ENABLED } from '../config.js'
import { launchableDistributionDefaultSync } from './default-model-guard.js'
import { agentDir, listAgentNames, readAgentChannelProvider, readAgentRemoteHost, readAgentWorksourceChannel } from './agent-config.js'
import { listKanbanCards, createAgentMessage } from '../db.js'
import {
  agentHasChannel,
  codexTelegramChannel,
  agentSessionName,
  capturePane, capturePaneWithHistory,
  captureParkedInputView, captureParkedInputViewAsync,
  clearInputBuffer,
  dismissResumeSummaryModalIfPresent,
  dismissModelConsentDialogIfPresent,
  stampFableOverageConsentSharedRoots,
  isAgentRunning,
  isSessionReadyForPrompt,
  withTmuxBatch,
  sendPromptToSession,
  startAgentProcess,
  stopAgentProcess,
  scheduleIdentitySetup,
  ensureMainAgentIsolatedConfigDir,
  ensureSharedClaudeOnboarded,
  hasFleetOauthToken,
  FLEET_OAUTH_TOKEN_PATH,
  answerFirstRunGates,
  shSingleQuote,
  fleetVenvPathPrefix,
  disallowedToolsFlag,
} from './agent-process.js'
import { sendSystemDirective } from './system-directive.js'
import { isRestartInFlight, beginRestart, endRestart } from './restart-lock.js'
import { cancelRestartWake } from './restart-wake.js'
import { paneRunsClaude, scheduleHardRestartVerify } from './hard-restart-verify.js'
import { freshSupervisor, launchdReloadVerdict, reloadWindowSec, runningChannelsSupervisors, runningChannelsSupervisorsAsync, supervisorWaitDecision, type SupervisorWait } from './channels-supervisor.js'
import { resolveMainConfigDecision, type MainConfigDecision } from './main-config-decision.js'
import { cfgKindFromDecision, mainAuthConflictText, prepareMainAuth } from './main-auth.js'
import { mainCustomProviderLaunchEnv, MainCustomProviderBroken } from './main-custom-provider-env.js'
import { runMainContinueRestart, type ContinueRestartResult } from './main-rotation-continue.js'
import { withSessionSendLock } from './session-send-lock.js'
import { reapChannelOrphans, reapDetachedChannelClaudes, collectPollerEvidence, reapForeignMainPollers, reapGromzoOrphans, scheduleGromzoOrphanReap } from './channel-poller-reap.js'
import { probeTelegramConflict } from './channel-conflict-probe.js'
import { schedulePluginUnlockAfterRespawn, wasPluginConfirmedAbsent, clearPluginAbsent, isUnlockSequenceInFlight } from './channel-plugin-unlock.js'
import { getInjectedPrompt, matchesInjectedPrompt } from './injected-prompt-registry.js'
import { parkedShapeForLog } from './parked-shape.js'
import {
  detectPaneState, idleConsideringDimGhost, detectQuotaWall, decidePaneErrorAlert, detectsBlockingMenu, detectsPermissionDialog, detectsFirstRunGate, detectsModelConsentDialog, type PaneErrorAlertState, type PaneState,
  stuckInputSignature, decideStuckInputRecovery, parkedChannelInput,
  parkedInputText, shouldClearTruncatedPreamble,
  parkedInputRowCount, submitLanded, decideStuckInputAction,
  parkedScheduledTaskInput, parkedMachineOriginInput, parkedMainInputHasRemedy, paneTurnInFlight,
  type StuckInputState, type StuckInputThresholds, type StuckInputAction,
  type StuckInputActionFacts,
} from '../pane-state.js'
import { MAIN_CHANNELS_SESSION, MAIN_CHANNELS_PLIST } from './main-agent.js'
import { recordChannelEvent } from './channel-event-log.js'
import { notifyChannel, type AlertMeta } from '../notify.js'
import type { PermPromptEscalationState } from './permission-prompt-escalation.js'
import { sendRoutineAlert, sendOwnerActionAlert } from './routine-alert.js'
import { runPermissionPromptPass, clearPermissionPromptAlert } from './permission-prompt-alert.js'
import { getProvider, channelStateDir, channelStateDirEnvVar, readChannelToken, type ChannelProviderType } from '../channel-provider.js'
import { attemptChannelMcpReconnect } from './channel-mcp-reconnect.js'
import { readLastIngestionTimestampAcross, mainTranscriptDirs } from './inbound-probe.js'
import { warnIfPrimaryNotAllowlisted } from './channel-drop-guard.js'
import {
  decideDownAgentAction,
  AGENT_MAX_RESTART_ATTEMPTS,
  AGENT_FAILURE_COUNT_TTL_MS,
  GIVE_UP_REALERT_MS,
  isFailureCountStale,
  etimeOutputToMs,
} from './agent-restart-policy.js'
// getClaudePidForSession + hasChannelPluginAlive live in the shared liveness
// module so the standalone channel-coordinator reuses the exact same probe.
import { getClaudePidForSession, getClaudePidForSessionAsync, hasChannelPluginAlive, probeChannelPluginLiveness, probeChannelPluginLivenessAsync, takeProcSnapshotAsync, classifyRespawnStampAdvance } from '../channel-coordinator/liveness.js'
import { colistenProviders, runColistenCheck, type ColistenState } from './main-colisten-health.js'
import { runReconcileBurst, waitReconcileGap, RECONCILE_MAIN_FIRST_MAX_WAIT_MS } from './reconcile-stagger.js'
import { getDesiredAgents } from './agent-desired-state.js'
import { lastWakeAtMs, startSleepWakeDetector, systemSleptBetween } from './sleep-wake-detector.js'
import { ROOT_SANDBOX_ENV } from './root-sandbox-env.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { menuRecoveryOnUsageLimit } from '../usage-limit-gate.js'
import { beginMainRespawn } from './main-respawn-hold.js'
import { mainAgentStateObserverLaunchEnv } from './state-observer.js'
import { measureClaudeCliVersionSync } from './claude-cli-version.js'
import { whileNotFrozen } from './fleet-freeze.js'
import { filterMainGromzoIds, mainGromzoPrimaryReady, mainGromzoSlug, MAIN_GROMZO_PLUGIN_ID } from './main-gromzo-launch.js'
import { mainChannelUnconfigured, mainSessionRunsUnconfigured } from './main-channel-configured.js'
import { flushGromzoPendingOwnerAlerts, noteGromzoColistenLiveness, setGromzoMainLive } from '../notify.js'
import { gromzoTokenExport, gromzoTokenFile } from './agent-extra-channels.js'

// Lazily resolved (see makeLazyBinResolver): a module-level `resolveFromPath`
// const throws at IMPORT time, so any environment where the binary is not
// resolvable -- a transient PATH gap, or CI where no `claude` is installed --
// fails the whole module load and takes every importer down with it. Deferring
// to first use keeps importing this module side-effect free; the resolution
// error then surfaces at the call site that actually needs the binary. This
// mirrors the pattern already used in agent-process.ts.
const tmuxBin = makeLazyBinResolver('tmux')
const claudeBin = makeLazyBinResolver('claude')
// Resolves a token-mode plan's vault secret to its plaintext value at launch
// time, inside the respawned session's own shell -- see
// buildMainSessionRespawnCmd's tokenSecretId branch. Never invoked from THIS
// process; only its path is interpolated into the respawn command string.
// Falls back to the fleet token (and fails loudly rather than exporting an
// empty token) when the plan's own secret is missing -- see the script's own
// header and PR #1304 review (c).
const RESOLVE_PLAN_TOKEN_PATH = join(PROJECT_ROOT, 'scripts', 'resolve-plan-token-env.mjs')
const CHANNELS_FAILURES_LOG_PATH = join(PROJECT_ROOT, 'store', 'channels-failures.log')
// APIKEYSCOPE1107: the 0600 file channels.sh writes for the main pane (TOKENARGV929): the token, and the key whenever
// .env has one (the main agent's own mode is a later change). A respawn sources it too (below), since the key no
// longer rides the tmux global env off a key-only install.
export const PANE_AUTH_PATH = join(PROJECT_ROOT, 'store', '.channels-pane-auth')
// MAINAUTH1107: sourced right AFTER the config branch (api: the token unset, subscription: the key unset), so neither
// CFG_ENV nor the tmux global env can add the other credential back. Written by main-auth.ts for every launch.
export const PANE_AUTH_POST_PATH = join(PROJECT_ROOT, 'store', '.channels-pane-auth-post')

/** GROMZONEEDSAUTH1109 (Samu 74033, 74110; Dani 74108): the step of a respawn command that takes Claude Code's cached
 *  needs-auth entry for the Gromzo server out of the config dir the respawned claude will read, with the same helper as
 *  channels.sh (why, and what it never touches: gromzo-needs-auth.ts). It runs IN the pane, right before claude: after
 *  respawn-pane -k killed the old claude (so that one cannot write the entry back) and after the command's own exports,
 *  so "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" is exactly the dir this claude reads. The line goes to channels-failures.log;
 *  a missing helper or a failure never stops the respawn. The same group as gromzo_needs_auth_pane_step in
 *  scripts/gromzo-needs-auth-pane.sh (a test keeps the two equal). */
export function gromzoNeedsAuthPaneStep(projectRoot: string = PROJECT_ROOT): string {
  const helper = shSingleQuote(join(projectRoot, 'scripts', 'gromzo-needs-auth-clear.mjs'))
  const log = shSingleQuote(join(projectRoot, 'store', 'channels-failures.log'))
  return `{ [ ! -f ${helper} ] || node ${helper} "\${CLAUDE_CONFIG_DIR:-\$HOME/.claude}" 2>>${log} || true; }`
}

/** MAINAUTH1107: the config decision of a dashboard respawn, with the main agent's credential decided and written for
 *  it first (pane-auth file, post-file, key approval). A respawn-pane does not run channels.sh, so without this a
 *  mode the owner switched would not reach the pane until the next channels.sh boot. A failed step is logged loudly;
 *  the respawn still goes ahead (a pane that comes up is the better outcome than none, and the owner sees why). */
export function mainRespawnConfigWithAuth(): MainConfigDecision {
  const config = resolveMainConfigDecision()
  try {
    const { decision, result } = prepareMainAuth(cfgKindFromDecision(config), config.isolatedConfigDir)
    const conflict = mainAuthConflictText(decision.conflict)
    if (!result.ok || (decision.configured === 'api' && conflict)) {
      logger.error({ configured: decision.configured, effective: decision.effective, conflict, failed: result.failed }, 'main-auth: the main agent does not run on the credential its mode asks for')
    } else {
      logger.info({ configured: decision.configured, effective: decision.effective }, 'main-auth applied for the respawn')
    }
  } catch (err) {
    logger.error({ err }, 'main-auth: could not decide the main agent credential; the respawn keeps the files of the last launch')
  }
  return config
}

// How long the agent's claude process has been running. Returns -1 when it
// cannot be determined, which the restart policy treats as "do not restart".
function getProcessAgeMs(pid: number): number {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'etime=', '-p', String(pid)], { timeout: 3000, encoding: 'utf-8' })
    return etimeOutputToMs(out)
  } catch {
    return -1
  }
}

const execFileAsyncCm = promisify(execFile)
// Async twin of getProcessAgeMs for the per-minute check(): the sweep must not hold the
// event loop on one ps per agent.
async function getProcessAgeMsAsync(pid: number): Promise<number> {
  try {
    const { stdout } = await execFileAsyncCm('/bin/ps', ['-o', 'etime=', '-p', String(pid)], { timeout: 3000, encoding: 'utf-8' })
    return etimeOutputToMs(stdout)
  } catch {
    return -1
  }
}

function resolveAgentProvider(name: string): ChannelProviderType {
  const perAgent = readAgentChannelProvider(name)
  if (perAgent === 'slack' || perAgent === 'telegram' || perAgent === 'discord') return perAgent
  return CHANNEL_PROVIDER
}

// --- Channel Plugin Health Monitor ---
// Detect when the channel plugin grandchild dies under a Claude session
// by walking the process tree. Agents recover via stop+start; for the
// main agent's channels session we can only alert + escalate, because
// killing it would terminate the live agent.

const agentDownSince: Map<string, number> = new Map()
const agentLastRestart: Map<string, number> = new Map()

// DANICTXHUROK906 (2026-09-06): the context-guard's own restart path
// (context-guard-runner.ts) stop+fresh-starts an agent, but that stop is
// INVISIBLE to this reconcile loop -- the guard never wrote agentLastRestart,
// so in the ~1s window between the guard's stop and its fresh start,
// reconcileDesiredAgents saw the agent "down" and re-launched it via
// startAgentProcess() with NO opts -> fresh=false, i.e. --continue for a
// channel-less agent. The guard's own fresh start then no-op'd ("already
// running") and the heavy prior context was resumed (measured: dani hit 94% in
// 25min on zero inbound). The guard now calls markAgentRestartPending() BEFORE
// its stop, so this loop defers for the grace window and the guard's fresh
// start wins the race.
export function markAgentRestartPending(name: string): void {
  agentLastRestart.set(name, Date.now())
}

// The reconcile grace predicate, pulled out so it is unit-testable without
// driving the whole loop. True = a (re)start for `name` happened within the
// grace window, so reconcile must NOT launch a second (non-fresh) session.
export function isWithinRestartGrace(name: string, nowMs: number = Date.now()): boolean {
  const last = agentLastRestart.get(name)
  return last != null && nowMs - last < AGENT_RESTART_GRACE_MS
}
// Agents already warned about a missing channel token, so the per-sweep probe
// does not repeat the identical WARN every minute forever (observed 2026-07-20:
// teamer, an agent with no channel token bound, emitted the same line ~1440x/day
// and drowned the log). First detection warns; repeats drop to debug. Cleared
// when a token appears so a later un-bind is announced again.
const agentNoTokenWarned: Set<string> = new Set()
// CHANNELUNCONF1110: the main session's "no channel configured" spell was logged (reset when it ends).
let mainUnconfiguredNoted = false
// Sessions whose busy-deferral cap has already been reported to the operator, so
// the alert fires once per down-spell instead of every sweep. Cleared when the
// plugin recovers (or when the agent is restarted after it goes idle).
const agentBusyDeferAlerted: Set<string> = new Set()
// Consecutive watchdog restarts (keyed by agent name) that did NOT bring the
// plugin back up. Drives exponential back-off so a plugin that crashes on every
// launch (e.g. a broken third-party channel plugin) is not restarted on a fixed
// short cadence forever -- which restarts the WHOLE agent every few minutes and
// renders it unusable. Reset to 0 the moment the plugin is seen alive again.
// Persisted to disk so a dashboard process restart does not reset the counter and
// restart a channel plugin that has already been given up on (bug: dashboard PID
// bounce wiped in-memory counters, restarting agents indefinitely on every boot).
const agentRestartFailures: Map<string, number> = new Map()
let agentRestartFailuresInitialized = false

function agentFailuresPath(agentName: string): string {
  return join(PROJECT_ROOT, 'store', `.agent-failures-${agentName}`)
}

function giveUpAlertPath(agentName: string): string {
  return join(PROJECT_ROOT, 'store', `.agent-giveup-alert-${agentName}`)
}

function loadPersistedAgentFailures(agentName: string): number {
  const path = agentFailuresPath(agentName)
  try {
    const n = parseInt(readFileSync(path, 'utf-8').trim(), 10)
    if (!Number.isFinite(n) || n < 0) return 0
    if (n === 0) return 0
    // A count nobody has written to for a day describes an incident that is
    // over, or one whose own persistence is what keeps it alive: past the cap
    // nothing restarts the plugin, so nothing can ever observe it healthy and
    // clear the count. Finy's sat at 6 from 2026-07-09 for five days. Ageing
    // it out lets the watchdog try again instead of honouring a frozen verdict.
    let mtimeMs: number | null = null
    try {
      mtimeMs = statSync(path).mtimeMs
    } catch {
      mtimeMs = null
    }
    if (isFailureCountStale(mtimeMs, Date.now(), AGENT_FAILURE_COUNT_TTL_MS)) {
      logger.info(
        { agent: agentName, failures: n, ageHours: mtimeMs != null ? Math.round((Date.now() - mtimeMs) / 3600000) : null },
        'channel-monitor: persisted restart failure count is stale -- starting the agent with a clean slate',
      )
      return 0
    }
    return n
  } catch {
    return 0
  }
}

function loadGiveUpAlertAt(agentName: string): number | null {
  try {
    const n = parseInt(readFileSync(giveUpAlertPath(agentName), 'utf-8').trim(), 10)
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

function saveGiveUpAlertAt(agentName: string, atMs: number): void {
  try {
    writeFileSync(giveUpAlertPath(agentName), String(atMs))
  } catch (err) {
    logger.debug({ err, agentName }, 'Failed to persist give-up alert timestamp (non-fatal)')
  }
}

function clearGiveUpAlertAt(agentName: string): void {
  try {
    writeFileSync(giveUpAlertPath(agentName), '0')
  } catch { /* best effort */ }
}

function savePersistedAgentFailures(agentName: string, count: number): void {
  try {
    writeFileSync(agentFailuresPath(agentName), String(count))
  } catch (err) {
    logger.debug({ err, agentName }, 'Failed to persist agent restart failures (non-fatal)')
  }
}

function clearPersistedAgentFailures(agentName: string): void {
  try {
    writeFileSync(agentFailuresPath(agentName), '0')
  } catch { /* best effort */ }
}

function ensureAgentRestartFailuresInitialized(): void {
  if (agentRestartFailuresInitialized) return
  agentRestartFailuresInitialized = true
  for (const a of listAgentNames()) {
    const persisted = loadPersistedAgentFailures(a)
    if (persisted > 0) {
      agentRestartFailures.set(a, persisted)
      logger.info({ agent: a, failures: persisted }, 'channel-monitor: restored persisted restart failure count from disk')
    }
  }
}
// Global stagger for channel-down restarts. On Claude Code 2.1.193 a sub-agent's
// --channels plugin only LOADS on a fresh (no --continue) launch, and several
// such cold-boots at once race on the shared plugin cache so NONE attach a
// poller. Serialise: at most one channel-down restart per this interval,
// fleet-wide, so each fresh cold-boot completes in isolation.
let lastChannelAgentRestartAt = 0
const CHANNEL_RESTART_STAGGER_MS = 90_000
const AGENT_RESTART_GRACE_MS = 90_000
// Floor frequency for the backed-off restart: even a long-down plugin is still
// retried at least this often, in case an external fix brings it back.
const AGENT_MAX_RESTART_GRACE_MS = 60 * 60 * 1000 // 1h
// A freshly started agent can take well over the first-probe window to bring
// its channel plugin up (a large-context model launched with --continue spawns
// the plugin only after a slow session load). Never restart a process younger
// than this on a "plugin down" reading, or the watchdog crash-loops it.
const AGENT_STARTUP_GRACE_MS = 180_000
// A single "down" sample is a suspicion, not a verdict: the probe walks a
// process tree and can miss a poller that is mid-respawn, and ps can time out
// on a loaded box. The sweep runs every 60s, so requiring the down-spell to
// persist this long means at least two consecutive down observations before any
// restart. Measured cost of the old single-sample rule (2026-07-14): 10 agent
// hard-restarts in one day, one of them on a plugin that reported healthy again
// a minute later without ever being restarted -- it was never down.
const AGENT_DOWN_CONFIRM_MS = 150_000
// A restart is a FRESH session: it destroys the work in flight. While the agent
// is actively generating, defer -- a down channel does not stop it working, it
// only stops it hearing. But a permanently busy agent with a dead channel is
// deaf, which is exactly what the watchdog exists to catch, so past this cap the
// watchdog stops choosing and asks the operator.
const AGENT_BUSY_DEFER_MAX_MS = 30 * 60 * 1000 // 30m
// When the unlock probe has confirmed the plugin ABSENT from /mcp (never
// loaded, not merely Failed/disabled), a fresh restart cannot bring it back --
// it comes up absent again, and each restart wipes the agent's session context
// (2026-07-01: rocket + mantis burned 5 fresh-restarts each on an absent plugin
// before the watchdog gave up). Cap the restart budget at ONE for that case so
// the watchdog escalates to the operator after a single attempt instead of the
// full AGENT_MAX_RESTART_ATTEMPTS. The absent verdict is honoured only while
// fresh (re-stamped by each post-respawn probe, cleared on recovery).
const PLUGIN_ABSENT_MAX_RESTART_ATTEMPTS = 1
const PLUGIN_ABSENT_TTL_MS = 15 * 60 * 1000
// Re-alert cadence while the main plugin is STILL down. The first alert is the
// informative one; keep repeats to a few hours (owner request 2026-07-30).
const PLUGIN_ALERT_DEDUP_MS = 3 * 60 * 60 * 1000

// Stuck channel-input recovery (MAIN session only). A channel notification
// delivered while Boss is busy can be parked as plain text at the ❯ prompt
// without being submitted ('typing' state) -- it wedges the session because
// skipIfBusy heartbeats read 'typing' as not-idle and Boss never processes
// the message. The parked text already carries the full
// <channel ... chat_id=...> block, so recovery only needs to get it SUBMITTED.
let mainStuckInput: StuckInputState = { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
// Same recovery, per sub-agent session (keyed by tmux session name). A channel
// message can be parked at a sub-agent's ❯ prompt exactly like the main one --
// the sub-agent then "doesn't respond" until manually restarted. Entries are
// dropped once the spell ends so this never grows unbounded.
const agentStuckInput: Map<string, StuckInputState> = new Map()
// Raw Enters tried before escalating to clear+re-inject. Enter is faithful
// (it submits the REAL buffer, no capture-truncation risk); re-inject is the
// fallback for a TUI that swallows the Enter in raw-mode.
const MAIN_STUCK_ENTER_ATTEMPTS = 2
const MAIN_STUCK_THRESHOLDS: StuckInputThresholds = {
  // Same text must stay parked this long before the first recovery action so a
  // turn about to submit on its own is not pre-empted (>=2 observations at the
  // 60s tick).
  confirmMs: 90_000,
  // One recovery action per ~tick.
  dedupMs: 45_000,
  // 2 Enters + up to 2 re-injects, then hold (logged).
  maxAttempts: 4,
}

// --- Stuck-input hard-restart escalation (reliable backstop) ---
// When the soft recovery above (Enter + clear+re-inject) is EXHAUSTED but the
// main channel input is STILL parked, the TUI is hard-wedged: a paste
// placeholder that Enter only expands (never submits), or a state where
// keystrokes no longer register. Soft recovery cannot win there; the only fix
// is a fresh claude process. Escalate to hardRestartMarveenChannels()
// (respawn-pane on Linux -- replaces ONLY the main pane's claude, the tmux
// server + every other agent session stay intact). Rate-limited + capped so a
// wedge a restart cannot clear never becomes a restart loop.
const STUCK_RESTART_MIN_INTERVAL_MS = 5 * 60 * 1000
const STUCK_RESTART_MAX_CONSECUTIVE = 3
const stuckLadder = createStuckLadder()
let lastStuckRestartAt = 0

// STUCKFRAGMENT915. A clear that FAILED leaves behind a fragment we KNOW is
// machine-origin -- WE parked it and WE failed to clear it. But the fragment may
// have lost every marker parkedMachineOriginInput matches on (the prefixes AND
// all three MACHINE_ORIGIN_TRUNCATED_MARKERS), and the restart guard then reads
// it as "possibly a human draft" and defers forever. That is the 2026-09-03
// wedge (25.4h mute) and it is still live: measured on one runner lifetime,
// 10 `Input buffer could not be emptied` errors produced 0 pane restarts, even
// though that error's own text promises "escalation will have to restart the
// pane".
//
// A better detector cannot fix this, and that is the whole point: the cut
// destroyed the evidence, so the fact is no longer IN the bytes. It is only
// knowable at the moment the clear failed -- so record it there.
//
// Lifecycle: set only where a clear returned false on a fragment WE injected
// (clear-scheduled / clear-preamble); cleared the moment the box is proven
// EMPTY -- which is also the only moment a human draft can begin, so the flag
// can never be inherited by text a person typed.
const machineFragmentLeft = new Set<string>()

export function noteMachineFragmentLeft(session: string): void { machineFragmentLeft.add(session) }
export function clearMachineFragmentLeft(session: string): void { machineFragmentLeft.delete(session) }
export function hasMachineFragmentLeft(session: string): boolean { return machineFragmentLeft.has(session) }

// The two lifecycle DECISIONS, as functions the call sites use -- not as prose
// beside three bare calls. A decision that exists only at its call site cannot be
// tested, and deleting the call leaves the suite green: measured on this branch,
// three of the four bookkeeping mutants survived the full run (590 files / 7514
// tests). The primitives above stay -- they are the store; these are the policy.

/** What a parked-clear attempt is allowed to record.
 *
 *  Only `left-fragment` is a fact about the BOX: we tried, and text we injected
 *  stayed in it. `cleared` is a claim about our own ACTION, and `skipped-locked`
 *  means we never touched the box at all -- neither tells us the box is empty
 *  NOW, so neither may write the record. Forgetting has exactly one owner
 *  (onParkedState), because this whole fix exists for a clear that reported
 *  success and left a fragment anyway. */
export function onClearResult(session: string, result: ParkedClearResult): void {
  if (result === 'left-fragment') noteMachineFragmentLeft(session)
}

/** The only safe moment to forget: the box is OBSERVED empty.
 *
 *  That is also the only moment a human draft can begin, which is what keeps the
 *  flag from being inherited by text a person typed. This single call is the
 *  safety property of the change: without it a flag set once would make every
 *  later hand-typed draft in the main pane count as machine-origin and eligible
 *  for a hard restart. */
export function onParkedState(session: string, parked: boolean): void {
  if (!parked) clearMachineFragmentLeft(session)
}

// Pure. The capture-derived heuristic is authoritative when it FIRES; it is its
// SILENCE that is unreliable, so our own record can only ever add machine-origin,
// never take it away.
export function resolveMachineOrigin(heuristic: boolean, leftByUs: boolean): boolean {
  return heuristic || leftByUs
}

// Pure decision for the stuck-input restart escalation.
//   'restart' -> soft recovery exhausted + input still parked + rate-limit ok
//   'alert'   -> restarts are not clearing the wedge (cap reached) -> surface once
//   'skip'    -> not wedged past soft recovery, rate-limited, or already alerted
export function decideStuckInputRestart(
  parked: boolean,
  attempts: number,
  maxAttempts: number,
  now: number,
  lastRestartAt: number,
  restartCount: number,
  minIntervalMs: number,
  maxConsecutive: number,
): 'restart' | 'alert' | 'skip' {
  if (!parked || attempts < maxAttempts) return 'skip'
  if (now - lastRestartAt < minIntervalMs) return 'skip'
  if (restartCount >= maxConsecutive) return restartCount === maxConsecutive ? 'alert' : 'skip'
  return 'restart'
}

// Bookkeeping of the stuck-input restart ladder between ticks.
//   count     -> restarts spent in the current spell
//   alertOpen -> the cap alert went out and no closing message followed yet
//   claudePid / pidSeenAt -> the main claude pid at the last readable tick, and
//                when it was seen; used to tell a manual replacement apart
//                from a respawn this monitor performed itself
export interface StuckRestartLadder {
  count: number
  alertOpen: boolean
  claudePid: number | null
  pidSeenAt: number
}

export interface StuckRestartObservation {
  /** The soft-recovery tracker holds a parked signature this tick. */
  parked: boolean
  /** A readable capture of the main pane classified idle: the input box is
   *  live AND empty. Busy, typing, unknown, a plan usage-limit wall and an
   *  unreadable capture are all false here: none of them proves the box
   *  emptied into a ready session. */
  boxProvenEmpty: boolean
  /** The main claude pid now, or null when it could not be read. */
  claudePid: number | null
  now: number
  /** Most recent main-session respawn the channel monitor initiated itself
   *  (monitorMainRespawnAt); a resume counts from its start. */
  lastSelfRespawnAt: number
}

export interface StuckRestartLadderStep {
  next: StuckRestartLadder
  /** Send the closing message for an open cap alert. */
  sendResolved: boolean
  /** A different claude process appeared that this monitor did not start. */
  manualReplacement: boolean
}

// Pure. One tick of ladder bookkeeping, run before the restart decision.
//
// The ladder resets ONLY on evidence. A readable, idle pane with an empty input
// box ends the spell (count back to 0, an open cap alert closed). A busy or
// unreadable tick proves nothing about the box, so it leaves the ladder
// untouched instead of counting as "emptied".
//
// A claude pid change also gives a fresh ladder, but only when it is a manual
// replacement: if this monitor respawned the session since the old pid was
// last seen, the new pid is ours and the cap must hold.
//
// The STUCKFRAGMENT915 record is NOT handled here; it keeps its own lifecycle
// (onParkedState at the call site).
export function stepStuckRestartLadder(prev: StuckRestartLadder, obs: StuckRestartObservation): StuckRestartLadderStep {
  const next: StuckRestartLadder = { ...prev }
  let manualReplacement = false
  if (obs.claudePid != null) {
    if (prev.claudePid != null && obs.claudePid !== prev.claudePid && obs.lastSelfRespawnAt <= prev.pidSeenAt) {
      manualReplacement = true
      next.count = 0
    }
    next.claudePid = obs.claudePid
    next.pidSeenAt = obs.now
  }
  const provenEmpty = !obs.parked && obs.boxProvenEmpty
  let sendResolved = false
  if (provenEmpty) {
    next.count = 0
    if (prev.alertOpen) {
      sendResolved = true
      next.alertOpen = false
    }
  }
  return { next, sendResolved, manualReplacement }
}

// The ladder state behind its only legal transitions: a tick (the step above),
// a successful restart, and the cap alert. Nothing else can set the count or
// the alert flag.
export interface StuckLadder {
  /** One tick of bookkeeping; returns the step (with the state before it in `prev`). */
  observe(obs: StuckRestartObservation): StuckRestartLadderStep & { prev: StuckRestartLadder }
  /** Restarts spent in the current spell. */
  count(): number
  /** A restart by the ladder succeeded. */
  noteRestart(): void
  /** The cap alert went out: tick past the cap so it fires once, and open it. */
  noteCapAlert(): void
}

export function createStuckLadder(): StuckLadder {
  let state: StuckRestartLadder = { count: 0, alertOpen: false, claudePid: null, pidSeenAt: 0 }
  return {
    observe(obs) {
      const prev = state
      const step = stepStuckRestartLadder(prev, obs)
      state = step.next
      return { ...step, prev }
    },
    count: () => state.count,
    noteRestart() { state = { ...state, count: state.count + 1 } },
    noteCapAlert() { state = { ...state, count: state.count + 1, alertOpen: true } },
  }
}

// Pure. Evidence that the main input box is empty: a readable pane that the
// readiness rule (idleConsideringDimGhost) calls idle. The plain capture keeps
// the footer whatever its colour; the dim-stripped view is consulted only when
// the plain one reads 'typing', so a dim placeholder in an empty box still
// counts as empty. A null plain capture, busy, unknown or error is no evidence.
// Neither is a plan usage-limit wall (detectQuotaWall, the router's detector):
// its prompt reads idle with an empty box, but the session is held at the
// plan limit, so a cap alert closed there would read as a recovered channel.
export function mainInputBoxProvenEmpty(plain: string | null, dimStripped: string | null): boolean {
  return plain != null && idleConsideringDimGhost(plain, dimStripped) && detectQuotaWall(plain) == null
}

// Busy-guard over the stuck-input restart decision (false-positive fix,
// 2026-06-26). #452 hard-restarted (respawn-pane / launchctl reload) the main
// session as soon as a parked input survived ~4 soft-recovery ticks -- but a
// parked inbound message is the NORMAL transient case: the channel plugin drops
// it into the prompt box and the Claude TUI, in raw mode, frequently swallows
// the auto-submit Enter, so the same text sits 'typing' across several ticks
// until soft recovery (Enter / clear+re-inject) finally submits it. The hard
// restart pre-empted that recovery with a sledgehammer that destroyed the live
// conversation (~10 reloads in 12h, each losing context).
//
// Defer the restart whenever the pane is busy OR holds parked input it is still
// actively recovering ('typing') -- give soft recovery time to submit instead
// of nuking the session. A session that is genuinely DEAD (not even soft-
// recovering) is still caught by the keepalive-staleness watchdog (~18min), the
// pre-#452 backstop.
//
// DEADLOCK CARVE-OUT (2026-07-25 hermes incident): the blanket 'typing' defer
// muted the channel PERMANENTLY when the parked text had NO soft remedy (a
// multi-row non-<channel> block on the main session -> decideStuckInputAction
// 'hold' forever) -- the keepalive backstop defers on the same 'typing' signal,
// so nothing ever recovered. A 'typing' pane therefore no longer defers when
// BOTH hold: (1) the parked text is identifiably machine-injected (a known
// delivery wrapper prefix -- never a human draft mid-composition), and (2) the
// soft recovery has no move for it ('hold'). Everything else keeps deferring:
// genuine 'busy', a human-looking draft, and any parked text soft recovery can
// still submit/clear on its own.
export function applyStuckRestartBusyGuard(
  paneState: PaneState | null,
  decision: 'restart' | 'alert' | 'skip',
  opts?: { machineOrigin: boolean; softRemedy: boolean },
): 'restart' | 'alert' | 'skip' {
  if (paneState === 'busy') return 'skip'
  if (paneState === 'typing') {
    const unrecoverable = opts != null && opts.machineOrigin && !opts.softRemedy
    return unrecoverable ? decision : 'skip'
  }
  return decision
}

// Session-agnostic stuck-input recovery: capture the pane, and if a channel
// notification is parked at the ❯ prompt, get it SUBMITTED (Enter-first, then
// clear + verbatim re-inject of the COMPLETE block). The gate tracks ANY parked
// text; the ORIGIN check lives in decideStuckInputAction, which refuses every
// move -- keystroke included -- on a park it cannot attribute to us (GH #717).
// Returns the next StuckInputState. Used for the main session AND every sub-agent session.
// Recover a channel/inter-agent message stranded at the ❯ prompt by getting it
// SUBMITTED. Tracks ANY parked input (stuckInputSignature), Enter-first, then
// escalates after MAIN_STUCK_ENTER_ATTEMPTS. Escalation has three safe paths:
//   1. a COMPLETE <channel> block -> clear + verbatim re-inject (chat_id-safe);
//   2. a truncated/stale safety preamble (no real opening tag) -> clear only,
//      NEVER re-inject (re-injecting it could let a later payload inherit a
//      stale trust preamble -- see shouldClearTruncatedPreamble);
//   3. SUB-AGENTS ONLY (allowPlainReinject): any other complete parked text
//      (e.g. an inter-agent notification) -> clear + re-inject the collapsed
//      text. A sub-agent's input box never holds a human draft, so this is
//      safe; the main session stays conservative (Enter / <channel>-only).
export async function recoverStuckInputForSession(
  session: string,
  prev: StuckInputState,
  thresholds: StuckInputThresholds,
  allowPlainReinject: boolean,
): Promise<StuckInputState> {
  // UNLOCKSTUCKENTER1219: while the /mcp unlock sequence types into this pane,
  // stay out of it. The re-inject paths would already stop on the send lane the
  // unlock holds, but the bare Enter does not take the lane, and an Enter there
  // confirms whatever the menu has selected. Keep the spell as it was; the next
  // pass after the sequence decides on a fresh read.
  if (isUnlockSequenceInFlight(session)) {
    logger.info({ session }, 'Stuck-input recovery skipped: a plugin unlock sequence is typing into this pane')
    return prev
  }
  // Ghost-stripped capture: a dim autocomplete hint in an empty box must NOT
  // read as parked input, or the recovery below would re-type + submit it
  // (phantom prompt-injection). See captureParkedInputView / stripGhostSuggestion.
  const pre = await captureParkedInputViewAsync(session)
  // Something looks parked: read the pane again synchronously, so the read that drives the
  // decision and the lane acquisition in performStuckInputAction run in one synchronous
  // stretch (no other writer can take and release the lane in between). The common case,
  // nothing parked, stays off the event loop.
  const pane = pre != null && stuckInputSignature(pre) != null ? captureParkedInputView(session) : pre
  const sig = pane != null ? stuckInputSignature(pane) : null
  // A parked box tall enough to push the live spinner out of detectPaneState's
  // window reads 'typing' on a WORKING pane. Hold instead of typing into a live
  // turn, and spend no attempt -- see paneTurnInFlight.
  const turnInFlight = sig != null && pane != null && paneTurnInFlight(pane)
  const decision = decideStuckInputRecovery(sig, prev, Date.now(), thresholds, { turnInFlight })
  if (decision.recover && pane != null) {
    const attempt = decision.next.attempts
    const block = parkedChannelInput(pane)
    // Gather the parked-input facts and let the pure decision choose the move.
    // The decision NEVER bare-Enters a multi-row box (that inserts a newline
    // and corrupts the message) and prefers a chat_id-safe re-inject; the
    // truncation-guard (no verbatim re-inject of an incomplete <channel> block)
    // is preserved via blockTruncated.
    // STUCKINPUT827: what the sender actually typed into THIS pane, if it is
    // still on record. A match turns the lossy scrape into a known message and
    // opens the 'reinject-recorded' path (see decideStuckInputAction).
    const recorded = getInjectedPrompt(session)
    const recordedMatch = matchesInjectedPrompt(parkedInputText(pane), recorded)
    const facts: StuckInputActionFacts = {
      escalate: attempt > MAIN_STUCK_ENTER_ATTEMPTS,
      rowCount: parkedInputRowCount(pane),
      blockComplete: block != null && block.complete && block.block != null,
      blockTruncated: block != null && !block.complete,
      truncatedPreamble: shouldClearTruncatedPreamble(pane),
      allowPlainReinject,
      hasPlainText: allowPlainReinject && parkedInputText(pane) != null,
      scheduledTaskBlock: parkedScheduledTaskInput(pane),
      machineOrigin: parkedMachineOriginInput(pane),
      recordedMatch,
    }
    const action = decideStuckInputAction(facts)
    await performStuckInputAction(session, action, pane, block, sig, attempt, recorded?.text ?? null)
  }
  return decision.next
}

// Execute a stuck-input recovery action and verify it landed. The action is
// chosen by the pure decideStuckInputAction(); this does only the tmux side-
// effect plus POST-SUBMIT VERIFICATION (re-capture + submitLanded), so a move
// that did NOT clear the parked text is logged and the next tick escalates
// within the attempts budget (decideStuckInputRecovery caps it). 'hold' and
// 'clear-preamble' submit nothing, so there is nothing to verify there.
// CLEARLANE925. The two clear-only recovery actions (clear-preamble,
// clear-scheduled) used to call clearInputBuffer() OUTSIDE the per-pane send
// lane, while every clear+re-inject path above takes it in 'recover' mode. The
// gap is not theoretical. Measured 2026-09-25 on the main pane, five times in
// five hours: a scheduled prompt is still being typed into the box (the
// sendPromptToSession emit span holds the lane), the 15s watcher samples the
// half-typed text, reads it as a parked scheduled tick, and clears it. The
// clear removes the head, the emit keeps typing, and the TAIL is submitted as
// a headless prompt 2-4s later -- the "Scheduled task fired" line lands AFTER
// the "could not be emptied" line every time. Taking the lane here makes the
// clear fail-closed against a live delivery, exactly like the re-inject paths:
// a genuinely parked box is still there on the next tick.
export type ParkedClearResult = 'skipped-locked' | 'cleared' | 'left-fragment'

export async function clearParkedInputUnderLane(
  session: string,
  clear: (session: string) => Promise<boolean> = s => clearInputBuffer(s),
): Promise<ParkedClearResult> {
  let cleared = false
  const res = await withSessionSendLock(session, null, 'recover', async () => {
    cleared = await clear(session)
  })
  if (!res.ran) return 'skipped-locked'
  return cleared ? 'cleared' : 'left-fragment'
}

async function performStuckInputAction(
  session: string,
  action: StuckInputAction,
  paneBefore: string,
  block: ReturnType<typeof parkedChannelInput>,
  prevSig: string | null,
  attempt: number,
  recordedText: string | null,
): Promise<void> {
  let submitted = false
  try {
    switch (action) {
      case 'reinject-block': {
        logger.warn({ session, chatId: block?.chatId, attempt }, 'Stuck channel input -- clear + verbatim re-inject')
        // DELIVLOCK805: clear+re-inject MUTATES the input box, so it must not
        // race a live delivery into this pane (it could clear a partial send or
        // submit the wrong buffer). Run the clear+re-inject as ONE recover-mode
        // critical section; if a delivery holds the lane, skip and log -- a
        // stuck box recovers on the next tick once the delivery finishes.
        // HOST-KEY CAVEAT (PANEWRITERS805): the lane key is host-scoped
        // (`local::sess` here vs `vps1::sess` for a remote delivery). This
        // recovery only ever targets LOCAL sessions today, so null is correct;
        // if stuck-input recovery is ever extended to remote agents, the real
        // host MUST be threaded here or the fail-closed guarantee silently
        // evaporates (two different keys never contend).
        const res = await withSessionSendLock(session, null, 'recover', async () => {
          await clearInputBuffer(session)
          await sendPromptToSession(session, block!.block!, null, { lockMode: 'held' })
        })
        if (!res.ran) {
          logger.info({ session, attempt }, 'Stuck-input recovery (reinject-block) skipped: a delivery is in flight into this pane (fail-closed)')
          break
        }
        submitted = true
        break
      }
      case 'reinject-plain': {
        const text = parkedInputText(paneBefore)
        if (text != null) {
          logger.warn({ session, attempt }, 'Stuck input (non-channel) -- clear + re-inject parked text')
          const res = await withSessionSendLock(session, null, 'recover', async () => {
            await clearInputBuffer(session)
            await sendPromptToSession(session, text, null, { lockMode: 'held' })
          })
          if (!res.ran) {
            logger.info({ session, attempt }, 'Stuck-input recovery (reinject-plain) skipped: a delivery is in flight into this pane (fail-closed)')
            break
          }
        } else {
          // FABLEFALL1: a bare Enter on the model consent dialog confirms its
          // DEFAULT option, which switches the model. Answer the dialog safely
          // first (no-op when absent); an Enter on the then-idle prompt is
          // harmless.
          await dismissModelConsentDialogIfPresent(session)
          execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
        }
        submitted = true
        break
      }
      case 'reinject-recorded': {
        // The registry proved this parked text is the message WE typed, so the
        // clear destroys no human draft and the re-inject replays the original
        // rather than a head-lost scrape. Same recover-mode critical section as
        // reinject-block: never race a live delivery into this pane.
        if (recordedText == null || recordedText.length === 0) {
          logger.warn({ session, attempt }, 'Stuck input -- reinject-recorded chosen without a recorded text; holding')
          break
        }
        logger.warn({ session, attempt }, 'Stuck input -- clear + re-inject the recorded prompt (registry-proven)')
        const res = await withSessionSendLock(session, null, 'recover', async () => {
          await clearInputBuffer(session)
          await sendPromptToSession(session, recordedText, null, { lockMode: 'held' })
        })
        if (!res.ran) {
          logger.info({ session, attempt }, 'Stuck-input recovery (reinject-recorded) skipped: a delivery is in flight into this pane (fail-closed)')
          break
        }
        submitted = true
        break
      }
      case 'clear-preamble': {
        logger.warn({ session, attempt }, 'Stuck input -- truncated safety preamble, clearing buffer (no re-inject)')
        const result = await clearParkedInputUnderLane(session)
        if (result === 'skipped-locked') {
          logger.info({ session, attempt }, 'Stuck-input recovery (clear-preamble) skipped: a delivery is in flight into this pane (fail-closed)')
          break
        }
        onClearResult(session, result)
        if (result === 'left-fragment') {
          logger.warn({ session, attempt }, 'Stuck input -- clear-preamble left text in the box; the leftover stays parked (recorded as machine-origin)')
        }
        break
      }
      case 'clear-scheduled': {
        logger.warn({ session, attempt }, 'Stuck input -- parked scheduled-task tick, clearing buffer (no re-inject; next schedule fire re-delivers)')
        const result = await clearParkedInputUnderLane(session)
        if (result === 'skipped-locked') {
          logger.info({ session, attempt }, 'Stuck-input recovery (clear-scheduled) skipped: a delivery is in flight into this pane (fail-closed)')
          break
        }
        // A half-cleared tick is the 2026-09-03 wedge: the fragment left behind
        // stops matching a delivery wrapper, so every later restart decision
        // reads it as a human draft. Say so in the log rather than reporting a
        // clean clear that did not happen.
        onClearResult(session, result)
        if (result === 'left-fragment') {
          logger.warn({ session, attempt }, 'Stuck input -- clear-scheduled left a fragment in the box; recorded as machine-origin so the restart guard does not read it as a human draft')
        }
        break
      }
      case 'enter':
        // FABLEFALL1: same guard as the reinject-plain fallback above -- a bare
        // Enter must never reach the model consent dialog (its default SWITCHES
        // the model). No-op when the dialog is absent.
        await dismissModelConsentDialogIfPresent(session)
        execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
        submitted = true
        break
      case 'hold':
        // Say what KIND of text is parked: without it a hold can be tied to its
        // source only by timing. Never the text itself (parked-shape.ts).
        logger.warn({ session, attempt, parked: parkedShapeForLog(paneBefore) }, 'Stuck input -- multi-row/truncated, holding (no bare-Enter; awaiting keystroke fix)')
        break
    }
  } catch (err) {
    logger.warn({ err, session, action }, 'Stuck-input recovery action failed')
    return
  }
  if (submitted) {
    // submitLanded() handles a null capture internally (-> not landed). prevSig
    // is non-null here in practice (recover only fires on a parked signature),
    // but guard the type narrowing explicitly.
    const landed = prevSig != null ? submitLanded(prevSig, captureParkedInputView(session)) : false
    logger.warn(
      { session, action, attempt, landed },
      landed
        ? 'Stuck input -- recovery action landed'
        : 'Stuck input -- recovery action did NOT land (escalating next tick within budget)',
    )
  }
}

// Periodic detached-channel-claude reap (CB6CF755 durable fix). The pane-
// attribution reaper (reapDetachedChannelClaudes) already runs at RESPAWN time
// (resumeMarveenSession + agent (re)start), but orphans that accumulate BETWEEN
// respawns -- a --continue respawn that failed to tear down its predecessor --
// linger until the next respawn happens to fire (the "5 orphans over 13 days"
// leak). Running the same reaper on a slow cadence here closes that gap. The
// reaper is fail-safe (no live panes resolved -> reaps nothing) and pane-
// guarded, so a live agent/main session can never be hit. Throttled so the
// ps/tmux snapshot is not taken on every 60s tick.
const DETACHED_REAP_INTERVAL_MS = 10 * 60 * 1000
// Initialised to load time so the first periodic reap fires ~10min after boot,
// letting startup settle (the respawn-time reap already covers boot itself).
let lastDetachedReapAt = Date.now()

// Pure: is it time to run the periodic reap again? Exported for test.
export function shouldRunPeriodicReap(lastAt: number, now: number, intervalMs: number): boolean {
  return now - lastAt >= intervalMs
}

// Per-session tracking for the wedged thinking-block error (a Claude
// session stuck returning `400 ... thinking blocks cannot be modified`
// on every prompt). detectPaneState() classifies such a pane as
// 'error'; the monitor alerts so the operator can reset it. Alert-only
// by design -- auto-reset would destroy the agent's working memory and a
// false positive must not nuke a healthy session.
const paneErrorState: Map<string, PaneErrorAlertState> = new Map()
// Must persist for at least two monitor ticks (60s interval) before the
// first alert, so a one-tick transient never reports. 30 min dedup
// matches the channel-plugin alert cadence. clearMs (5 min) keeps a
// spell alive across brief non-error blips (null capture, mid-flight
// busy) so a flapping but genuinely wedged session still alerts.
const PANE_ERROR_CONFIRM_MS = 120_000
const PANE_ERROR_DEDUP_MS = 3 * 60 * 60 * 1000
const PANE_ERROR_CLEAR_MS = 5 * 60 * 1000

// Per-session tracking for a session parked in a blocking interactive menu
// (the /mcp manager, a model/config picker, a permission dialog). Unlike the
// thinking-block error this IS auto-recovered: a single Escape pops the modal
// without touching the conversation, so it is non-destructive. Reuses the
// decidePaneErrorAlert state machine (treat its `alert` as "recover now") so a
// one-tick transient never fires and the Escape is not re-sent every tick.
// confirmMs keeps it to ~2 ticks (~1-2 min) before recovering; dedupMs throttles
// retries if the Escape did not take; clearMs survives brief capture blips.
const paneMenuState: Map<string, PaneErrorAlertState> = new Map()
const MENU_RECOVER_CONFIRM_MS = 45_000
const MENU_RECOVER_DEDUP_MS = 5 * 60 * 1000
const MENU_RECOVER_CLEAR_MS = 2 * 60 * 1000
// Card 68cb6715: per session, which tool-permission prompt the main agent was
// told about and when (permission-prompt-escalation.ts). Dropped together with
// the paneMenuState entry, so a prompt answered in between never escalates.
const permPromptState: Map<string, PermPromptEscalationState> = new Map()

export type MarveenRecoveryStage = 'soft' | 'save' | 'resume' | 'hard' | 'gave_up'
interface MarveenDownState {
  downSince: number
  stage: MarveenRecoveryStage
  lastAlertAt: number
  softAttempts: number
  stageStartedAt?: number
  // Set once we've issued the diagnostic getUpdates probe for this down-cycle,
  // so we don't spam the upstream API every poll while recovery is running.
  conflictProbed?: boolean
}

const SAVE_WINDOW_MS = 60_000
const MARVEEN_DOWN_CONFIRM_MS = 120_000
let marveenSuspectFirstSeen: number | null = null
let marveenDownState: MarveenDownState | null = null
// An outage that was open when the vanished main session was recreated. The
// recreate restarts the down cascade from scratch (marveenDownState = null), but
// the outage itself is not over until the plugin is seen alive again, so its
// start and stage are kept here for the closing message in handleMarveenUp.
let marveenRecreatedOutage: CarriedOutage | null = null

export interface CarriedOutage {
  downSince: number
  stage: MarveenRecoveryStage
}

// Pure. What survives a session recreate: the earliest known start of the
// outage and the last stage the cascade reached. No open state and nothing
// carried yet stays null (a recreate of a session that was never reported
// down has nothing to close).
export function carryOutageAcrossRecreate(
  state: { downSince: number; stage: MarveenRecoveryStage } | null,
  carried: CarriedOutage | null,
): CarriedOutage | null {
  if (!state) return carried
  if (!carried) return { downSince: state.downSince, stage: state.stage }
  return { downSince: Math.min(carried.downSince, state.downSince), stage: state.stage }
}

export interface MarveenRecoveryReport {
  downedForSec: number
  stage: MarveenRecoveryStage | 'recreated'
  notify: boolean
}

// Pure. The closing report when the main plugin is seen alive again, from the
// open cascade state and/or an outage carried across a recreate. null when
// there is nothing open. A recreate rebuilt the session (the conversation is
// gone), so it is disruptive like a resume and is always reported; otherwise
// short soft/save blips stay quiet unless they lasted 180s or more.
export function decideMarveenRecoveryReport(
  state: { downSince: number; stage: MarveenRecoveryStage } | null,
  carried: CarriedOutage | null,
  now: number,
): MarveenRecoveryReport | null {
  if (!state && !carried) return null
  const downSince = Math.min(state?.downSince ?? Infinity, carried?.downSince ?? Infinity)
  const downedForSec = Math.round((now - downSince) / 1000)
  const stateDisruptive = state != null && state.stage !== 'soft' && state.stage !== 'save'
  const stage: MarveenRecoveryStage | 'recreated' = stateDisruptive ? state.stage : carried ? 'recreated' : state!.stage
  const disruptive = stateDisruptive || carried != null
  return { downedForSec, stage, notify: disruptive || downedForSec >= 180 }
}

// Pure. The stage-4 message, written AFTER the hard restart returned so it
// reports what actually happened instead of announcing an attempt.
export function hardRestartStageAlertText(svcName: string, session: string, r: { ok: boolean; error?: string }): string {
  if (r.ok) return `⚠️ Session resume nem segített. Hard restart (${svcName}) elindítva a ${session} session-on.`
  return `⚠️ Session resume nem segített, és a hard restart (${svcName}) sem sikerült a ${session} session-on: ${r.error ?? 'ismeretlen hiba'}.`
}

function getMainAgentProvider(): ChannelProviderType {
  return CHANNEL_PROVIDER
}

function softReconnectMarveen(): boolean {
  return attemptChannelMcpReconnect(MAIN_AGENT_ID).ok
}

async function triggerMarveenMemorySave(): Promise<void> {
  const prompt = [
    '[SYSTEM: channels recovery] A csatorna plugin nem reagal, kb 60 masodperc',
    `mulva hard restart lesz a ${MAIN_CHANNELS_SESSION} session-on (a beszelgetes elveszik).`,
    `MOST mentsd el a ${BOT_NAME} memoriaba amit a kovetkezo sessionnek tudnia kell:`,
    'aktiv feladatok (category hot), friss dontesek/preferenciak (warm), tanulsagok (cold).',
    `Hasznald: curl -s -X POST http://localhost:${WEB_PORT}/api/memories ... (lasd CLAUDE.md).`,
    'Ha kesz vagy, irj egy rovid napi naplo bejegyzest is a /api/daily-log-ra. Utana eleg.',
  ].join(' ')
  try {
    // GUARDHITELES903: the "save your memory NOW, restart in 60s" order is an
    // action-requesting system directive -- anchored so the main agent can
    // tell it from an injected fake urging it to dump state.
    await sendSystemDirective(MAIN_AGENT_ID, MAIN_CHANNELS_SESSION, prompt)
    logger.info(`${BOT_NAME} memory-save prompt dispatched before hard restart`)
  } catch (err) {
    logger.warn({ err }, `Failed to dispatch ${BOT_NAME} memory-save prompt`)
  }
}

// Single `KEY=value` lookup in the install's .env, used by the readers below.
// Deliberately dumb (first matching line, trimmed): it mirrors the `grep -E
// '^KEY=' | head -1 | cut -d= -f2-` that scripts/channels.sh already does, so
// both sides read the same file the same way.
// `trim: false` keeps the value byte-exact, as the shell's `cut` does (a CRLF-saved `1` stays `1\r`).
function readEnvValue(projectRoot: string, key: string, trim = true): string {
  try {
    const envPath = join(projectRoot, '.env')
    if (!existsSync(envPath)) return ''
    const line = readFileSync(envPath, 'utf-8')
      .split('\n')
      .find((l) => l.startsWith(`${key}=`))
    const value = line ? line.slice(key.length + 1) : ''
    return trim ? value.trim() : value
  } catch {
    return ''
  }
}

// Read the main agent's configured model so a soft resume passes --model
// explicitly, mirroring scripts/channels.sh. Without it the respawned session
// falls back to claude-code's built-in default and silently drifts off the model
// the user picked. Returns '' when unset.
//
// PRECEDENCE MUST MATCH channels.sh resolve_main_model(): .env MAIN_AGENT_MODEL
// (per-install, gitignored) wins over .claude/settings.json (tracked, shipped
// with the repo). Reading ONLY settings.json here was a silent split-brain: an
// install that sets its model the documented way -- in .env, precisely so the
// tracked file stays clean for the update preflight -- got that choice honoured
// on the LAUNCH path and ignored on the RESPAWN path. The two only agreed while
// someone kept both files in sync by hand, and nothing detected the drift.
//
// The failure is not hypothetical and not symmetric: the tracked settings.json
// ships a model of its own, so a respawn after an update (which reverts local
// edits to tracked files) can silently move the main agent to a DIFFERENT model
// than the one it launched with -- below the operator's required floor, with no
// dialog, no error and no log line. The launch path would keep saying the right
// thing, which is exactly what makes it hard to see.
//
// RESPAWNMODEL807 (2026-08-07): the parity claim above went stale the day
// MODELDRIFT807 removed the pinned model from the shipped settings.json. The
// launch path had a THIRD layer (the shipped DISTRIBUTION_DEFAULT_AGENT_MODEL,
// #918) -- this function did not, so on a clean install it started returning
// '' and every respawn call site dropped the --model flag entirely. Measured
// live on the hermes soak box: the respawned main session ran a bare `claude`
// and the transcript showed claude-sonnet-4-6 -- neither the fleet default nor
// any configured value, just the CLI's account-tier default. The fix mirrors
// the launch path's final layer from the SAME single source (a TS import of
// the constant the shell path reads out of dist/config-registry.js), so this
// resolver can no longer return empty while a distribution default exists.
export function readConfiguredMainModel(projectRoot: string = PROJECT_ROOT): string {
  const fromEnv = readEnvValue(projectRoot, 'MAIN_AGENT_MODEL')
  if (fromEnv) return fromEnv
  try {
    const settingsPath = join(projectRoot, '.claude', 'settings.json')
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf-8'))
      const model = parsed?.model
      if (typeof model === 'string' && model.trim()) return model.trim()
    }
  } catch {
    // fall through to the distribution default -- an unreadable settings file
    // must degrade the same way as a model-less one, never to a flag-less spawn
  }
  // DEFAULTCLIGUARD927: same guard as channels.sh's third layer -- on a CLI
  // measured not to run the shipped default, the previous tier.
  return launchableDistributionDefaultSync('main')
}

// Secondary channel plugins the main session co-listens on, read from .env
// CHANNEL_PLUGINS_EXTRA (space-separated plugin ids) exactly as scripts/channels.sh
// derives its EXTRA_CHANNELS. Kept OUT of buildMainSessionRespawnCmd so that stays
// pure for the contract test; every respawn call site must pass the result through.
//
// Why this exists: a respawn that omits the extras comes up on the PRIMARY provider
// only, which is a HALF-mute -- outbound still works (the plugin's MCP reply tool is
// loaded) while inbound on every secondary provider is silently dropped ("server not
// in --channels list"). Liveness probes watched only the primary, so nothing looked
// wrong. Observed in practice: a context-saturation hard restart dropped the secondary
// inbound for ~20 minutes while the primary channel kept working normally.
// Since BOOTSTAGGER1007 (b) the co-listen plugins are probed too
// (checkMainColistenChannels / main-colisten-health.ts).
export function readExtraChannelPluginIds(projectRoot: string = PROJECT_ROOT): string[] {
  // GROMZOMAINAGENT1106: the main agent's gromzo-channel id stays only with a usable agent.sock and a valid
  // mxd slug, exactly as scripts/main-gromzo-launch.sh filters it for the shell launchers. Every caller (the
  // three respawns, the isolated main config) then sees the same list as channels.sh.
  return filterMainGromzoIds(readMainAgentIdRaw(projectRoot), readEnvValue(projectRoot, 'CHANNEL_PLUGINS_EXTRA').split(/\s+/).filter(Boolean))
}

/**
 * MAINSTATEOBSRESPAWN1222: the agent-state-observer prefix for a respawn of the main session. channels.sh loads the
 * mod when .env has MAIN_AGENT_STATE_OBSERVER=1 (MAINSTATEOBS1212); the three in-process respawns skip channels.sh,
 * so without this the mod was gone after the first dashboard restart. Same inputs as channels.sh: the raw .env flag,
 * the raw MAIN_AGENT_ID (unset: marveen) and the installed CLI. The CLI is measured only when the flag is 1, so every
 * other respawn is untouched. Never throws: any failure is '' (the session starts without the mod, as before).
 */
export function mainStateObserverRespawnEnv(projectRoot: string = PROJECT_ROOT, measureCli: () => string | null = () => measureClaudeCliVersionSync().version): string {
  try {
    // Byte-exact, as channels.sh reads it: a CRLF-saved `1` is off there, so it is off here too.
    const flag = readEnvValue(projectRoot, 'MAIN_AGENT_STATE_OBSERVER', false)
    if (flag !== '1') return ''
    const installedCli = measureCli()
    const env = mainAgentStateObserverLaunchEnv({ flag, installedCli, mainAgentId: readMainAgentIdRaw(projectRoot) || 'marveen' }, shSingleQuote)
    logger.info({ load: env !== '', installedCli }, 'main respawn: agent-state-observer decision (MAINSTATEOBSRESPAWN1222)')
    return env
  } catch (err) {
    logger.warn({ err }, 'main respawn: agent-state-observer prefix failed -- the session starts without it')
    return ''
  }
}

/** The .env MAIN_AGENT_ID as written (the shell launchers read the same raw value for MXD_AGENT). */
export function readMainAgentIdRaw(projectRoot: string = PROJECT_ROOT): string {
  return readEnvValue(projectRoot, 'MAIN_AGENT_ID')
}

// Build the claude command used to (re)spawn the main channels session via
// `tmux respawn-pane`. Pure + exported so the contract test can LOCK the
// presence of the `$HOME/.bun/bin` PATH export (without it the respawned bun
// telegram bridge can't be found and the session comes up channel-less). The
// PATH and flags mirror scripts/channels.sh. `continueSession` resumes the
// prior conversation (stage-3 recovery) vs a clean start (hard restart).
//
// NOTE: inbound from `--channels` also goes through the allowlist at
// /etc/claude-code/managed-settings.json (allowedChannelPlugins); a plugin not
// listed there has its MCP notifications silently dropped. See channels.sh.
/** CHANNELUNCONF1110: the respawns launch the primary channel only when it is configured
 *  (main-channel-configured.ts, the twin of the launchers' shell rule). */
function mainPrimaryConfigured(providerType: string): boolean {
  return !mainChannelUnconfigured(providerType)
}
/** The ids the respawn's --settings file enables: the primary only when configured, then the extras. */
function mainLaunchPluginIds(provider: { type: string; pluginId: string }): string[] {
  return [...(mainPrimaryConfigured(provider.type) ? [provider.pluginId] : []), ...readExtraChannelPluginIds()]
}

export function buildMainSessionRespawnCmd(opts: {
  claudePath: string
  pluginId: string
  model: string
  continueSession: boolean
  /**
   * What this launch does about CLAUDE_CONFIG_DIR, and whether that is worth
   * shouting about. REQUIRED, and obtainable in production only from
   * resolveMainConfigDecision(), which reports as it resolves -- see
   * main-config-decision.ts for why the guard is wired as a value rather than a
   * callback. `isolatedConfigDir` set with `ownCredentials` => export ONLY the
   * dir (it carries its own .credentials.json -- explicit or a rotated
   * claude-plans entry; injecting the fleet token on top would swap that
   * login for the flotta's shared one, CLAUDEPLANWATCHDOG912); `isolatedConfigDir`
   * set with `tokenSecretId` => export the dir plus THAT plan's vault-stored
   * token instead of the fleet's (token-mode claude-plans rotation -- every
   * token-mode plan shares this same credential-less dir, only the exported
   * token changes); `isolatedConfigDir` set with neither => export the dir
   * plus the fleet setup-token (parity with channels.sh CFG_ENV, the plain
   * flotta dir); null with `fleetToken` => export the token alone, which is
   * what keeps a wizard-entered token reaching a respawned main session at
   * all (2026-07-15 bootcamp, bug 2 latent path); null with no token => the
   * shared root, unchanged for installs with isolation off.
   */
  config: MainConfigDecision
  /**
   * Secondary plugin ids to co-listen on alongside `pluginId`, from
   * readExtraChannelPluginIds(). Omitting them is what silently half-mutes every
   * non-primary channel after a recovery respawn -- see that helper's comment.
   */
  extraPluginIds?: string[]
  /**
   * The channel plugin's state-dir env var and value, from
   * mainChannelStateEnv(). REQUIRED: since #915 the main agent's bot token
   * lives in the install-scoped dir, and a plugin launched without
   * *_STATE_DIR falls back to ~/.claude/channels/<provider>/, finds no .env
   * and exits ("TELEGRAM_BOT_TOKEN required") -- every in-process respawn came
   * up channel-deaf (measured 2026-09-24, 21:04 and 22:03 CEST). channels.sh
   * and channel-watchdog.sh already export it; this is the third launcher.
   */
  channelStateEnv: { name: string; dir: string }
  /**
   * SLACKDMVESZT1006: the --settings file that ENABLES the extras for this
   * session only (writeMainExtraPluginsSettings). Without it a recovery
   * respawn lists the extras on --channels while the project scope keeps them
   * disabled, and the extra bot comes up deaf. INSTALLDIRTYTREE1103: it carries
   * the PRIMARY plugin too -- the tracked project settings.json is no longer
   * written at launch, and it ships slack-channel false. null/absent = no flag.
   */
  extraSettingsPath?: string | null
  /**
   * GROMZOMAINAGENT1106: the .env MAIN_AGENT_ID (readMainAgentIdRaw). When `extraPluginIds` carries the
   * gromzo-channel id, the respawn exports MXD_AGENT=<this slug> and MXD_SCOPE=both for the plugin, in
   * this command only (never a settings file). Absent: the boot-time MAIN_AGENT_ID.
   */
  mainAgentId?: string
  /** MXDAGENTSOCKID1106: the main agent's token file (gromzoTokenFile); absent: looked up for the slug. */
  gromzoTokenFile?: string | null
  /** GROMZONOPROVIDER1108: test seam for mainGromzoPrimaryReady when the primary is the Gromzo plugin. */
  gromzoPrimaryReady?: boolean
  /** AGENT_DISALLOWED_TOOLS as the launch flag (disallowedToolsFlag); absent: read from the settings. Test seam. */
  disallowedTools?: string
  /**
   * CHANNELUNCONF1110: false when the primary is a token provider with no token (mainPrimaryConfigured): the respawn
   * then comes back WITHOUT the primary channel, exactly as channels.sh, channel-watchdog.sh and stuck-modal-guard.sh
   * launch it. Absent: configured (the launch as before).
   */
  channelConfigured?: boolean
  /**
   * HOSTINGERRETEST1125: the main agent's custom provider env (mainCustomProviderLaunchEnv), '' or absent when it has
   * none. Set: it goes after the auth files, as channels.sh's CUSTOM_PROVIDER_ENV does, and the --model flag is dropped
   * (the provider's model rides ANTHROPIC_MODEL; a flag would override it).
   */
  customProviderEnv?: string
  /**
   * MAINSTATEOBSRESPAWN1222: the agent-state-observer prefix (mainStateObserverRespawnEnv), '' or absent when the
   * observer is off. Set: it goes right after MARVEEN_MAIN_SESSION_ID, where channels.sh folds it into STATE_DIR_ENV.
   */
  stateObserverEnv?: string
}): string {
  // GROMZONOPROVIDER1108: on a gromzo install the Gromzo plugin is the PRIMARY (never also an extra). It comes back only
  // when the main agent can take it (mainGromzoPrimaryReady); otherwise this respawn is a gromzo-pending session with
  // no Gromzo channel, exactly as channels.sh, stuck-modal-guard.sh and channel-watchdog.sh launch it.
  const primaryIsGromzo = opts.pluginId === MAIN_GROMZO_PLUGIN_ID
  const extras = (opts.extraPluginIds ?? []).filter((p) => !(primaryIsGromzo && p === MAIN_GROMZO_PLUGIN_ID))
  const primaryReady = primaryIsGromzo
    ? (opts.gromzoPrimaryReady ?? mainGromzoPrimaryReady(opts.mainAgentId ?? MAIN_AGENT_ID))
    : (opts.channelConfigured ?? true)
  const primary = primaryReady ? opts.pluginId : null
  const gromzoSlug = (primaryIsGromzo && primaryReady) || extras.includes(MAIN_GROMZO_PLUGIN_ID)
    ? mainGromzoSlug(opts.mainAgentId ?? MAIN_AGENT_ID)
    : null
  const channelsList = [...(primary ? [`plugin:${primary}`] : []), ...extras.map((p) => `plugin:${p}`)]
  const gromzoToken = gromzoSlug ? gromzoTokenExport(opts.gromzoTokenFile !== undefined ? opts.gromzoTokenFile : gromzoTokenFile(gromzoSlug)) : ''
  return [
    // FLEETVENV923: same venv-first PATH as startAgentProcess and channels.sh.
    `export PATH="${fleetVenvPathPrefix()}/opt/homebrew/bin:$HOME/.bun/bin:/home/linuxbrew/.linuxbrew/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"`,
    `&& export ${opts.channelStateEnv.name}=${shSingleQuote(opts.channelStateEnv.dir)}`,
    // GCALMAINAGENTID1219: the main session's own agent id, the raw .env value as channels.sh exports it.
    `&& export MARVEEN_MAIN_SESSION_ID=${shSingleQuote(opts.mainAgentId || MAIN_AGENT_ID || 'marveen')}`,
    // MAINSTATEOBSRESPAWN1222: the observer mod, at the same place as channels.sh's STATE_OBSERVER_ENV.
    ...(opts.stateObserverEnv ? [`&& ${opts.stateObserverEnv.replace(/ && $/, '')}`] : []),
    // MCP startup-batch tuning (parity with channels.sh + startAgentProcess):
    // the --channels plugin is a stdio MCP server; the main session runs the
    // most MCP servers (filesystem/playwright/chrome + claude.ai connectors +
    // the plugin), so without these the channel plugin can be starved out of
    // the default 3-wide blocking startup batch and never register a poller.
    // This respawn-pane path is the RECOVERY launcher -- it must tune the same
    // env as the channels.sh boot path, else a recovery respawn comes up
    // un-tuned and can re-starve under load.
    '&& export MCP_SERVER_CONNECTION_BATCH_SIZE=10 MCP_CONNECTION_NONBLOCKING=1 MCP_TIMEOUT=60000',
    // CHANSPARE925: no Agent view -- parity with channels.sh (Left backgrounds the
    // session into the daemon, whose --channels copy takes the bot poller).
    '&& export CLAUDE_CODE_DISABLE_AGENT_VIEW=1',
    // ROOTRESPAWN1001: the recovery respawn on a root host died with "cannot be used
    // with root/sudo privileges" whenever the tmux server lacked IS_SANDBOX.
    `&& ${ROOT_SANDBOX_ENV}`,
    // APIKEYSCOPE1107: the main session's credentials from the same pane-auth file channels.sh launched it with,
    // not only from the tmux server global env (where a subscription install's key no longer is). BEFORE the config
    // branch, so an own-login dir unsets both again and an isolated/token dir exports its own token over it. A
    // missing file keeps the chain going.
    `&& { [ ! -f ${shSingleQuote(PANE_AUTH_PATH)} ] || . ${shSingleQuote(PANE_AUTH_PATH)}; }`,
    // macOS main-agent config isolation -- parity with channels.sh CFG_ENV. The
    // token is read at launch via $(cat) so the secret never lands in argv/`ps`.
    // An own-credential dir (explicit or a rotated claude-plans entry) gets NO
    // token: it already has its own .credentials.json, and injecting the fleet
    // token on top would authenticate as the flotta instead of that login. A
    // token-mode rotated plan gets the dir PLUS its own token, resolved via
    // resolve-plan-token-env.mjs at launch time (same "never touches this
    // process, never lands in argv/ps" property as FLEET_OAUTH_TOKEN_PATH's
    // $(cat)) -- tokenSecretId is a vault reference id, not the secret itself,
    // so it is safe to interpolate directly (PLAN_ID_ALLOWED-restricted
    // charset). `_plan_token=$(...)` is a BARE assignment (no command word
    // before it), so ITS exit status is the script's own -- when the plan's
    // vault secret AND the fleet-token fallback are both unavailable, the
    // script exits 1 and this `&&` chain stops right here, before `claude`
    // ever launches (PR #1304 review (c): a missing secret must not start an
    // unauthenticated session).
    ...(opts.config.isolatedConfigDir
      ? (opts.config.ownCredentials
          // The pane inherits the tmux global env, which carries the fleet
          // token, and an env token outranks the dir's own login (the
          // inference-only setup-token hid the claude.ai connectors,
          // measured 2026-10-16) -- so drop it explicitly. The pane-auth file sourced above
          // (and, on a key-only install, the tmux global env) carries ANTHROPIC_API_KEY, and that
          // outranks a /login credential as well (Claude Code docs, "Authentication
          // precedence"): this dir authenticates with its own login only.
          ? [`&& export CLAUDE_CONFIG_DIR=${shSingleQuote(opts.config.isolatedConfigDir)} && unset CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY`]
          : opts.config.tokenSecretId
            ? [`&& export CLAUDE_CONFIG_DIR=${shSingleQuote(opts.config.isolatedConfigDir)} && _plan_token="$(node '${RESOLVE_PLAN_TOKEN_PATH}' '${opts.config.tokenSecretId}' '${FLEET_OAUTH_TOKEN_PATH}' '${CHANNELS_FAILURES_LOG_PATH}')" && export CLAUDE_CODE_OAUTH_TOKEN="$_plan_token"`]
            : [`&& export CLAUDE_CONFIG_DIR=${shSingleQuote(opts.config.isolatedConfigDir)} && export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')"`])
      : opts.config.fleetToken
        ? [`&& export CLAUDE_CODE_OAUTH_TOKEN="$(cat '${FLEET_OAUTH_TOKEN_PATH}')"`]
        : []),
    // MAINAUTH1107: the post-file right AFTER the config branch (a static piece: no mode logic in this builder).
    `&& { [ ! -f ${shSingleQuote(PANE_AUTH_POST_PATH)} ] || . ${shSingleQuote(PANE_AUTH_POST_PATH)}; }`,
    // HOSTINGERRETEST1125: the custom provider after the auth files, as channels.sh's CUSTOM_PROVIDER_ENV.
    ...(opts.customProviderEnv ? [`&& ${opts.customProviderEnv}`] : []),
    // GROMZOMAINAGENT1106: the plugin names itself with MXD_AGENT (main-gromzo-launch.ts).
    // MXDAGENTSOCKID1106: and its token file, so a protected main agent's hello is not refused.
    ...(gromzoSlug ? [`&& export MXD_AGENT="${gromzoSlug}" MXD_SCOPE="both"`] : []),
    ...(gromzoToken ? [`&& ${gromzoToken.replace(/ && $/, '')}`] : []),
    // GROMZONEEDSAUTH1109: in the pane, after the kill and the exports, right before claude (gromzoNeedsAuthPaneStep).
    ...(channelsList.includes(`plugin:${MAIN_GROMZO_PLUGIN_ID}`) ? [`&& ${gromzoNeedsAuthPaneStep()}`] : []),
    '&&', opts.claudePath,
    ...(opts.continueSession ? ['--continue'] : []),
    '--dangerously-skip-permissions',
    ...(opts.extraSettingsPath ? ['--settings', shSingleQuote(opts.extraSettingsPath)] : []),
    // Escape the model id so a value like `claude-opus-4-8[1m]` is not
    // glob-expanded -- and so a hostile value cannot break out of the quote and
    // inject a command into the string the tmux respawn-pane shell runs. This is
    // the 5th launch sink; it must use the same escaper as the other four (the
    // allowlist is the belt, this is the braces). shSingleQuote makes the value
    // one inert shell word. See model-id-injection.test.ts.
    ...(opts.model && !opts.customProviderEnv ? ['--model', shSingleQuote(opts.model)] : []),
    // Parity with channels.sh/channel-watchdog.sh: without it every recovery respawn drops AGENT_DISALLOWED_TOOLS.
    ...[(opts.disallowedTools ?? disallowedToolsFlag()).trim()].filter(Boolean),
    ...(channelsList.length > 0 ? [['--channels', ...channelsList].join(' ')] : []),
  ].join(' ')
}

// The *_STATE_DIR export every main-session respawn must carry -- the same
// directory channels.sh resolves at boot (install-scoped, or the legacy shared
// dir on a not-yet-migrated install).
export function mainChannelStateEnv(provider: ChannelProviderType): { name: string; dir: string } {
  return { name: channelStateDirEnvVar(provider), dir: channelStateDir(provider) }
}

// 45b778e9: the relaunch branch of respawnMainSessionFresh, with its two effects injected so the
// "no silent success" promise is held by BEHAVIOUR. The source-only asserts in
// channel-monitor-respawn-session-gone.test.ts let a real mutation of the call site
// (`if (false && !mainRelaunchSucceeded(created))`) stay green in that test and in the full suite.
//
// 'grace' counts as success ON PURPOSE (mainRelaunchSucceeded): a launch is already in flight.
// Its measured limit: createMainChannelsSession() starts the grace window right after the
// synchronous spawn(), and channels.sh runs detached, unref'd and with stdio ignored, so a launch
// that dies early is never observed here. For at most MAIN_SESSION_CREATE_GRACE_MS such a failed
// launch still reads as 'grace'; after the window the monitor's session-absent check calls
// createMainChannelsSession() again. A missing script or a synchronous spawn error stays loud.
export function relaunchGoneMainSession(
  create: () => MainSessionCreateResult,
  stamp: () => void,
): MainSessionCreateResult {
  const created = create()
  logger.warn({ session: MAIN_CHANNELS_SESSION, created },
    'respawnMainSessionFresh: session gone after reap, relaunched via channels.sh')
  if (!mainRelaunchSucceeded(created)) {
    throw new Error(`main channels session gone and relaunch failed: ${created}`)
  }
  stamp()
  return created
}

// FRESH respawn of the main channels session, for hosts with no launchd.
//
// Exported for the scheduled auto-restart (auto-restart-runner.ts), whose macOS
// leg is `launchctl kickstart`. On Linux that binary does not exist, so before
// this the main agent's nightly restart threw ENOENT on every due tick and had
// NEVER run -- silently, because the only symptom was a log line.
//
// Deliberately NOT resumeMarveenSession() with a flag: that path is built around
// --continue (resume-summary modal dismissal, post-resume plugin guard) and none
// of it applies to a fresh start. What IS shared -- the two reaps, the onboarding
// re-seed, the respawn command builder, the identity + plugin-unlock follow-ups --
// is called here too, so the two paths cannot drift on the parts that matter.
export function respawnMainSessionFresh(): void {
  const provider = getProvider(getMainAgentProvider())
  // #1954: mark the respawn for the schedule-runner from the START, not the
  // end (see main-respawn-hold.ts); the finally clears it on every exit.
  const endRespawn = beginMainRespawn()
  try {
    // HOSTINGERRETEST1125 (Samu's review): the config and the custom provider env are decided FIRST, before the reaps
    // below can kill the pane's claude. A provider that cannot be served throws here, and the running main agent is
    // left as it is, instead of being stopped with nothing started in its place.
    const respawnConfig = mainRespawnConfigWithAuth()
    const customProviderEnv = mainCustomProviderLaunchEnv(respawnConfig.isolatedConfigDir)
    // MAINSTATEOBSRESPAWN1222 (review on #3761): the observer prefix is decided here too, before the reaps. With the
    // flag on and the CLI-version cache expired it runs `claude --version` synchronously (up to 10 s); after the reaps
    // that time would be added to the outage of an already stopped main agent. It never throws ('' on any error).
    const stateObserverEnv = mainStateObserverRespawnEnv()
    // Same rationale as the resume path: respawn-pane -k kills the parent claude
    // but leaves grandchild pollers alive, and two pollers on one bot token race
    // for getUpdates (409). Reap BEFORE respawning, never after.
    try {
      reapChannelOrphans(provider.type, PROJECT_ROOT, { tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err }, 'respawnMainSessionFresh: pre-respawn reap failed (continuing)')
    }
    try {
      reapDetachedChannelClaudes({ tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err }, 'respawnMainSessionFresh: detached-claude reap failed (continuing)')
    }
    ensureSharedClaudeOnboarded()

    if (mainPrimaryConfigured(provider.type)) warnIfPrimaryNotAllowlisted(provider.pluginId, 'respawnMainSessionFresh')
    const claudeCmd = buildMainSessionRespawnCmd({
      claudePath: claudeBin(),
      pluginId: provider.pluginId,
      extraPluginIds: readExtraChannelPluginIds(),
      mainAgentId: readMainAgentIdRaw(),
      channelConfigured: mainPrimaryConfigured(provider.type),
      extraSettingsPath: writeMainExtraPluginsSettings(PROJECT_ROOT, mainLaunchPluginIds(provider)),
      channelStateEnv: mainChannelStateEnv(provider.type),
      model: readConfiguredMainModel(),
      // The main session always starts a new conversation -- this is the whole
      // point of the nightly restart (drop the accumulated context).
      continueSession: false,
      config: respawnConfig,
      customProviderEnv,
      stateObserverEnv,
    })
    // c5296a52: the two reaps above kill the pane's claude, and channels.sh starts the session
    // WITHOUT remain-on-exit -- so the pane and the session can already be gone by the time we get
    // here. `respawn-pane -k` then throws "can't find pane", the caller only logs it, lastRestart
    // stays unset, and the slot stays DUE: every idle tick tries again (176 'restart failed' lines
    // between 03:00Z and 08:01Z on 2026-09-18, one attempt every 6-7 minutes).
    //
    // When the session is gone we do NOT hand-roll a tmux new-session here: createMainChannelsSession()
    // already runs channels.sh -- the same path the guard uses -- with the first-run dialog handling,
    // the /rename and the plugin bring-up. A second, bespoke launch command is exactly how the two
    // paths drift apart. 'grace' means a launch is already in flight and the session is booting;
    // that is a success for our purposes (something IS coming up), not a failure to retry.
    if (mainChannelsSessionExists()) {
      execFileSync(tmuxBin(), ['respawn-pane', '-k', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), claudeCmd], { timeout: 15000 })
      // MXDAGENTSOCKID1106 (b): the old claude's gromzo plugin outlives it (it ignores a closed stdin); sweep it once the respawn landed.
      scheduleGromzoOrphanReap('main-respawn', tmuxBin())
    } else {
      // A fresh session starts its own claude: the respawn-specific follow-ups below
      // (identity, plugin unlock) are channels.sh's job on this path, not ours.
      relaunchGoneMainSession(createMainChannelsSession, writeRespawnStamp)
      return
    }
    // Stamp IMMEDIATELY after the respawn, before the scheduling follow-ups.
    // The stamp is a coordination contract, not bookkeeping: five watchers read
    // lastMainRespawnAt() / store/.channel-last-respawn and suppress themselves
    // during the grace window -- including the systemd-timer channel-watchdog,
    // a separate process that can ONLY see the file. Without it, the ~35-90s
    // cold-boot window while plugins unlock looks to them like a dead session,
    // and they can respawn on top of one that is still coming up.
    writeRespawnStamp()

    logger.warn({ provider: provider.type }, 'Main session respawned FRESH (scheduled auto-restart)')
    // The respawned claude is a brand-new process: it has neither the /rename
    // identity nor a guaranteed-loaded channel plugin. Both follow-ups mirror the
    // resume path; skipping them is how a restarted session comes back nameless
    // or with the plugin stuck in `◯ disabled`.
    void scheduleIdentitySetup(MAIN_CHANNELS_SESSION, BOT_NAME)
    schedulePluginUnlockAfterRespawn(MAIN_CHANNELS_SESSION, provider.type)
  } finally {
    endRespawn()
  }
}

// When the channel monitor itself last respawned the main session: the ladder's
// restart, the down cascade (resume, hard restart, recreate) and the
// keep-alive respawn. Restarts asked for elsewhere (dashboard routes, plan
// rotation, the stuck-tool-call watcher, the co-listen check) leave it alone,
// so the stuck-input ladder reads their new pid as a replacement and starts
// fresh.
// A monitor resume sets it right before its respawn-pane: the shared stamp is
// written only seconds later. Read by the ladder only.
let monitorMainRespawnAt = 0

// Exported so the stuck-tool-call-watcher recovers a wedged main session via
// this respawn-pane path (reap + `tmux respawn-pane -k --continue`) INSTEAD of
// the launchctl hard-restart. respawn-pane replaces only the claude process in
// the pane: it does NOT `tmux kill-session`, so an attached client is never
// kicked ([exited]) -- the #248 user-visible crash. It also runs the
// pane-attribution detached-claude reap first, breaking the orphan->409->freeze
// doom-loop that the launchctl path (channels.sh env-grep reap) never cleaned.
export async function resumeMarveenSession(opts: { byMonitor?: boolean } = {}): Promise<boolean> {
  const provider = getProvider(getMainAgentProvider())
  // #1954: mark the respawn for the schedule-runner from the START, not the
  // end (see main-respawn-hold.ts); the finally clears it on every exit.
  const endRespawn = beginMainRespawn()
  try {
    // HOSTINGERRETEST1125 (Samu's review): the config and the custom provider env are decided FIRST, before the reaps
    // below can kill the pane's claude. A provider that cannot be served throws here, and the running main agent is
    // left as it is, instead of being stopped with nothing started in its place.
    const respawnConfig = mainRespawnConfigWithAuth()
    const customProviderEnv = mainCustomProviderLaunchEnv(respawnConfig.isolatedConfigDir)
    // MAINSTATEOBSRESPAWN1222 (review on #3761): the observer prefix is decided here too, before the reaps. With the
    // flag on and the CLI-version cache expired it runs `claude --version` synchronously (up to 10 s); after the reaps
    // that time would be added to the outage of an already stopped main agent. It never throws ('' on any error).
    const stateObserverEnv = mainStateObserverRespawnEnv()
    // Reap any orphan bun/node poller BEFORE we respawn. tmux respawn-pane -k
    // kills the parent claude process but leaves grandchild pollers running -
    // see channel-poller-reap.ts. Without this, the freshly-respawned
    // --continue session would race a still-alive poller for the same bot
    // token (409 Conflict on getUpdates).
    try {
      reapChannelOrphans(provider.type, PROJECT_ROOT, { tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: pre-respawn reap failed (continuing)')
    }

    // Also reap DETACHED main-session claudes. reapChannelOrphans (env-scan)
    // cannot see the main session: channels.sh launches it without a
    // *_STATE_DIR export, so neither the claude nor its bun poller match the
    // env needle, and bot.pid is never written. A --continue respawn that did
    // not tear down the prior claude leaves it detached (reparented to the tmux
    // server) with a live poller hammering the shared token. Pane attribution
    // spares the live session (this pane) and kills only the leftovers.
    // See project_channels_continue_respawn_leak.
    try {
      reapDetachedChannelClaudes({ tmuxPath: tmuxBin() })
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: detached-claude reap failed (continuing)')
    }

    // A respawn onto the shared ~/.claude parks on the first-run "Select login
    // method" picker when ~/.claude.json lost hasCompletedOnboarding (2026-07-15
    // bootcamp mass-"/login"); idempotent re-seed before every respawn.
    ensureSharedClaudeOnboarded()

    if (mainPrimaryConfigured(provider.type)) warnIfPrimaryNotAllowlisted(provider.pluginId, 'resumeMarveenSession')
    const claudeCmd = buildMainSessionRespawnCmd({
      claudePath: claudeBin(),
      pluginId: provider.pluginId,
      extraPluginIds: readExtraChannelPluginIds(),
      mainAgentId: readMainAgentIdRaw(),
    channelConfigured: mainPrimaryConfigured(provider.type),
    extraSettingsPath: writeMainExtraPluginsSettings(PROJECT_ROOT, mainLaunchPluginIds(provider)),
      channelStateEnv: mainChannelStateEnv(provider.type),
      model: readConfiguredMainModel(),
      continueSession: true,
      // Parity with channels.sh: a recovery respawn must also land on the
      // isolated CLAUDE_CONFIG_DIR (macOS), else it re-authenticates from the
      // rotating Keychain and 401s. Returns null when isolation is off/no token,
      // preserving the prior shared-root behaviour.
      config: respawnConfig,
      customProviderEnv,
      stateObserverEnv,
    })
    if (opts.byMonitor) monitorMainRespawnAt = Date.now()
    execFileSync(tmuxBin(), ['respawn-pane', '-k', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), claudeCmd], { timeout: 15000 })
    // MXDAGENTSOCKID1106 (b): the old claude's gromzo plugin outlives it (it ignores a closed stdin); sweep it once the respawn landed.
    scheduleGromzoOrphanReap('main-respawn', tmuxBin())

    // --continue replays the last conversation. When the prior session is large
    // (>200k tokens) Claude Code opens with a "Resume from summary" modal that
    // parks the prompt - the plugin never reaches inbound-ready and stage 3
    // silently times out into stage 4. The agent-process startup path already
    // dismisses this modal; we mirror it here for the resume path.
    try {
      await delay(2000)
      await dismissResumeSummaryModalIfPresent(MAIN_CHANNELS_SESSION)
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: post-respawn modal dismiss failed (continuing)')
    }

    // --continue replays the last conversation. When the prior session is
    // large (>200k tokens) Claude Code opens with a "Resume from summary"
    // modal that parks the prompt - the plugin never reaches the inbound-
    // ready state, detectPaneState stays 'unknown', and stage 3 silently
    // times out into stage 4. The agent-process startup path already dismisses
    // this modal; we do the same here so the resume path matches.
    try {
      await delay(2000)
      await dismissResumeSummaryModalIfPresent(MAIN_CHANNELS_SESSION)
    } catch (err) {
      logger.warn({ err }, 'resumeMarveenSession: post-respawn modal dismiss failed (continuing)')
    }

    logger.warn({ provider: provider.type }, 'Marveen session respawned with --continue')
    // Re-establish /rename on the brand-new claude process (the prior session's
    // identity is gone after respawn-pane; channels.sh sets it on a normal
    // start). /remote-control was dropped (the operator no longer uses it).
    // scheduleIdentitySetup only SCHEDULES delayed timers and returns immediately;
    // fire-and-forget (void) is correct here -- there is nothing to await.
    void scheduleIdentitySetup(MAIN_CHANNELS_SESSION, BOT_NAME)
    // channels.sh runs an /mcp+Up+Enter+Enter unlock probe after launching
    // the main session to revive a Failed/disabled channel plugin (#231/#232),
    // but THIS code path skips channels.sh entirely - tmux respawn-pane is
    // direct. Schedule the same probe in-process so the plugin doesn't get
    // stuck in `◯ disabled` after an in-process respawn (2026-06-01 18:55).
    schedulePluginUnlockAfterRespawn(MAIN_CHANNELS_SESSION, provider.type)
    // Post-resume guard (CC 2.1.193 regression). A --continue resume can come up
    // WITHOUT the --channels plugin (absent from /mcp, no poller -> deaf main
    // channel). The unlock probe above only revives a Failed/disabled plugin --
    // it cannot help when the plugin never loaded at all. Schedule a liveness
    // probe; if the plugin is still missing after the settle, escalate straight
    // to a FRESH respawn instead of burning the full RESUME_GRACE_MS cascade.
    // Context is dropped only in the bad case; a clean --continue keeps it.
    schedulePostResumePluginGuard(provider.type)
    // Stamp the shared respawn timestamp so lastMainRespawnAt() sees this
    // respawn from any caller (down-cascade stage 3, stuck-tool-call-watcher,
    // external systemd-timer watchdog). Without it the watcher cannot defer
    // its own self-respawn-and-recheck within the post-respawn grace, which
    // produced the 2026-06-08 false-positive loop (13 respawns in 8h on
    // residual 3-4s counters left over from the prior respawn's TUI redraw).
    writeRespawnStamp()
    return true
  } catch (err) {
    logger.error({ err }, 'Marveen session respawn failed')
    return false
  } finally {
    endRespawn()
  }
}

// Grace history: 90s -> 150s -> 240s.
// 2026-06-01 16:31 incident: with the reap+modal-dismiss path landed,
// resumeMarveenSession respawned cleanly, but a >200k-token --continue
// session-load + plugin re-handshake exceeded the 150s window and stage 4
// fired anyway (context lost). Bumped to 240s so the slowest realistic
// large-context resume completes inside the window. The monitor polls every
// 60s, so the effective resolution rounds up to the next poll - 240s gives
// 3-4 polls' worth of slack before the hard restart escalates.
const RESUME_GRACE_MS = 240_000
let marveenLastHardRestart = 0
// Post-respawn cold-start grace. After ANY main-session respawn (keepalive
// fresh-respawn, stage-3 resume, or stage-4 hard restart) the new claude needs
// minutes to load its large context and complete the channel-plugin handshake.
// The 2026-06-01 480s outage was self-inflicted churn: a keepalive fresh-respawn
// at 17:59:20 was followed by a down-detect at 18:03 because this grace was only
// 120s -- it expired mid cold-start, so soft->save->resume->hard piled THREE
// restarts onto a session that was merely still booting. 6 min comfortably
// covers the slowest realistic cold start while staying under the 18-min
// keepalive-staleness net, so a session that is genuinely dead after a respawn
// is still caught by another path. Exported so the stuck-tool-call-watcher
// shares the same post-respawn grace (single source of truth).
export const MARVEEN_POST_RESPAWN_GRACE_MS = 360_000

/**
 * B2 fix: shared cross-path grace accessor.
 * Returns the wall-clock time (ms since epoch) of the most recent main-session
 * respawn, regardless of which path triggered it (keepalive or inbound-probe).
 * Both paths check this before firing so they cannot double-respawn within
 * KEEPALIVE_RESPAWN_GRACE_MS of each other.
 */
export function lastMainRespawnAt(): number {
  // ASYNCHARDRESTART1205: a respawn still in flight is one happening NOW. The
  // stamps above are written only at the END of a successful respawn; while the
  // event loop was blocked for the whole restart nobody could look in between,
  // but the async restart lets the other respawners tick meanwhile, and every one
  // of them must defer to it exactly as they defer right after it.
  if (mainRespawnsInFlight > 0) return Date.now()
  return Math.max(marveenLastKeepaliveRespawn, marveenLastHardRestart, fileRespawnStampMs())
}

// ASYNCHARDRESTART1205: the main-session respawns this process runs asynchronously
// (the hard restart and the fresh respawn-pane) that have started and not yet
// settled. Measured 2026-12-05: the synchronous launchctl unload / sleep / load and
// the pid poll held the dashboard's event loop ~5.7 s on every hard restart (71 of
// 78 loop stalls over 3 s from 11-17 to 12-04), and 131 s once when it fell through
// to respawn-pane under memory pressure. Async, nothing else is blocked; this count
// keeps the cross-path grace (lastMainRespawnAt above) and the monitor tick
// (check() skips while it is non-zero) behaving as if they still waited.
let mainRespawnsInFlight = 0
/** True while an async main-session respawn of this process is in flight (ASYNCHARDRESTART1205). */
export function mainRespawnInFlight(): boolean {
  return mainRespawnsInFlight > 0
}

// Cross-LAYER coordination with the independent systemd-timer watchdog
// (scripts/channel-watchdog.sh). That timer writes RESPAWN_STAMP_FILE (epoch
// SECONDS) when IT respawns; reading it here means an out-of-process respawn
// also suppresses this in-process watchdog for the grace window. Symmetrically,
// hardRestartMarveenChannels writes the same file so the timer defers to us.
// Best-effort: 0 if absent/garbage.
const RESPAWN_STAMP_FILE = join(PROJECT_ROOT, 'store', '.channel-last-respawn')
function fileRespawnStampMs(): number {
  try {
    const s = parseInt(readFileSync(RESPAWN_STAMP_FILE, 'utf-8').trim(), 10)
    return Number.isFinite(s) && s > 0 ? s * 1000 : 0
  } catch {
    return 0
  }
}
function writeRespawnStamp(): void {
  try {
    const value = String(Math.floor(Date.now() / 1000))
    writeFileSync(RESPAWN_STAMP_FILE, value)
    // Attribution input for the external-respawn detector below: a stamp we
    // wrote ourselves must never be reported as an external actor.
    lastSelfStampWriteMs = Date.now()
    lastSelfStampValue = value
  } catch { /* best effort */ }
}
// GAVEUPGRACE917: the exact stamp value our last stage-4 hard restart wrote,
// so the gave_up branch can release that stamp -- and only that one -- once it
// has settled (see respawn-stamp-release.ts).
let lastSelfStampValue: string | null = null
let ownHardRestartStamp: OwnRespawnStamp | null = null
function noteOwnHardRestartStamp(at: number): void {
  ownHardRestartStamp = lastSelfStampValue ? { value: lastSelfStampValue, at } : null
}
function tryReleaseOwnRespawnStamp(now: number): void {
  if (!ownHardRestartStamp) return
  const result = releaseOwnRespawnStamp(RESPAWN_STAMP_FILE, ownHardRestartStamp, now, RESUME_GRACE_MS)
  if (result === 'settling') return // retried on the next gave_up tick
  ownHardRestartStamp = null
  if (result === 'release') {
    logger.warn('Respawn grace released -- the independent channel-watchdog may act on its next tick (GAVEUPGRACE917)')
  } else {
    logger.info({ result }, 'Respawn grace not released: the stamp is not this monitor\'s hard-restart stamp (GAVEUPGRACE917)')
  }
}

// --- external-respawn detector (SOAKRESPAWN819) ---
//
// The stamp is consumed by five watchers purely to SUPPRESS themselves, so a
// respawn performed by anyone but this process (channels.sh relaunched by the
// service manager after a watchdog exit, the systemd-timer channel-watchdog,
// a manual operator launch) leaves no dashboard.log trace at all -- the
// evidence quiets the watchers instead of surfacing. Measured live
// (hermes soak box, 2026-08-19): 210 service-manager restarts at a ~40min
// cadence, zero dashboard.log lines. This detector closes that: every stamp
// advance not attributable to a dashboard-initiated respawn is logged loudly.
// WHY the respawn happened lives in store/channels-respawn.log (producer-side
// mirror written by channels.sh); this line says THAT it happened.
let lastSelfStampWriteMs = 0
let lastSeenRespawnStampMs = -1
function checkExternalMainRespawn(): void {
  const stampMs = fileRespawnStampMs()
  if (lastSeenRespawnStampMs < 0) {
    // Boot baseline: whatever the stamp said before this dashboard started is
    // history, not this boot's news -- without this, every dashboard restart
    // after any respawn would fire a spurious external-actor warning.
    lastSeenRespawnStampMs = stampMs
    return
  }
  const verdict = classifyRespawnStampAdvance({
    stampMs,
    lastSeenStampMs: lastSeenRespawnStampMs,
    lastSelfRespawnMs: Math.max(marveenLastHardRestart, marveenLastKeepaliveRespawn, marveenLastSessionCreate, lastSelfStampWriteMs),
    graceMs: MARVEEN_POST_RESPAWN_GRACE_MS,
  })
  if (verdict === 'none') return
  lastSeenRespawnStampMs = stampMs
  if (verdict === 'external') {
    logger.warn(
      { stampAt: new Date(stampMs).toISOString() },
      'Main-session respawn stamp advanced by an EXTERNAL actor (service-manager relaunch of channels.sh, channel-watchdog timer, or manual launch) -- the main session was recreated outside the dashboard; reason breadcrumb: store/channels-respawn.log (SOAKRESPAWN819)'
    )
  }
}

// --- Vanished-session recovery (self-healing main session) ---
//
// The down-cascade (handleMarveenDown) recovers a main session whose claude
// process is alive but whose channel plugin died, by replacing the claude
// process in the EXISTING pane via `tmux respawn-pane`. respawn-pane needs a
// live pane: it cannot bring back a session that has disappeared entirely
// (crash, self-update mid-restart, OOM kill, host reboot). On a deployment
// where nothing supervises the session -- marveen-channels.service disabled,
// or any pure-tmux install -- a vanished session stays gone, and because the
// scheduler skips every task whose target tmux session is missing
// (schedule-runner !sessionExists branch), ALL main-agent scheduled jobs
// (morning briefing, daily-log, dream-engine, audits, heartbeats) silently
// stop firing with no error surfaced anywhere. This closes that gap by
// recreating the session from scratch via the canonical scripts/channels.sh --
// the same path the service uses -- so recovery is channel-independent and
// works even with the service disabled.
const CHANNELS_SCRIPT = join(PROJECT_ROOT, 'scripts', 'channels.sh')
// channels.sh creates the session, runs the first-run dialog auto-accept, sets
// /rename, and brings up the channel plugin -- a cold start that takes minutes.
// Throttle relaunches so a session that is still booting is not torn down and
// recreated on the next 60s poll.
const MAIN_SESSION_CREATE_GRACE_MS = 360_000
let marveenLastSessionCreate = 0
// CHANNELSDUP1023 follow-up: how long the recreate path has been waiting on a running supervisor.
let supervisorWait: SupervisorWait | null = null

export function mainChannelsSessionExists(): boolean {
  try {
    // TMUXWINDOWATTR920: stderr piped -- a missing session is an ANSWER here
    // (false), not an error, so it is logged at debug with the call site rather
    // than copied undated onto dashboard.error.log.
    execFileSync(tmuxBin(), ['has-session', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION)], { timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] })
    return true
  } catch (err) {
    logger.debug({ site: 'channel-monitor.mainChannelsSessionExists', session: MAIN_CHANNELS_SESSION, tmux: tmuxStderr(err) }, 'tmux has-session: absent')
    return false
  }
}

// Discriminated result instead of a boolean: 'grace' (already kicked, session
// is booting -- benign) and 'script-missing'/'spawn-failed' (the install is
// broken) must NOT look alike to callers. The onboarding launch endpoint
// reports the former as "starting" and the latter as a hard error; a boolean
// collapsed both into a silent false success (PR #779 review).
export type MainSessionCreateResult = 'started' | 'grace' | 'script-missing' | 'spawn-failed'

export function createMainChannelsSession(opts: { fromFreshRespawn?: boolean } = {}): MainSessionCreateResult {
  const now = Date.now()
  if (marveenLastSessionCreate && now - marveenLastSessionCreate < MAIN_SESSION_CREATE_GRACE_MS) {
    return 'grace'
  }
  // ASYNCHARDRESTART1205 (review F1): while a hard restart chain is in flight it owns bringing the
  // session back. On its launchd leg the session is missing ON PURPOSE between the unload and the
  // load (~2 s), and the channels.sh that the load starts is invisible to the grace above, so a
  // caller that saw "absent" there (the onboarding launch, a vanished-session recovery) would start
  // a second supervisor next to it. 'grace' is the existing answer for "a launch is already in
  // flight, the session is booting": the onboarding route reports it as starting, and
  // relaunchGoneMainSession and the fresh respawn count it as success. The one start that stays
  // allowed is the chain's own pane-gone fallback (respawn-pane found no pane to respawn into):
  // the launchd leg is over by then, and this function's own grace dedups any other start.
  if (hardRestartChainInFlight() && !(opts.fromFreshRespawn && hardRestartFallbackActive)) {
    logger.info({ session: MAIN_CHANNELS_SESSION }, 'Main channels session absent while a hard restart is in progress -- not starting channels.sh; the restart brings the session back (ASYNCHARDRESTART1205)')
    return 'grace'
  }
  if (!existsSync(CHANNELS_SCRIPT)) {
    logger.error({ script: CHANNELS_SCRIPT }, 'Cannot recreate main channels session: channels.sh missing')
    return 'script-missing'
  }
  // CHANNELSDUP1023: a supervisor that is already running owns this session -- it is between
  // a kill-session and its rebuild, or in its own restart back-off. Starting a second one made
  // two supervisors watch one session (measured 2026-10-22 13:10, channels-supervisor.ts).
  const live = runningChannelsSupervisors(CHANNELS_SCRIPT)
  const wait = supervisorWaitDecision(supervisorWait, now, live.length)
  supervisorWait = wait.state
  if (wait.verdict === 'stuck') {
    logger.error({ session: MAIN_CHANNELS_SESSION, supervisors: live, absentSinceMs: now - wait.state!.since }, 'Main channels session still absent next to a running channels.sh supervisor -- the supervisor looks stuck; not starting a second one')
    // Owner-action, not self-heal: this branch deliberately starts nothing
    // (a second supervisor would double-own the session) -- a manual check is
    // the only recovery, so NOTIFY_ROUTINE_ALERTS must not silence it.
    sendOwnerActionAlert('main-session-supervisor-stuck', `⚠️ A ${MAIN_CHANNELS_SESSION} session ${Math.round((now - wait.state!.since) / 60_000)} perce hiányzik, pedig fut channels.sh supervisor (pid ${live.map((s) => s.pid).join(', ')}): valószínűleg beragadt. Másodikat nem indítok mellé; kézi ellenőrzés kell.`)
    return 'grace'
  }
  if (wait.verdict === 'wait') {
    logger.warn({ session: MAIN_CHANNELS_SESSION, supervisors: live }, 'Main channels session absent, but a channels.sh supervisor is already running -- not starting a second one')
    return 'grace'
  }
  try {
    // Detached + unref'd: channels.sh is a long-lived supervisor (it tails the
    // session in a wait loop), so it must outlive this check() tick without
    // keeping the dashboard event loop alive. stdio ignored -- channels.sh does
    // its own logging to store/channels-failures.log.
    const child = spawn('/bin/bash', [CHANNELS_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      cwd: PROJECT_ROOT,
    })
    child.unref()
    marveenLastSessionCreate = now
    // Fold into the shared cold-start grace so the down-cascade defers to this
    // boot instead of stacking a respawn on a session that is still coming up.
    writeRespawnStamp()
    logger.warn({ session: MAIN_CHANNELS_SESSION }, 'Main channels session absent -- recreating via channels.sh')
    sendRoutineAlert('main-session-recreate', `♻️ A ${MAIN_CHANNELS_SESSION} session eltűnt -- újraindítom (channels.sh). Enélkül minden ütemezett feladat csendben kimaradna.`)
    return 'started'
  } catch (err) {
    logger.error({ err }, 'Failed to recreate main channels session via channels.sh')
    return 'spawn-failed'
  }
}

// Hard-restart fallback when there is no systemd unit to bounce: respawn the
// tmux pane with a FRESH claude (no --continue). Mirrors resumeMarveenSession
// but starts a clean session -- exactly what scripts/channels.sh does -- so a
// wedged plugin gets a brand-new process even on pure-tmux installs. Distinct
// from the stage-3 resume (which keeps --continue) by clearing session state.
// ASYNCHARDRESTART1205: async, so the respawn-pane (bounded at 15 s) no longer holds
// the event loop; the steps, their order and the fallbacks are unchanged.
async function respawnMarveenSessionFresh(): Promise<{ ok: boolean; error?: string }> {
  const provider = getProvider(getMainAgentProvider())
  // #1954: mark the respawn for the schedule-runner from the START, not the
  // end (see main-respawn-hold.ts); the finally clears it on every exit.
  const endRespawn = beginMainRespawn()
  mainRespawnsInFlight++ // ASYNCHARDRESTART1205: released in the same finally
  try {
    // HOSTINGERRETEST1125 (Samu's review): the config and the custom provider env are decided FIRST, before the reaps
    // below can kill the pane's claude. A provider that cannot be served throws here, and the running main agent is
    // left as it is, instead of being stopped with nothing started in its place.
    const respawnConfig = mainRespawnConfigWithAuth()
    const customProviderEnv = mainCustomProviderLaunchEnv(respawnConfig.isolatedConfigDir)
    // MAINSTATEOBSRESPAWN1222 (review on #3761): the observer prefix is decided here too, before the reaps. With the
    // flag on and the CLI-version cache expired it runs `claude --version` synchronously (up to 10 s); after the reaps
    // that time would be added to the outage of an already stopped main agent. It never throws ('' on any error).
    const stateObserverEnv = mainStateObserverRespawnEnv()
    // Same first-run-picker guard as resumeMarveenSession.
    ensureSharedClaudeOnboarded()
    if (mainPrimaryConfigured(provider.type)) warnIfPrimaryNotAllowlisted(provider.pluginId, 'main session respawn')
    const claudeCmd = buildMainSessionRespawnCmd({
      claudePath: claudeBin(),
      pluginId: provider.pluginId,
      extraPluginIds: readExtraChannelPluginIds(),
      mainAgentId: readMainAgentIdRaw(),
    channelConfigured: mainPrimaryConfigured(provider.type),
    extraSettingsPath: writeMainExtraPluginsSettings(PROJECT_ROOT, mainLaunchPluginIds(provider)),
      channelStateEnv: mainChannelStateEnv(provider.type),
      model: readConfiguredMainModel(),
      continueSession: false,
      // Same channels.sh-bypass concern as resumeMarveenSession: this fresh
      // respawn also skips channels.sh, so it must carry the isolated config
      // itself or it 401s on the rotating macOS Keychain. null when off/no token.
      config: respawnConfig,
      customProviderEnv,
      stateObserverEnv,
    })
    await execFileAsyncCm(tmuxBin(), ['respawn-pane', '-k', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), claudeCmd], { timeout: 15000 })
    // MXDAGENTSOCKID1106 (b): the old claude's gromzo plugin outlives it (it ignores a closed stdin); sweep it once the respawn landed.
    scheduleGromzoOrphanReap('main-respawn', tmuxBin())
    logger.warn({ provider: provider.type }, 'Hard restart: marveen session respawned fresh (no --continue)')
    // Re-establish /rename on the fresh process (see note in resumeMarveenSession).
    // scheduleIdentitySetup only schedules delayed timers -> fire-and-forget.
    void scheduleIdentitySetup(MAIN_CHANNELS_SESSION, BOT_NAME)
    // Same channels.sh-bypass concern as in resumeMarveenSession: this respawn
    // path does NOT invoke channels.sh, so the post-init plugin unlock probe
    // (#231/#232) never runs. Wire it in-process so the keep-alive-watchdog
    // fresh-respawn path also revives a Failed/disabled plugin instead of
    // leaving the channel offline until manual intervention.
    schedulePluginUnlockAfterRespawn(MAIN_CHANNELS_SESSION, provider.type)
    writeRespawnStamp() // coordinate with the systemd-timer watchdog (covers the keepalive path too)
    return { ok: true }
  } catch (err) {
    // When the pane/session is entirely GONE (not just the claude process
    // wedged), respawn-pane fails with 'can't find pane' and there is nothing to
    // respawn INTO -- the hard-restart escalation then dead-ends and the main
    // channel stays down until some external actor happens to recreate it. Fall
    // back to the canonical session-recreate path (channels.sh via
    // createMainChannelsSession), which builds a brand-new session with full init
    // AND shares the cold-start grace + respawn stamp, so it does not stack with
    // the other recovery actors. Root-caused 2026-08-06: respawn-pane looped on
    // 'can't find pane' for hours while the session was absent.
    const msg = err instanceof Error ? err.message : String(err)
    if (/can't find pane|can't find session|no server running|session not found/i.test(msg)) {
      logger.warn(
        { session: MAIN_CHANNELS_SESSION },
        'Fresh respawn: pane gone -- falling back to full session recreate (channels.sh)',
      )
      const result = createMainChannelsSession({ fromFreshRespawn: true })
      return { ok: result === 'started' || result === 'grace' }
    }
    // RESPAWNREASON1125: a custom provider that cannot be used stopped the respawn before anything was killed; the
    // caller (the dashboard restart) names that, instead of a generic respawn-pane failure. The message names the
    // provider and the missing piece (a vault key's id, never its value).
    if (err instanceof MainCustomProviderBroken) {
      logger.error({ err: err.message }, 'Fresh session respawn refused: the main agent custom provider cannot be used')
      return { ok: false, error: `restart refused, the main agent's running session is kept: ${err.message}` }
    }
    logger.error({ err }, 'Fresh session respawn failed')
    return { ok: false }
  } finally {
    endRespawn()
    mainRespawnsInFlight--
  }
}

// Post-resume guard delay. Must clear the unlock-probe budget (first probe at
// ~35s, retries every 15s up to 2x => ~65s worst case) so a plugin that merely
// loaded `disabled` gets revived BEFORE we declare the resume deaf, yet stay
// well under RESUME_GRACE_MS (240s) so a genuinely-absent plugin escalates
// ~150s sooner than the cascade would. 90s leaves a healthy --continue ample
// time to attach its poller; only a pathologically large (>200k-token) context
// resume risks a false escalation, which still self-heals (fresh respawn).
export const POST_RESUME_GUARD_DELAY_MS = 90_000

// PURE decision for the post-resume guard: after a --continue resume, do we have
// to escalate to a fresh respawn? Yes iff the resumed session is NOT serving the
// channel plugin -- either the claude pid is gone, or the pid is alive but the
// plugin never attached (the CC 2.1.193 regression). A live pid WITH the plugin
// means --continue succeeded and the conversation context is preserved.
export function shouldEscalateAfterResume(f: { claudePid: number | null; pluginAlive: boolean }): boolean {
  if (f.claudePid == null) return true
  return !f.pluginAlive
}

// Scheduled (non-blocking) check fired after a --continue resume. If the
// channels plugin attached, the resume succeeded and the conversation context
// is preserved -- nothing to do. If it did not (CC 2.1.193: --continue does not
// re-init the plugin MCP server), escalate to a FRESH respawn so the main
// channel becomes reachable again. respawnMarveenSessionFresh() writes the
// respawn stamp, so lastMainRespawnAt() suppresses the down-cascade's redundant
// stage-4 hard restart during the ensuing cold boot.
function schedulePostResumePluginGuard(provider: ChannelProviderType): void {
  setTimeout(async () => {
    try {
      // ASYNCHARDRESTART1205: a fresh restart or respawn of the main session already in flight
      // replaces this resumed session with a fresh one; escalating now would respawn the pane in
      // the middle of it. Nothing to decide about a session that is being replaced.
      if (mainRespawnsInFlight > 0) {
        logger.info({ provider }, 'Post-resume guard: a main session restart is already in progress -- it replaces the resumed session, no escalation (ASYNCHARDRESTART1205)')
        return
      }
      const claudePid = getClaudePidForSession(MAIN_CHANNELS_SESSION)
      const pluginAlive = claudePid != null && hasChannelPluginAlive(claudePid, provider)
      if (!shouldEscalateAfterResume({ claudePid, pluginAlive })) {
        logger.info({ provider }, 'Post-resume guard: channel plugin attached after --continue -- context preserved, no escalation')
        return
      }
      logger.warn({ provider }, 'Post-resume guard: --continue resume came up WITHOUT the channels plugin (CC 2.1.193) -- escalating to fresh respawn (context dropped, memory persists)')
      sendRoutineAlert('post-resume-fresh-respawn', `⚠️ A --continue resume süketen jött fel (nincs channel plugin). Fresh respawn most a ${MAIN_CHANNELS_SESSION} session-on (a beszélgetés elveszik, memória marad).`)
      await respawnMarveenSessionFresh()
    } catch (err) {
      logger.warn({ err }, 'Post-resume guard probe failed (leaving recovery to the down-cascade)')
    }
  }, POST_RESUME_GUARD_DELAY_MS)
  logger.info({ delayMs: POST_RESUME_GUARD_DELAY_MS }, 'Post-resume plugin guard scheduled after --continue resume')
}

// --- launchd restart EFFECT check (LAUNCHDNOEFFECT904) ------------------------
//
// `launchctl unload` + `load` exiting 0 says the COMMAND ran, not that the
// session restarted. Measured on 2026-09-04: the guard's saturation net fired
// four times in one morning (12:10:20, 12:40:20, 13:15:20 ...), logged
// "Hard restart: launchctl reload" every time and announced a restart to the
// operator -- while the main pane's claude process kept the SAME pid for 34
// hours. `launchctl print gui/<uid>/com.jarvis.channels` read
// `state = not running`, `active count = 0` and, decisively, `runs = 0`: the
// job had never been spawned since registration, so `unload` had nothing to
// stop and the live process (started outside launchd) was never touched.
// store/channels.log and channels.error.log confirm it -- neither grew during
// any of those "restarts".
//
// The exit code is therefore the wrong signal. Measure the effect instead: the
// pid of the claude process in the main pane. Unchanged pid = nothing
// restarted, whatever launchctl returned, and we fall through to the
// respawn-pane path that replaces the process directly.
const LAUNCHD_EFFECT_POLL_MS = 1000
const LAUNCHD_EFFECT_TIMEOUT_MS = 8000

// Pure: did the launchd bounce actually replace the process?
// A null reading (pane gone, tmux unreadable) is NOT evidence of a restart --
// treat only an observed, different pid as one, so an unreadable pane falls
// through to respawn-pane rather than reporting a success we cannot see.
export function launchdRestartTookEffect(before: number | null, after: number | null): boolean {
  if (before === null || after === null) return false
  return before !== after
}

// pid of the claude process in the main channels pane, or null when unreadable.
// TMUXWINDOWATTR920: stderr is PIPED, not inherited. Without a stdio option
// execFileSync copies the child's stderr onto the parent's stderr as well, so
// tmux's "can't find window/session: ..." landed in dashboard.error.log
// undated and unattributed (133 + ~3000 such lines measured 2026-09-20). The
// message now goes through the logger with the call site and the session.
// ASYNCHARDRESTART1205: async (the hard restart polls it), same command, timeout and
// log line; the async execFile always pipes stderr, so the TMUXWINDOWATTR920 rule holds.
async function mainPaneClaudePid(): Promise<number | null> {
  try {
    const { stdout: raw } = await execFileAsyncCm(tmuxBin(), ['list-panes', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), '-F', '#{pane_pid}'],
      { timeout: 3000, encoding: 'utf-8' })
    const pid = parseInt(raw.trim().split('\n')[0] ?? '', 10)
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch (err) {
    logger.warn({ site: 'channel-monitor.mainPaneClaudePid', session: MAIN_CHANNELS_SESSION, tmux: tmuxStderr(err) }, 'tmux list-panes failed')
    return null
  }
}

// CHANNELSDUP1023 follow-up (b): tmux's `#{pane_dead}` for the main pane, or null when unreadable.
function mainPaneDead(): boolean | null {
  try {
    const out = execFileSync(tmuxBin(), ['list-panes', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), '-F', '#{pane_dead}'],
      { timeout: 3000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n')[0]
    return out === '1' ? true : out === '0' ? false : null
  } catch {
    return null
  }
}

// A successful hard restart is measured once more, a few minutes later: a fresh supervisor that
// could not bring claude up would otherwise go unnoticed (the reload already counted as done).
function verifyHardRestartLater(): void {
  scheduleHardRestartVerify(
    () => paneRunsClaude(mainPaneDead(), getClaudePidForSession(MAIN_CHANNELS_SESSION)),
    () => {
      logger.error({ session: MAIN_CHANNELS_SESSION }, 'Hard restart reported success, but claude is not running in the main pane some minutes later')
      // Owner-action, not self-heal: the restart already ran and this is the
      // verification that it did NOT take -- nothing further is attempted here.
      sendOwnerActionAlert('main-hard-restart-no-claude', `⚠️ A ${MAIN_CHANNELS_SESSION} újraindítása után néhány perccel sem fut claude a fő pane-ben. A csatorna valószínűleg nem jött vissza; kézi ellenőrzés kell.`)
    },
  )
}

export type HardRestartResult = { ok: boolean; error?: string }

// ASYNCHARDRESTART1205: coalescing. While the restart ran synchronously, two of them
// could never overlap: a second caller ran its own restart after the first, on a loop
// that had been frozen meanwhile. Async, a second caller (a route click, plan rotation,
// onboarding, a model swap, the context guard, the down cascade, the stuck-input ladder)
// can arrive mid-restart. It must not unload the launchd job or respawn the pane under
// the running restart, and it must not simply share the running restart's answer
// either: a caller that changed config just now would hear "ok" from a restart that
// may already have started the session on the old config. So a call that finds a
// restart running queues ONE trailing restart, which starts after the running one has
// finished; every call that arrives while it waits shares it and its result. A call
// made when nothing is running starts a restart straight away.
let hardRestartRunning: Promise<HardRestartResult> | null = null
let hardRestartTrailing: Promise<HardRestartResult> | null = null
// End function of the current run's scheduler hold; non-null for as long as a chain
// (the running restart plus a queued trailing one) is in flight.
let hardRestartHoldEnd: (() => void) | null = null
// True while the running restart is in its respawn-pane fallback (review F1, see
// createMainChannelsSession). Runs never overlap, so one flag is enough.
let hardRestartFallbackActive = false

/** A hard restart is running, or one is queued behind it (ASYNCHARDRESTART1205). */
function hardRestartChainInFlight(): boolean {
  return hardRestartRunning !== null || hardRestartTrailing !== null
}

export function hardRestartMarveenChannels(): Promise<HardRestartResult> {
  if (hardRestartTrailing) {
    logger.info({ session: MAIN_CHANNELS_SESSION }, 'Hard restart already queued behind the one in progress -- sharing the queued one (ASYNCHARDRESTART1205)')
    return hardRestartTrailing
  }
  if (!hardRestartRunning) return startHardRestartRun()
  logger.info({ session: MAIN_CHANNELS_SESSION }, 'Hard restart already in progress -- queuing one trailing restart to start after it (ASYNCHARDRESTART1205)')
  const trailing: Promise<HardRestartResult> = hardRestartRunning
    .then(() => undefined, () => undefined)
    .then(() => {
      if (hardRestartTrailing === trailing) hardRestartTrailing = null
      logger.info({ session: MAIN_CHANNELS_SESSION }, 'Starting the hard restart queued during the previous one (ASYNCHARDRESTART1205)')
      return startHardRestartRun()
    })
  hardRestartTrailing = trailing
  return trailing
}

function startHardRestartRun(): Promise<HardRestartResult> {
  // #1954: the scheduler could not fire into the main pane while the synchronous
  // restart held the loop. Hold it for each run's own span, with no settle window
  // added, so the launchd path keeps its old after-restart behaviour (the respawn-pane
  // fallback marks its own, with the settle, as before). A trailing run takes the hold
  // over from the run before it: the old mark ends and the new one begins in the same
  // synchronous step (nothing can observe the gap, and each run gets its own in-flight
  // cap), and the in-flight count stays up across the hand-off, so the cross-path grace
  // and the scheduler hold cover the whole chain.
  if (hardRestartHoldEnd) hardRestartHoldEnd()
  else mainRespawnsInFlight++
  const endHold = beginMainRespawn(Date.now, { settle: false })
  hardRestartHoldEnd = endHold
  const run: Promise<HardRestartResult> = runHardRestartMarveenChannels().finally(() => {
    if (hardRestartRunning === run) hardRestartRunning = null
    if (hardRestartTrailing) return // the queued run takes the hold and the count over
    endHold()
    hardRestartHoldEnd = null
    mainRespawnsInFlight--
  })
  hardRestartRunning = run
  return run
}

// The restart itself: the same steps, order, fallbacks, timeouts and log lines as the
// synchronous version, with every child process and sleep awaited (ASYNCHARDRESTART1205).
async function runHardRestartMarveenChannels(): Promise<HardRestartResult> {
  // MAINRESTARTWAKE1115 (review C3): a manual restart may have left a wake pending for the main
  // session. Any restart of that session drops it here; the two manual routes schedule their own
  // AFTER this call, so a guard or recovery restart inside the grace gets its own directive only.
  cancelRestartWake(MAIN_AGENT_ID)
  // FABLEFALL1: the restarted session boots from the main/worker shared config
  // roots, which the per-agent spawn-time stamp never covers -- stamp them now
  // so the model consent dialog cannot render on the fresh boot (change-only,
  // no-op when already stamped).
  try { stampFableOverageConsentSharedRoots() } catch { /* backstop handlers remain */ }
  // macOS: bounce the launchd job when the plist exists. If the channels session
  // is NOT managed by launchd on this install (plist absent -- only
  // com.jarvis.dashboard exists), fall through to the respawn-pane path below.
  // The previous unconditional launchctl call was a silent no-op: launchctl
  // accepts a non-existent plist with exit 0, leaving the session untouched.
  if (process.platform !== 'linux' && existsSync(MAIN_CHANNELS_PLIST)) {
    const pidBefore = await mainPaneClaudePid()
    const reloadAt = Date.now()
    try {
      await execFileAsyncCm('/bin/launchctl', ['unload', MAIN_CHANNELS_PLIST], { timeout: 5000 })
      await delay(2000)
      await execFileAsyncCm('/bin/launchctl', ['load', MAIN_CHANNELS_PLIST], { timeout: 5000 })
    } catch (err) {
      logger.error({ err }, 'Hard restart failed (launchctl)')
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    // The command returned 0. Now measure whether anything actually restarted:
    // launchd needs a moment to tear the old process down and spawn the new one,
    // so poll rather than read once.
    let pidAfter = await mainPaneClaudePid()
    const deadline = Date.now() + LAUNCHD_EFFECT_TIMEOUT_MS
    while (!launchdRestartTookEffect(pidBefore, pidAfter) && Date.now() < deadline) {
      await delay(LAUNCHD_EFFECT_POLL_MS)
      pidAfter = await mainPaneClaudePid()
    }
    if (launchdRestartTookEffect(pidBefore, pidAfter)) {
      logger.warn({ pidBefore, pidAfter }, `Hard restart: launchctl reload of com.${SERVICE_ID}.channels`)
      marveenLastHardRestart = Date.now()
      writeRespawnStamp() // coordinate with the systemd-timer watchdog
      noteOwnHardRestartStamp(marveenLastHardRestart)
      verifyHardRestartLater()
      return { ok: true }
    }
    // CHANNELSDUP1023: an unreadable pane after the reload is, by itself, no proof either way.
    // A channels.sh that launchd started for THIS reload is: it is rebuilding the session
    // (kill-session, then a cold start that outlasts the poll), so the reload took effect and
    // falling through would launch a second supervisor on top of it.
    if (pidBefore !== null && pidAfter === null) {
      const fresh = freshSupervisor(await runningChannelsSupervisorsAsync(CHANNELS_SCRIPT), reloadWindowSec(reloadAt, Date.now()))
      if (launchdReloadVerdict(pidBefore, pidAfter, fresh?.pid ?? null) === 'rebuilding') {
        logger.warn({ pidBefore, supervisor: fresh }, `Hard restart: launchctl reload of com.${SERVICE_ID}.channels -- a fresh channels.sh is rebuilding the session (the pane is not readable yet)`)
        marveenLastHardRestart = Date.now()
        writeRespawnStamp() // coordinate with the systemd-timer watchdog
        noteOwnHardRestartStamp(marveenLastHardRestart)
        verifyHardRestartLater()
        return { ok: true }
      }
    }
    logger.warn(
      { pidBefore, pidAfter, plist: MAIN_CHANNELS_PLIST },
      'Hard restart: launchctl reload exited 0 but the pane claude pid did not change -- launchd does not own this session; falling through to respawn-pane',
    )
    // fall through to the respawn-pane path below
  }

  // Plist-absent case only: the no-effect fall-through above logs its own,
  // different reason, and claiming "plist absent" there would be false.
  if (process.platform !== 'linux' && !existsSync(MAIN_CHANNELS_PLIST)) {
    logger.warn({ plist: MAIN_CHANNELS_PLIST }, 'Hard restart: launchd channels plist absent -- falling back to respawn-pane')
  }

  // Linux: respawn-pane, not `systemctl --user restart`. The shared tmux SERVER
  // lives in the channels unit's cgroup; the shipped unit
  // (scripts/systemd/marveen-channels.service) runs KillMode=process, so a unit
  // restart no longer takes the fleet down (it did under the old
  // control-group mode, 2026-06-26), but it reruns all of channels.sh.
  // respawn-pane replaces only the claude process in the main channels pane.
  // Review F1: the pane-gone fallback inside this call may start channels.sh; mark it as the chain's own.
  hardRestartFallbackActive = true
  let fresh: { ok: boolean; error?: string }
  try {
    fresh = await respawnMarveenSessionFresh()
  } finally {
    hardRestartFallbackActive = false
  }
  if (fresh.ok) {
    marveenLastHardRestart = Date.now()
    noteOwnHardRestartStamp(marveenLastHardRestart) // respawnMarveenSessionFresh wrote the stamp
    verifyHardRestartLater()
    return { ok: true }
  }
  return { ok: false, error: fresh.error ?? 'hard restart failed: tmux respawn-pane failed' }
}

// 8c338dc4: the plan rotation's opt-in continue restart (POST /api/claude-plans/rotate with
// "continue": true): resumeMarveenSession's --continue respawn instead of the fresh one above,
// with the fresh one as the fallback. The steps and their order live in main-rotation-continue.ts.
export function restartMainForRotationContinue(): Promise<ContinueRestartResult> {
  return runMainContinueRestart({
    stampConsent: stampFableOverageConsentSharedRoots,
    restartInFlight: mainRespawnInFlight,
    resume: resumeMarveenSession,
    fresh: hardRestartMarveenChannels,
    warn: (message) => logger.warn(message),
  })
}

// Escalate a main channel input that survived the full soft recovery to a hard
// restart (respawn-pane). Driven by the pure decideStuckInputRestart; this
// wrapper owns the I/O + counters. Called once per monitor tick right after the
// main stuck-input recovery.
async function maybeRestartWedgedMainChannel(state: StuckInputState): Promise<void> {
  const parked = state.parkedSig !== null
  // The STUCKFRAGMENT915 record keeps its own lifecycle, unchanged: it is
  // forgotten on every tick without a parked signature.
  onParkedState(MAIN_CHANNELS_SESSION, parked)
  // A cleared input box ends the spell -> reset the escalation counter so the
  // next genuine wedge starts fresh (and a successful restart is not penalised).
  // "Cleared" needs evidence: parkedSig is also null for a busy pane and for an
  // unreadable capture, and neither proves the box emptied. The evidence is the
  // readiness rule (see mainInputBoxProvenEmpty), so a dim placeholder is not text.
  const plain = parked ? null : capturePane(MAIN_CHANNELS_SESSION)
  const dimStripped = plain != null && detectPaneState(plain) === 'typing' ? captureParkedInputView(MAIN_CHANNELS_SESSION) : null
  // A non-parked tick whose capture failed (typically: no main session) skips
  // the pid read too: it would prove nothing, and its tmux error is not piped.
  const step = stuckLadder.observe({
    parked,
    boxProvenEmpty: mainInputBoxProvenEmpty(plain, dimStripped),
    claudePid: parked || plain != null ? getClaudePidForSession(MAIN_CHANNELS_SESSION) : null,
    now: Date.now(),
    lastSelfRespawnAt: monitorMainRespawnAt,
  })
  if (step.manualReplacement && step.prev.count > 0) {
    logger.info({ session: MAIN_CHANNELS_SESSION, from: step.prev.claudePid, to: step.next.claudePid, count: step.prev.count },
      'Main claude was replaced outside the monitor -- stuck-input restart ladder starts fresh')
  }
  if (step.sendResolved) {
    logger.info({ session: MAIN_CHANNELS_SESSION }, 'Stuck main channel input cleared -- closing the cap alert')
    sendAlert(`✅ A ${MAIN_CHANNELS_SESSION} bemenete felszabadult: a panel tétlen és a beviteli mező üres. A beragadt-bemenet riasztás lezárva.`)
  }
  if (!parked) return
  // Busy-guard: never hard-restart while the main pane is actively generating --
  // a parked <channel> block then is a busy session, not a wedge. See
  // applyStuckRestartBusyGuard. detectPaneState reads 'unknown' for an
  // unreadable pane and the guard fails-open on that, so a broken capture never
  // blocks a genuine recovery.
  const paneContent = capturePane(MAIN_CHANNELS_SESSION)
  const paneState = paneContent != null ? detectPaneState(paneContent) : null
  // Deadlock carve-out facts: read from the ghost-stripped parked view (same
  // view the soft recovery uses) so a dim autocomplete hint never counts.
  const parkedView = paneState === 'typing' ? captureParkedInputView(MAIN_CHANNELS_SESSION) : null
  const machineOrigin = resolveMachineOrigin(
    parkedView != null && parkedMachineOriginInput(parkedView),
    hasMachineFragmentLeft(MAIN_CHANNELS_SESSION),
  )
  // Same registry lookup recoverStuckInputForSession() already does for the
  // soft-recovery decision -- without it here, a scrolled parked fragment
  // that lost BOTH its recognisable prefix and every truncated-marker phrase
  // reads as no-remedy even when the registry proves it is a known, safe-to-
  // clear scheduled-task tick, and the busy-guard's deadlock carve-out
  // (machineOrigin && !softRemedy) then wrongly allows a hard restart on a
  // routine tick instead of deferring to it (measured 2026-08-25: two false
  // hard restarts of the main channel for exactly this shape of park).
  const recorded = parkedView != null ? getInjectedPrompt(MAIN_CHANNELS_SESSION) : null
  const recordedMatch = matchesInjectedPrompt(parkedView != null ? parkedInputText(parkedView) : null, recorded)
  const softRemedy = parkedView != null && parkedMainInputHasRemedy(parkedView, recordedMatch)
  const action = applyStuckRestartBusyGuard(paneState, decideStuckInputRestart(
    parked, state.attempts, MAIN_STUCK_THRESHOLDS.maxAttempts,
    Date.now(), lastStuckRestartAt, stuckLadder.count(),
    STUCK_RESTART_MIN_INTERVAL_MS, STUCK_RESTART_MAX_CONSECUTIVE,
  ), { machineOrigin, softRemedy })
  if (action === 'skip' && shouldDeferKeepaliveRespawn(paneState)) {
    logger.info(
      { paneState, attempts: state.attempts, machineOrigin, softRemedy },
      paneState === 'busy'
        ? 'Stuck-input restart deferred -- main pane is busy (working, not wedged)'
        : 'Stuck-input restart deferred -- parked input still recoverable or possibly a human draft',
    )
  }
  if (action === 'skip') return
  if (action === 'alert') {
    logger.error({ session: MAIN_CHANNELS_SESSION }, 'Stuck main channel input survived max restart escalations -- manual intervention needed')
    sendAlert(`⛔ A ${MAIN_CHANNELS_SESSION} bemenete beragadt, és ${STUCK_RESTART_MAX_CONSECUTIVE} automatikus respawn-pane sem szabadította ki. Kézi beavatkozás kell: indítsd újra a ${SERVICE_ID}-channels szolgáltatást.`)
    stuckLadder.noteCapAlert()
    return
  }
  logger.warn({ session: MAIN_CHANNELS_SESSION, attempts: state.attempts, restart: stuckLadder.count() + 1 }, 'Stuck main channel input survived soft recovery -- escalating to hard restart (respawn-pane)')
  const r = await hardRestartMarveenChannels()
  lastStuckRestartAt = Date.now()
  monitorMainRespawnAt = lastStuckRestartAt
  if (r.ok) {
    stuckLadder.noteRestart()
    // Reset the tracker so the fresh post-restart pane is re-evaluated cleanly.
    mainStuckInput = { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
  } else {
    logger.error({ session: MAIN_CHANNELS_SESSION, err: r.error }, 'Stuck-input hard restart failed')
  }
}

// --- Sub-agent overdue-guard (ALERT-ONLY level) ---
//
// The main channel gets a hard-restart backstop above (maybeRestartWedgedMainChannel)
// once its soft recovery is exhausted. A sub-agent's soft recovery
// (recoverStuckInputForSession, same MAIN_STUCK_THRESHOLDS, runs a few lines
// above this for every session in `targets`) has NO further escalation today:
// if it exhausts and the input is still parked, the session sits silently
// wedged until the owner or a heartbeat happens to notice. This closes that
// gap with an ALERT ONLY -- deliberately NOT an automatic respawn-pane: a
// sub-agent restart has no session-resume/history
// path back to its in-progress delegated task the way the main channel's
// conversational UI does, so an unattended auto-restart there risks quietly
// discarding real work. The alert gives a human (or a future, explicitly
// approved level-2 change) the chance to decide per incident.
export const SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS = 15 * 60 * 1000
// Parked text waiting behind a live turn is not alerted -- until the wait
// passes this cap. The same 30 minutes the message router gives a busy target
// before it escalates (BUSY_STUCK_ESCALATE_MS).
export const SUBAGENT_OVERDUE_BUSY_CAP_MS = 30 * 60 * 1000
const subAgentOverdueAlertedAt: Map<string, number> = new Map()

/**
 * Pure decision: should a sub-agent's exhausted-soft-recovery wedge fire a
 * fresh overdue-guard alert right now? Exported for unit testing (mirrors
 * the pane-state.ts decideStuckInputRestart split: a pure decision function
 * plus a thin impure wrapper below that owns the Map + sendAlert I/O).
 *
 * @param state       Current StuckInputState for the session.
 * @param maxAttempts Soft-recovery attempt cap (MAIN_STUCK_THRESHOLDS.maxAttempts).
 * @param lastAlertedAt Epoch ms of the last alert for this session, or 0 if never.
 * @param nowMs       Current time (injected so tests don't depend on the clock).
 * @param minIntervalMs Minimum gap between alerts for the same session.
 * @param turnInFlight  The pane is working (paneTurnInFlight): suppress unless the wait passed busyCapMs.
 * @param busyCapMs     How long parked text may wait behind a live turn before it is alerted anyway.
 */
export function shouldAlertStuckSubAgent(
  state: StuckInputState, maxAttempts: number, lastAlertedAt: number, nowMs: number, minIntervalMs: number,
  turnInFlight = false, busyCapMs = SUBAGENT_OVERDUE_BUSY_CAP_MS,
): boolean {
  if (state.parkedSig === null) return false
  if (nowMs - lastAlertedAt < minIntervalMs) return false
  // Parked behind a live turn: waiting, not wedged -- the budget is not even
  // being spent (decideStuckInputRecovery holds). Only a wait past the cap is
  // worth a human's attention: a turn that long, or a frozen tool call, which
  // no sub-agent watchdog covers.
  if (turnInFlight) return state.firstSeenAt !== null && nowMs - state.firstSeenAt >= busyCapMs
  return state.attempts >= maxAttempts
}

/**
 * The overdue-guard alert text. Pure, exported for unit testing.
 *
 * It states what is known -- how long the text has been parked, and whether
 * the agent is working -- not a count of "automatic attempts": a spell whose
 * every tick was a 'hold' spends its budget without a single keystroke
 * (measured 2026-09-10/11 on agent-cortex-router: 59 of 63 alerts followed
 * four holds). It sends the reader to LOOK first, and names the managed
 * restart rather than `tmux respawn-pane -k`, which discards the delegated
 * task in progress.
 */
export function subAgentOverdueAlertText(o: {
  label: string; session: string; agentName: string | null; parkedMs: number; turnInFlight: boolean
}): string {
  const minutes = Math.max(1, Math.round(o.parkedMs / 60_000))
  const look = `\`tmux attach -t ${o.session}\` (kilépés: Ctrl-b d)`
  const restart = o.agentName != null
    ? `a dashboardos újraindítás (\`POST /api/agents/${o.agentName}/restart\`)`
    : 'a dashboardos újraindítás'
  if (o.turnInFlight) {
    return `⚠️ A(z) ${o.label} bemenetén kb. ${minutes} perce vár egy üzenet, miközben az ügynök egyfolytában dolgozik: lehet egy nagyon hosszú feladat, vagy egy megakadt eszközhívás. Nézd meg: ${look}. Ha a spinner ideje nő, dolgozik, hagyd; ha áll, ${restart} a kíméletes út.`
  }
  return `⚠️ A(z) ${o.label} bemenetén kb. ${minutes} perce parkol egy be nem küldött üzenet, és az automatikus helyreállítás nem tudta beküldeni. Előbb nézd meg, dolgozik-e az ügynök: ${look}. Ha dolgozik, várj; ha tényleg áll, ${restart} a kíméletes út. A \`tmux respawn-pane -k\` kerülendő: eldobja a folyamatban lévő delegált feladatot.`
}

function maybeAlertStuckSubAgent(session: string, agentName: string | null, state: StuckInputState): void {
  const last = subAgentOverdueAlertedAt.get(session) ?? 0
  const now = Date.now()
  // Cheap checks first: an unparked or rate-limited session costs no capture.
  if (state.parkedSig === null || now - last < SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS) return
  // Read fresh at alert time, with the box-height-proof busy check (a tall
  // parked box hides the spinner from detectPaneState -- see paneTurnInFlight).
  const pane = capturePane(session)
  const turnInFlight = pane != null && paneTurnInFlight(pane)
  if (!shouldAlertStuckSubAgent(state, MAIN_STUCK_THRESHOLDS.maxAttempts, last, now, SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS, turnInFlight)) return
  subAgentOverdueAlertedAt.set(session, now)
  const parkedMs = state.firstSeenAt !== null ? now - state.firstSeenAt : 0
  logger.error(
    { session, agentName, attempts: state.attempts, turnInFlight, parkedMs },
    turnInFlight
      ? 'Sub-agent input parked behind a live turn past the busy cap -- overdue-guard alert (no auto-restart)'
      : 'Sub-agent stuck input survived soft recovery -- overdue-guard alert (no auto-restart)',
  )
  sendAlert(subAgentOverdueAlertText({ label: agentName ?? session, session, agentName, parkedMs, turnInFlight }))
}

// --- Keep-alive staleness watchdog (deafness safety net, decision #3) ---
//
// The keep-alive (a scheduled edit_message round-trip from the channels
// session) touches store/.channel-keepalive on every success. If that file
// goes stale while the session is otherwise process-alive, the MCP stdio pipe
// is likely wedged -> respawn the pane.
//
// LIMITATION (documented on purpose): this staleness net does NOT catch a clean
// inbound-ONLY deafness, where outbound edit_message still succeeds and keeps the
// file fresh while server->claude notifications are dropped. The keep-alive
// PREVENTS that case (warm pipe); the ACTIVE detector for it now ships as
// src/web/inbound-probe.ts (2026-06-01) -- a userbot sends a marker the watchdog
// verifies in the transcript. This staleness path remains the coarse backstop.
const KEEPALIVE_FILE = join(PROJECT_ROOT, 'store', '.channel-keepalive')
const KEEPALIVE_STALE_MS = 18 * 60 * 1000 // ~3 missed 6-min cycles
const KEEPALIVE_RESPAWN_GRACE_MS = 15 * 60 * 1000 // let a respawned session re-establish the file
// DEAFNESS-MASK FIX: the liveness shortcut below skips the respawn whenever the
// bun poller process is alive, treating process-liveness as proof of health.
// But a live poller only proves the process runs -- NOT that the MCP stdio pipe
// still DELIVERS. A poller can keep pulling updates while the pipe to the
// session is deaf, so nothing is delivered for days and no watchdog acts. We
// still trust a live poller for a BOUNDED window (so a normal quiet idle gap is
// not respawned), but once the keepalive has been stale past this ceiling a
// live-but-non-delivering poller reads as deafness and we fall through to the
// staleness path (still busy-guarded). The ceiling is >2x KEEPALIVE_STALE_MS so
// it never re-introduces idle false-positives, while bounding a silent deafness
// to under an hour instead of days.
const KEEPALIVE_LIVENESS_TRUST_CEILING_MS = 45 * 60 * 1000
// POST-WAKE GRACE (KEEPALIVEWAKE1207): while the host sleeps, the keepalive
// producer (the launchd/systemd probe, every 180 s) is suspended along with
// everything else, so on wake the file is as old as the sleep. The monitor's
// own timer fires within a second of the wake -- usually a few-second macOS
// DarkWake that sleeps again before the probe gets its turn -- and read that
// age as deafness. Measured on a laptop install 2026-12-04..07: 32 of 33 main
// respawns fired within 1 s of a pmset wake, 89 of 90 logged with
// staleDueToSleep=true, each one dropping the owner's conversation (7-11 a
// day). So a stale keepalive that the sleep explains, with a live poller, gets
// this long AWAKE after the last wake for the probe to run before a respawn:
// three probe intervals plus slack. A genuine deafness that persists after
// the grace still respawns exactly as before.
const KEEPALIVE_POST_WAKE_GRACE_MS = 10 * 60 * 1000
let marveenLastKeepaliveRespawn = 0

// LOOP BREAKER (KEEPALIVELOOP923). Measured 2026-09-23: the keepalive producer
// (launchd probe) hung, the file stayed stale from ~01:34 with a LIVE poller,
// and this path respawned a healthy main session 28 times (02:19-13:32), each
// time losing the conversation and alerting the owner. A respawn cannot fix a
// dead PRODUCER. So: when the poller is alive and the file has NOT advanced
// since our previous keepalive respawn, count it as a useless respawn; after
// KEEPALIVE_USELESS_RESPAWN_LIMIT of them stop respawning, alert ONCE, and
// resume normal behaviour as soon as the file moves again. A dead poller is
// real deafness and is never held back by this breaker.
export const KEEPALIVE_USELESS_RESPAWN_LIMIT = 2
//
// ISSUE1891 (b): "advanced" is the PRODUCER's own stamp, never store/.channel-keepalive.
// The keepalive file has writers besides the producer: channels.sh touches it whenever
// it starts the session (including the fallback below when respawn-pane cannot find
// the pane) and refreshKeepaliveFromInbound() warms it from inbound traffic, so a
// breaker judged by that file can be released by an event that says nothing about the
// producer. The probe writes two stamps of its own:
//   - .channel-keepalive-produced, ONLY next to its keepalive touch: the breaker
//     counts and releases by this one. A run that starts and hangs (killed by the
//     probe's own KEEPALIVEHANG923 timeout) or ends early does not write it -- the
//     2026-09-23 shape still holds after two respawns (review of #1919).
//   - .channel-keepalive-probe, at the start of every run: used only to word the
//     alert, "the job does not run" vs "it runs but does not produce".
const KEEPALIVE_PRODUCER_STAMP = join(PROJECT_ROOT, 'store', '.channel-keepalive-produced')
const KEEPALIVE_RUN_STAMP = join(PROJECT_ROOT, 'store', '.channel-keepalive-probe')

export interface KeepaliveLoopState {
  uselessRespawns: number
  /** The produced stamp's mtime when we last respawned (null: no stamp then). */
  producerAtLastRespawn: number | null
  /** The run stamp's mtime when we last respawned -- only for the alert's wording. */
  runAtLastRespawn: number | null
  /** Whether a keepalive respawn has happened since the last release (a baseline exists). */
  respawned: boolean
  alerted: boolean
}
export const KEEPALIVE_LOOP_INITIAL: KeepaliveLoopState = { uselessRespawns: 0, producerAtLastRespawn: null, runAtLastRespawn: null, respawned: false, alerted: false }
let keepaliveLoop: KeepaliveLoopState = { ...KEEPALIVE_LOOP_INITIAL }

/** Pure: has the producer run since our last keepalive respawn? No respawn yet = nothing to judge = yes. */
export function keepaliveProducerAdvanced(state: KeepaliveLoopState, producerMtimeMs: number | null): boolean {
  if (!state.respawned) return true
  if (producerMtimeMs == null) return false
  return state.producerAtLastRespawn == null || producerMtimeMs > state.producerAtLastRespawn
}

/** Pure: a held breaker releases only when the producer stamp moved since the last respawn. */
export function releaseKeepaliveLoop(state: KeepaliveLoopState, producerMtimeMs: number | null): { state: KeepaliveLoopState; released: boolean } {
  if (!state.alerted || !keepaliveProducerAdvanced(state, producerMtimeMs)) return { state, released: false }
  return { state: { ...KEEPALIVE_LOOP_INITIAL }, released: true }
}

export type KeepaliveLoopDecision = 'respawn' | 'hold' | 'hold-and-alert'

/**
 * Pure: the breaker's verdict on a stale keepalive that would otherwise respawn.
 * A dead poller is real deafness and always respawns. With a live poller, a respawn
 * after which the producer stamp did not move counts as useless; after `limit` of them
 * hold, and alert once. On 'respawn' the returned state records the producer stamp
 * as the next baseline.
 */
export function decideKeepaliveLoop(
  state: KeepaliveLoopState,
  obs: { pollerAlive: boolean; producerMtimeMs: number | null; runMtimeMs?: number | null },
  limit: number = KEEPALIVE_USELESS_RESPAWN_LIMIT,
): { decision: KeepaliveLoopDecision; state: KeepaliveLoopState } {
  const atRespawn = (useless: number): KeepaliveLoopState => ({
    ...state, uselessRespawns: useless, producerAtLastRespawn: obs.producerMtimeMs,
    runAtLastRespawn: obs.runMtimeMs ?? null, respawned: true,
  })
  if (!obs.pollerAlive) return { decision: 'respawn', state: atRespawn(0) }
  const useless = keepaliveProducerAdvanced(state, obs.producerMtimeMs) ? 0 : state.uselessRespawns + 1
  if (useless < limit) return { decision: 'respawn', state: atRespawn(useless) }
  return {
    decision: state.alerted ? 'hold' : 'hold-and-alert',
    state: { ...state, uselessRespawns: useless, alerted: true },
  }
}

/**
 * Pure, for the hold alert's wording only: did the probe job RUN since our last
 * respawn (its run stamp moved), although it produced nothing? 'not-running' asks the
 * operator to start the job; 'not-producing' points at its log.
 */
export function keepaliveHoldReason(state: KeepaliveLoopState, runMtimeMs: number | null): 'not-running' | 'not-producing' {
  if (runMtimeMs == null) return 'not-running'
  return state.runAtLastRespawn == null || runMtimeMs > state.runAtLastRespawn ? 'not-producing' : 'not-running'
}

/**
 * The helper job that produces the keepalive, and the command that starts it, per
 * platform -- what the loop-breaker alert names. macOS: the launchd job
 * com.<SERVICE_ID>.channel-keepalive-probe, run from a terminal of the GUI login (the
 * only place gui/<uid> exists). Linux: the user timer <SERVICE_ID>-channel-keepalive-probe.timer.
 */
export function keepaliveProducerRemedy(platform: string, serviceId: string, uid: number, home: string): { job: string; command: string } {
  if (platform === 'darwin') {
    const label = `com.${serviceId}.channel-keepalive-probe`
    return {
      job: `${label} (launchd)`,
      command: `launchctl bootstrap gui/${uid} "${home}/Library/LaunchAgents/${label}.plist" 2>/dev/null; launchctl kickstart gui/${uid}/${label}`,
    }
  }
  const timer = `${serviceId}-channel-keepalive-probe.timer`
  return { job: `${timer} (systemd --user)`, command: `systemctl --user enable --now ${timer}` }
}

function readProducerStampMtime(): number | null {
  try { return statSync(KEEPALIVE_PRODUCER_STAMP).mtimeMs } catch { return null }
}

function readRunStampMtime(): number | null {
  try { return statSync(KEEPALIVE_RUN_STAMP).mtimeMs } catch { return null }
}

/**
 * Pure decision: should the keepalive respawn be deferred because the
 * main session pane is actively busy?
 *
 * Returns true (defer) for 'busy' | 'typing'.
 * Returns false (proceed) for 'idle' | 'unknown' | 'error' | null.
 *
 * Fail-OPEN on unknown/error/null: a wedged or unreadable pane must still
 * be recoverable. Never block a respawn because we couldn't read the pane.
 */
export function shouldDeferKeepaliveRespawn(
  paneState: PaneState | null
): boolean {
  return paneState === 'busy' || paneState === 'typing'
}

// Pure decision: respawn only when the file EXISTS but has gone stale (a file
// that was once fresh and stopped updating). A missing file means the keep-
// alive hasn't established a baseline yet (fresh boot) -- never respawn on
// absence, or we'd loop before the first keep-alive runs.
export function shouldRespawnForStaleKeepalive(opts: {
  keepaliveAgeMs: number | null
  stalenessThresholdMs: number
  msSinceLastRespawn: number | null
  respawnGraceMs: number
}): boolean {
  if (opts.keepaliveAgeMs == null) return false
  if (opts.msSinceLastRespawn != null && opts.msSinceLastRespawn < opts.respawnGraceMs) return false
  return opts.keepaliveAgeMs > opts.stalenessThresholdMs
}

// Pure decision (KEEPALIVEWAKE1207): hold the stale-keepalive respawn because
// the host has only just woken and the suspended producer has not had its
// turn yet. All three must hold: the poller is alive (a dead poller is a real
// outage, sleep or not), the staleness window contains a sleep, and the last
// wake is less than graceMs ago. An unknown wake time means no hold, i.e. the
// behaviour before this guard.
export function shouldHoldRespawnAfterWake(opts: {
  pollerAlive: boolean
  staleDueToSleep: boolean
  msSinceWake: number | null
  graceMs: number
}): boolean {
  if (!opts.pollerAlive || !opts.staleDueToSleep || opts.msSinceWake == null) return false
  return opts.msSinceWake >= 0 && opts.msSinceWake < opts.graceMs
}

// Pure decision (DEAFNESS-MASK FIX): when the keepalive is stale AND the bun
// poller is alive, should we TRUST process-liveness and skip the respawn? Only
// for a bounded window. A live poller proves the process runs, NOT that the MCP
// pipe still DELIVERS -- a deafness has a live poller and a dead pipe. So we
// trust liveness while the file is only freshly stale (a normal quiet idle gap),
// but once staleness crosses the ceiling the poller has delivered nothing for
// far longer than any idle gap, which reads as deafness -- stop trusting it and
// let the staleness path decide (its busy-guard still spares a working pane).
// keepaliveAgeMs == null means no keepalive baseline yet (fresh boot): trust
// liveness so we never respawn before the first keepalive is written.
export function shouldTrustLivePollerOverStaleness(opts: {
  keepaliveAgeMs: number | null
  trustCeilingMs: number
}): boolean {
  if (opts.keepaliveAgeMs == null) return true
  return opts.keepaliveAgeMs < opts.trustCeilingMs
}

// SOURCE FIX (2026-06-01): the staleness watchdog's only health signal was the
// scheduled edit_message round-trip, injected into the SAME busy channels
// session. When the session is busy carrying a real conversation, that prompt
// is skipped/stuck, so the keepalive file ages WHILE THE CHANNEL IS PERFECTLY
// ALIVE -- and the watchdog respawned the live conversation in an idle gap.
//
// Real inbound traffic is direct proof the server->claude pipe is alive (it is
// exactly that pipe which dies in a deafness). So the dashboard advances the
// keepalive file's mtime to the timestamp of the last ingested `<channel
// source=` block. Now an active conversation keeps the file warm -- precisely
// when it used to go stale -- while a genuinely silent/deaf session still ages
// out. Both watchdogs (this one + the systemd timer) key off the file mtime, so
// both benefit. The scheduled edit_message round-trip stays as the IDLE-path
// keep-alive (no organic traffic); its busy-skip no longer causes false
// staleness because organic inbound covers the busy case.

// Pure decision: should the keepalive file be advanced to the last-inbound
// timestamp? Only when there IS a last inbound and it is newer than the file
// (never move the mtime backward; the scheduled keepalive may be more recent).
export function shouldRefreshKeepaliveFromInbound(
  lastInboundTs: number | null,
  keepaliveMtimeMs: number,
): boolean {
  return lastInboundTs != null && lastInboundTs > keepaliveMtimeMs
}

// Side-effecting: advance store/.channel-keepalive's mtime to the last ingested
// inbound message time, so live conversation proves the pipe healthy. Best
// effort; never throws into the monitor tick.
function refreshKeepaliveFromInbound(): void {
  try {
    const lastInboundTs = readLastIngestionTimestampAcross(mainTranscriptDirs())
    let mtimeMs = 0
    try { mtimeMs = statSync(KEEPALIVE_FILE).mtimeMs } catch { /* missing -> 0 */ }
    if (!shouldRefreshKeepaliveFromInbound(lastInboundTs, mtimeMs)) return
    if (!existsSync(KEEPALIVE_FILE)) {
      writeFileSync(KEEPALIVE_FILE, String(Math.floor((lastInboundTs as number) / 1000)))
    }
    const when = new Date(lastInboundTs as number)
    utimesSync(KEEPALIVE_FILE, when, when)
  } catch (err) {
    logger.debug({ err }, 'refreshKeepaliveFromInbound failed (non-fatal)')
  }
}

async function checkMainKeepaliveStaleness(): Promise<void> {
  // SAFETY NET first: let any fresh inbound traffic warm the file before we
  // judge staleness, so a busy-but-alive session is never seen as stale-deaf.
  refreshKeepaliveFromInbound()

  // ISSUE1891 (b): a held loop breaker releases when -- and only when -- the
  // PRODUCER ran again (its own stamp moved). Checked before the liveness
  // shortcut below, so the release is seen on the first tick after the probe
  // is back, not only on the next stale one. Said once, like the hold.
  const producerMtimeMs = readProducerStampMtime()
  const rel = releaseKeepaliveLoop(keepaliveLoop, producerMtimeMs)
  keepaliveLoop = rel.state
  if (rel.released) {
    logger.info('Keepalive producer produced again -- loop breaker released')
    sendAlert(`✅ A keep-alive jelző (szonda) újra termel, a fő channel figyelője visszaállt a normál működésre.`)
  }

  // GROUND-TRUTH SHORTCUT (2026-06-01 21:18 incident): if the channel
  // plugin's bun poller is ALIVE under Marveen's claude pid, the channel
  // is healthy by definition -- Telegram traffic CAN reach us. A stale
  // keepalive file with a live poller is just a quiet conversation, NOT
  // deafness. Respawning here would kill the session for nothing (Szabi
  // got "channel keep-alive 18 perce nem frissült" alerts every 30 min
  // during idle periods, each one losing the running --continue context).
  // The bun-child check is the same liveness signal channel-plugin-unlock
  // already uses; reuse it here so the two paths agree on "alive".
  let pollerAlive = false
  try {
    const claudePid = getClaudePidForSession(MAIN_CHANNELS_SESSION)
    if (claudePid != null) {
      const provider = getProvider(getMainAgentProvider())
      if (hasChannelPluginAlive(claudePid, provider.type)) {
        pollerAlive = true
        // A live poller is trusted only while the keepalive is freshly stale.
        // Past KEEPALIVE_LIVENESS_TRUST_CEILING_MS a live-but-non-delivering
        // poller reads as deafness, so we do NOT skip -- we fall through to the
        // staleness path (busy-guarded) instead of staying silent for days.
        let livenessAgeMs: number | null = null
        try { livenessAgeMs = Date.now() - statSync(KEEPALIVE_FILE).mtimeMs } catch { livenessAgeMs = null }
        if (shouldTrustLivePollerOverStaleness({ keepaliveAgeMs: livenessAgeMs, trustCeilingMs: KEEPALIVE_LIVENESS_TRUST_CEILING_MS })) {
          logger.debug({ claudePid, provider: provider.type, livenessAgeMs }, 'Keepalive stale but channel plugin is alive and within trust ceiling -- skipping respawn')
          return
        }
        logger.warn({ claudePid, provider: provider.type, livenessAgeMs }, 'Keepalive stale beyond liveness-trust ceiling despite a live poller -- treating as possible deafness, not skipping')
      }
    }
  } catch (err) {
    // Fail-open: if we couldn't probe liveness, fall through to the
    // existing staleness path so a genuinely dead session still recovers.
    logger.debug({ err }, 'Keepalive liveness shortcut probe failed, falling through')
  }

  let ageMs: number | null = null
  try {
    ageMs = Date.now() - statSync(KEEPALIVE_FILE).mtimeMs
  } catch {
    ageMs = null // file missing -> keep-alive not yet established
  }
  const now = Date.now()
  // B2 fix: cross-path grace — use the later of the two respawn timestamps so
  // an inbound-probe respawn also suppresses the keepalive path for the grace window.
  const msSinceLastRespawn = lastMainRespawnAt() ? now - lastMainRespawnAt() : null
  const respawn = shouldRespawnForStaleKeepalive({
    keepaliveAgeMs: ageMs,
    stalenessThresholdMs: KEEPALIVE_STALE_MS,
    msSinceLastRespawn,
    respawnGraceMs: KEEPALIVE_RESPAWN_GRACE_MS,
  })
  if (!respawn) return
  // KEEPALIVEWAKE1207: a sleep explains the age and the probe has not had its
  // turn since the wake -- wait for it instead of dropping the conversation.
  const staleDueToSleep = ageMs != null && systemSleptBetween(now - ageMs, now)
  const wakeAt = lastWakeAtMs()
  const msSinceWake = wakeAt != null ? now - wakeAt : null
  if (shouldHoldRespawnAfterWake({ pollerAlive, staleDueToSleep, msSinceWake, graceMs: KEEPALIVE_POST_WAKE_GRACE_MS })) {
    logger.info({ ageMs, msSinceWake }, 'Keepalive stale only because the host slept and the poller is alive -- holding the respawn for the post-wake grace (KEEPALIVEWAKE1207)')
    return
  }
  // Busy-guard: do not respawn a pane that is actively processing a turn.
  // capturePane returns null if the pane can't be read; detectPaneState
  // returns 'unknown' for null input — shouldDeferKeepaliveRespawn is
  // fail-open on unknown, so a broken capture never blocks recovery.
  const paneContent = capturePane(MAIN_CHANNELS_SESSION)
  const paneState = paneContent != null ? detectPaneState(paneContent) : null
  if (shouldDeferKeepaliveRespawn(paneState)) {
    logger.info({ paneState }, 'Keepalive stale but pane is busy -- deferring respawn')
    return
  }
  const ageMin = Math.round((ageMs ?? 0) / 60000)
  // ISSUE1891 (b): the producer's stamp, NOT the keepalive mtime, judges a respawn.
  const runMtimeMs = readRunStampMtime()
  const holdReason = keepaliveHoldReason(keepaliveLoop, runMtimeMs)
  const loop = decideKeepaliveLoop(keepaliveLoop, { pollerAlive, producerMtimeMs, runMtimeMs })
  keepaliveLoop = loop.state
  if (loop.decision !== 'respawn') {
    if (loop.decision === 'hold-and-alert') {
      const fix = keepaliveProducerRemedy(process.platform, SERVICE_ID, process.getuid ? process.getuid() : 0, homedir())
      logger.warn({ ageMs, uselessRespawns: loop.state.uselessRespawns, producerMtimeMs, runMtimeMs, holdReason }, 'Keepalive loop breaker: the keepalive producer did not produce since our respawns while the poller is alive -- holding further respawns (KEEPALIVELOOP923, ISSUE1891)')
      const head = `⚠️ A fő channel keep-alive ${ageMin} perce nem frissül, de a Telegram-poller él, és ${loop.state.uselessRespawns} újraindítás óta a jelző (szonda) nem frissítette. További újraindítást NEM csinálok (csak a beszélgetést vinné el). A jelző: ${fix.job}.`
      sendAlert(holdReason === 'not-running'
        ? `${head} A job nem fut. Indítsd el: ${fix.command} (macOS-en a GUI-bejelentkezés egy terminaljából). Ha a jelző újra termel, a figyelő magától visszaáll, és szólok.`
        : `${head} A job fut, de nem termel (elakad vagy nem találja a pollert). Nézd meg a naplóját: store/channel-keepalive-probe.log. Ha a jelző újra termel, a figyelő magától visszaáll, és szólok.`)
    }
    return
  }
  // SLEEP GUARD (2026-09-02, kanban 83b8c4c3): a keepalive that went stale
  // because the machine was asleep is not deafness -- every writer of that
  // file was suspended right along with the poller. The respawn below still
  // runs (harmless self-healing, it re-establishes the keepalive), but the
  // Telegram alert is suppressed: waking the machine should not ping the owner
  // about an "outage" they caused by closing the lid. The staleness window is
  // exactly [mtime, now], so a sleep gap overlapping it explains the age.
  // Genuine wedge-while-running has no sleep gap in that window and alerts
  // as before. The loop-breaker alert above is NOT gated: a respawn loop is a
  // real fault whatever the clock did.
  logger.warn({ ageMs, paneState, staleDueToSleep }, 'Channel keep-alive stale -- main session likely wedged/deaf, respawning via respawn-pane')
  if (!staleDueToSleep) {
    sendRoutineAlert('keepalive-respawn', `⚠️ A fő channel keep-alive ${ageMin} perce nem frissült -- respawn-pane a ${MAIN_CHANNELS_SESSION} session-on (a beszélgetés elveszik, memória marad).`)
  }
  if ((await respawnMarveenSessionFresh()).ok) {
    marveenLastKeepaliveRespawn = now
    monitorMainRespawnAt = Date.now()
    // Suppress the process-down handler during the respawn window (reuses the
    // existing hard-restart grace) so the two recovery paths don't collide.
    marveenLastHardRestart = now
  }
}

export function sendAlert(text: string, meta?: AlertMeta): void {
  notifyChannel(text, meta).catch(() => {})
}

// GAVEUPRELOAD1033: the give-up stage's last /reload-plugins, only into a main
// input box PROVEN empty (see the call site). Run inside the send lane.
function sendGaveUpReloadIfIdle(): 'sent' | 'not-idle' {
  const plain = capturePane(MAIN_CHANNELS_SESSION)
  const dimStripped = plain != null && detectPaneState(plain) === 'typing' ? captureParkedInputView(MAIN_CHANNELS_SESSION) : null
  if (!mainInputBoxProvenEmpty(plain, dimStripped)) return 'not-idle'
  execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), '/reload-plugins', 'Enter'], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
  return 'sent'
}

async function handleMarveenDown(): Promise<void> {
  const now = Date.now()
  const providerLabel = getMainAgentProvider()
  // Cold-start guard: defer the ENTIRE down cascade while a recent respawn
  // (from any recovery path -- keepalive fresh-respawn, stage-3 resume, stage-4
  // hard restart, or the external watchdog's file stamp) is still inside its
  // boot window. lastMainRespawnAt() folds all three timestamps together, so a
  // keepalive respawn that did NOT touch marveenLastHardRestart still suppresses
  // escalation. This is what stops the restart-on-restart stacking that caused
  // the 2026-06-01 480s outage (see MARVEEN_POST_RESPAWN_GRACE_MS).
  const lastRespawn = lastMainRespawnAt()
  if (lastRespawn && now - lastRespawn < MARVEEN_POST_RESPAWN_GRACE_MS) {
    return
  }
  if (!marveenDownState) {
    marveenDownState = { downSince: now, stage: 'soft', lastAlertAt: now, softAttempts: 0 }
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin down -- stage 1 (soft /mcp reconnect, silent)')
    // Diagnostic 409 probe (Telegram only). Fire-and-forget so the sync
    // check-loop is not blocked on a network call. Logs explicitly when the
    // upstream returns the orphan-poller's "terminated by other getUpdates
    // request" message, so dashboard.log carries hard evidence of the real
    // cause instead of leaving the operator to infer it from a pane scan.
    if (providerLabel === 'telegram' && !marveenDownState.conflictProbed) {
      marveenDownState.conflictProbed = true
      // Main-agent token lives at the HOME-default state dir
      // (~/.claude/channels/<provider>/.env), NOT under PROJECT_ROOT -- every
      // other main-agent channelStateDir() callsite omits the agentDir arg.
      // Passing PROJECT_ROOT here pointed at a nonexistent .env, so
      // readChannelToken returned null and this 409 conflict probe never ran
      // (the very evidence log that would have named the orphan-poller cause).
      const tokenPath = join(channelStateDir(providerLabel), '.env')
      const tok = readChannelToken(providerLabel, tokenPath)
      if (tok) {
        probeTelegramConflict(tok)
          .then(r => {
            if (r.conflicted) {
              logger.warn(
                { status: r.status, description: r.description },
                'Telegram getUpdates 409 Conflict confirmed -- orphan poller is contending for the bot token. Recovery will reap and respawn.',
              )
            } else if (r.status > 0) {
              logger.info(
                { status: r.status, description: r.description },
                'Telegram getUpdates returned non-409 status on diagnostic probe -- the down state has a different cause than orphan poller contention',
              )
            }
          })
          .catch(err => {
            logger.warn({ err }, 'Telegram conflict probe failed to complete')
          })
      }
    }
    // Before any reconnect/respawn: kill a THIEF poller contending for the
    // MAIN bot token. The 2026-07-18 "half-afternoon silence" was a
    // local-agent-mode claude (project settings auto-load the telegram plugin)
    // grabbing the default-state-dir token and 409-racing the live poller. The
    // existing recovery restarts the VICTIM, not the thief -- so remove the
    // thief here and the LIVE poller resumes getUpdates with no respawn. This
    // reaper is fail-safe: it spares the legit poller (its owning claude is the
    // channels pane leader) and does nothing when the session can't be resolved.
    if (providerLabel === 'telegram') {
      try {
        const killed = reapForeignMainPollers({ provider: 'telegram', mainSession: MAIN_CHANNELS_SESSION, tmuxPath: tmuxBin() })
        if (killed.length > 0) {
          logger.warn({ killed }, 'Marveen down: reaped foreign main-token poller(s) -- live poller should recover without respawn')
        }
      } catch (err) {
        logger.warn({ err }, 'foreign-main poller reap failed (continuing to soft reconnect)')
      }
    }
    if (softReconnectMarveen()) marveenDownState.softAttempts += 1
    return
  }
  if (marveenDownState.stage === 'soft') {
    if (marveenDownState.softAttempts < 3 && softReconnectMarveen()) {
      marveenDownState.softAttempts += 1
      marveenDownState.lastAlertAt = now
      return
    }
    marveenDownState.stage = 'save'
    marveenDownState.stageStartedAt = now
    marveenDownState.lastAlertAt = now
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin still down -- stage 2 (memory save)')
    await triggerMarveenMemorySave()
    return
  }
  if (marveenDownState.stage === 'save') {
    const saveStartedAt = marveenDownState.stageStartedAt ?? marveenDownState.downSince
    if (now - saveStartedAt < SAVE_WINDOW_MS) return
    marveenDownState.stage = 'resume'
    marveenDownState.stageStartedAt = now
    marveenDownState.lastAlertAt = now
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin still down -- stage 3 (session resume)')
    await resumeMarveenSession({ byMonitor: true })
    return
  }
  if (marveenDownState.stage === 'resume') {
    const resumeStartedAt = marveenDownState.stageStartedAt ?? marveenDownState.downSince
    if (now - resumeStartedAt < RESUME_GRACE_MS) return
    marveenDownState.stage = 'hard'
    marveenDownState.stageStartedAt = now
    marveenDownState.lastAlertAt = now
    logger.warn({ provider: providerLabel }, 'Marveen channel plugin still down -- stage 4 (hard restart)')
    const svcName = process.platform === 'linux' ? 'systemctl' : 'launchctl'
    const r = await hardRestartMarveenChannels()
    monitorMainRespawnAt = Date.now()
    if (!r.ok) logger.error({ provider: providerLabel, err: r.error }, 'Stage-4 hard restart failed')
    sendAlert(hardRestartStageAlertText(svcName, MAIN_CHANNELS_SESSION, r))
    return
  }
  if (marveenDownState.stage === 'hard') {
    marveenDownState.stage = 'gave_up'
    marveenDownState.lastAlertAt = now
    // GAVEUPRELOAD1033: the independent channel-watchdog that takes over after
    // tryReleaseOwnRespawnStamp below only respawns channels.sh -- it never
    // sends /reload-plugins, which is the one thing measured to actually bring
    // a confirmed-absent plugin back (RELOADPLUGINSABSENT1032 in
    // channel-plugin-unlock.ts). Without this, the plugin stayed dead for ~1.5h
    // of watchdog-only respawns until a human typed /reload-plugins by hand
    // (measured 2026-11-01 02:45-04:20). Fire one last fire-and-forget attempt
    // here, under the send lane so it can't splice into a live delivery; a
    // skipped or failed attempt must not block the give-up path below.
    //
    // The lane only excludes deliveries, not a draft parked in the input box:
    // typed into a non-empty box, the command would be appended to the draft
    // and Enter would submit both. So, inside the lane, the box must be PROVEN
    // empty first (the same readiness rule the stuck-input ladder uses, and
    // what channels.sh's probe_pane_input_state == idle checks); anything else
    // (parked text, busy, unreadable) skips the attempt.
    try {
      const res = await withSessionSendLock(MAIN_CHANNELS_SESSION, null, 'recover', async () => sendGaveUpReloadIfIdle())
      if (res.ran && res.value === 'sent') {
        logger.warn({ provider: providerLabel }, 'channel-monitor: giving-up stage sent one last /reload-plugins attempt before releasing respawn grace (GAVEUPRELOAD1033)')
      } else if (res.ran) {
        logger.info({ provider: providerLabel }, 'channel-monitor: giving-up stage skipped the last /reload-plugins attempt, input box not proven empty (GAVEUPRELOAD1033)')
      } else {
        logger.info({ provider: providerLabel }, 'channel-monitor: giving-up stage skipped the last /reload-plugins attempt, send lane busy (GAVEUPRELOAD1033)')
      }
    } catch (err) {
      logger.warn({ site: 'channel-monitor.gaveUpReloadPlugins', err, session: MAIN_CHANNELS_SESSION, tmux: tmuxStderr(err), provider: providerLabel }, 'channel-monitor: giving-up stage failed to send /reload-plugins (GAVEUPRELOAD1033)')
    }
    logger.error({ provider: providerLabel }, 'Marveen channel plugin still down after hard restart -- giving up auto-recovery')
    const serviceCmd = process.platform === 'linux'
      ? `\`systemctl --user status ${SERVICE_ID}-channels\``
      : `\`launchctl list | grep ${SERVICE_ID}\``
    // Issue #189: a plain `tmux attach -t ...` may itself fail with "Permission
    // denied" when the operator is running it from another tmux session. Prefix
    // with `unset TMUX` so the hint works in both nested and non-nested cases.
    sendAlert(`🚨 Hard restart SEM segített. Kézzel kell megnézni: \`unset TMUX && tmux attach -t ${MAIN_CHANNELS_SESSION}\` és ${serviceCmd}.`)
    // Hand the channel to the independent backstops instead of holding them off
    // with the stamp of a hard restart that did not work -- our own stamp only,
    // and only after its settle time (retried on later gave_up ticks).
    tryReleaseOwnRespawnStamp(now)
    return
  }
  if (marveenDownState.stage === 'gave_up') tryReleaseOwnRespawnStamp(now)
  if (now - marveenDownState.lastAlertAt > PLUGIN_ALERT_DEDUP_MS) {
    marveenDownState.lastAlertAt = now
    sendAlert(`🚨 ${BOT_NAME} ${providerLabel} plugin még mindig halott. Nézd meg kézzel.`)
  }
}

// BOOTSTAGGER1007 (b): the co-listen plugins of the main session (see
// main-colisten-health.ts). One state per provider, for the dashboard's life.
const colistenState = new Map<ChannelProviderType, ColistenState>()
const ALL_PROVIDER_TYPES: ChannelProviderType[] = ['telegram', 'slack', 'discord', 'googlechat', 'teams']

// Called on every sweep where the main session's PRIMARY plugin is alive (a
// dead primary is the down-cascade's job, and a restart from here would race it).
async function checkMainColistenChannels(claudePid: number): Promise<void> {
  const primary = getMainAgentProvider()
  const extras = colistenProviders(primary, readExtraChannelPluginIds(), ALL_PROVIDER_TYPES.map((t) => getProvider(t)))
  if (extras.length === 0) return
  await runColistenCheck({
    primary,
    extras,
    // strictTree: only a plugin inside the MAIN claude's tree counts. The
    // default probe falls back to "any Slack poller on the host", and every
    // Slack sub-agent runs one (#1762 review).
    probe: (p) => probeChannelPluginLiveness(claudePid, p, undefined, { strictTree: true }),
    now: Date.now(),
    lastRespawnAt: lastMainRespawnAt(),
    respawnGraceMs: MARVEEN_POST_RESPAWN_GRACE_MS,
    state: colistenState,
    alert: sendAlert,
    log: (level, fields, msg) => logger[level](fields, msg),
    restart: () => resumeMarveenSession(),
    botName: BOT_NAME,
  })
}

// SLACKNOTIFYGROMZO1218: a Gromzo channel beside the primary decides the owner relay as the primary one does.
// SLACKNOTIFYON1228: measured on its own, not in the co-listen check above: gromzo is not a co-listen provider there,
// and the verdict is needed while the primary is down or unconfigured too. A verdict only, never a restart. An id
// readExtraChannelPluginIds leaves out (not listed, or the gateway's socket is not usable) is a channel that is down.
async function noteMainGromzoBesidePrimary(claudePid: number, snapshot?: string): Promise<void> {
  try {
    const l = readExtraChannelPluginIds().includes(MAIN_GROMZO_PLUGIN_ID)
      ? await probeChannelPluginLivenessAsync(claudePid, 'gromzo', undefined, { strictTree: true }, snapshot)
      : 'down'
    await noteGromzoColistenLiveness(l)
  } catch (err) {
    logger.warn({ err }, 'gromzo liveness beside the primary could not be applied (NOTIFY_GROMZO route)')
  }
}

function handleMarveenUp(): void {
  marveenSuspectFirstSeen = null
  ownHardRestartStamp = null // recovered: the stamp is no longer ours to release
  const report = decideMarveenRecoveryReport(marveenDownState, marveenRecreatedOutage, Date.now())
  if (report) {
    const downedFor = report.downedForSec
    const stage = report.stage
    const providerLabel = getMainAgentProvider()
    logger.info({ stage, downedFor, provider: providerLabel }, 'Marveen channel plugin recovered')
    // Owner transparency (2026-07-30, "reggeli leallas"): a resume-stage
    // recovery means the main session was actually respawned -- the owner's
    // in-flight messages may have been dropped, so it must not be silent. Short
    // soft/save blips stay quiet, but a LONG outage is reported even when the
    // fix itself was soft: messages sent into that window went unanswered.
    // A recreate of the vanished session (stage 'recreated') counts as
    // disruptive too; decideMarveenRecoveryReport owns the rule.
    if (report.notify) {
      sendAlert(
        `✅ ${BOT_NAME} ${providerLabel} kapcsolat helyreállt (${downedFor}s kiesés, ${stage} szint). ` +
        `Ha a kiesés alatt írtál és nem jött válasz, mindjárt pótolom.`,
      )
    }
    marveenDownState = null
    marveenRecreatedOutage = null
  }
}

function shouldEscalateMarveenDown(): boolean {
  const now = Date.now()
  if (marveenSuspectFirstSeen === null) {
    marveenSuspectFirstSeen = now
    return false
  }
  return now - marveenSuspectFirstSeen >= MARVEEN_DOWN_CONFIRM_MS
}

export function startChannelPluginMonitor(): NodeJS.Timeout | null {
  // Respawn/keep-alive is production-only. On any non-production host (e.g. a
  // local dev checkout) we never respawn the main agent or auto-restart
  // sub-agents -- otherwise two machines would fight over the same bot tokens.
  // Applies to ALL agents because the whole monitor loop is skipped here.
  if (!RESPAWN_ENABLED) {
    logger.info({ host: hostname() }, 'Channel plugin monitor disabled (respawn is production-only)')
    return null
  }
  // FABLEFALL1 boot pass: stamp the main/worker shared config roots that the
  // per-agent spawn path never reaches, so an already-running unstamped install
  // heals on the next dashboard boot instead of never.
  try { stampFableOverageConsentSharedRoots() } catch { /* backstop handlers remain */ }

  // Sleep/wake detection for the keepalive-staleness alert suppression
  // (idempotent; the schedule runner starts it too, whichever runs first wins).
  startSleepWakeDetector()

  const mainProvider = getMainAgentProvider()

  let checkRunning = false
  // MODALOROSHATOKOR922: tick-trace state. Counts skipped ticks and menu passes
  // so a silent menu pass is measurable (see src/web/monitor-trace.ts -- the
  // trace does NOT fix the silence, it makes its cause readable from the log).
  let skipTrace: SkipTraceState = { consecutive: 0 }
  let ticksSkippedSinceTrace = 0
  let menuPassesSinceTrace = 0
  let menuTraceLastAt: number | null = null
  async function check() {
    // Re-entrancy guard: check() now awaits the tmux-driving sends (async), and
    // setInterval fires on a fixed cadence regardless of whether the prior tick
    // resolved. Skip a tick that lands while the previous one is still in flight
    // so two overlapping sweeps never double-act on the same session (e.g. two
    // stacked restarts / duplicate re-injects). State advances each tick, so a
    // skipped tick is picked up by the next one.
    if (checkRunning) {
      const skip = decideSkipTrace(skipTrace)
      skipTrace = skip.next
      ticksSkippedSinceTrace++
      if (skip.emit) {
        // INFO on purpose: a check() wedged behind a hung await would otherwise
        // skip every tick at DEBUG, and the monitor's silence would look exactly
        // like "nothing to report" (measured 2026-09-22, MODALOROSHATOKOR922).
        logger.info({ consecutiveSkips: skipTrace.consecutive }, 'channel-monitor: previous check still running -- consecutive ticks skipped')
      } else {
        logger.debug('channel-monitor: previous check still running, skipping this tick')
      }
      return
    }
    // ASYNCHARDRESTART1205: a main respawn started outside this sweep (a route, the
    // context guard, the inbound probe, the post-resume guard) is in flight. The
    // synchronous restart froze the loop, so no sweep ever saw the session halfway
    // (unloaded, its pane gone, channels.sh not yet started) and acted on it. Skip
    // this tick instead; the next one sees the settled session. A restart this
    // sweep started itself is awaited inside it, so the guard above covers that one.
    if (mainRespawnsInFlight > 0) {
      logger.info({ session: MAIN_CHANNELS_SESSION }, 'channel-monitor: main session respawn in progress -- skipping this tick (ASYNCHARDRESTART1205)')
      return
    }
    skipTrace = { consecutive: 0 }
    checkRunning = true
    try {
    // Restore persisted failure counts on first tick so a dashboard restart
    // does not reset the cap and restart agents that have already been given up on.
    ensureAgentRestartFailuresInitialized()

    // Surface main-session respawns performed by anyone but this process
    // (SOAKRESPAWN819) -- must run every sweep, not only when the plugin
    // probe reaches the main target, so an external churn is visible even
    // while the plugin is structurally down.
    checkExternalMainRespawn()

    type Target = { session: string; isMarveen: boolean; agentName?: string; provider: ChannelProviderType }
    const targets: Target[] = [{ session: MAIN_CHANNELS_SESSION, isMarveen: true, provider: mainProvider }]
    // One list-sessions for the whole per-agent read: every isAgentRunning()
    // below asks the identical read-only query, and withTmuxBatch answers all
    // of them from one memoized spawn while this (synchronous) loop runs. No
    // session state changes inside -- the loop only builds the target list.
    withTmuxBatch(() => {
      for (const a of listAgentNames()) {
        if (isAgentRunning(a) && agentHasChannel(a) && !codexTelegramChannel(a)) { // a Codex agent's bot is polled by the dashboard, not a Claude plugin
          targets.push({
            session: agentSessionName(a),
            isMarveen: false,
            agentName: a,
            provider: resolveAgentProvider(a),
          })
        }
      }
    })

    // Pane-level thinking-block error detection. Independent of channel
    // plugin liveness: a session can keep a live plugin yet be wedged on
    // the API error, every injected prompt yielding another 400. Detect
    // it via the pane state and alert (never auto-reset).
    for (const t of targets) {
      const pane = capturePane(t.session)
      const isError = pane != null && detectPaneState(pane) === 'error'
      const prev = paneErrorState.get(t.session) ?? { firstSeenAt: null, lastAlertAt: null, lastErrorAt: null }
      const decision = decidePaneErrorAlert(isError, prev, Date.now(), {
        confirmMs: PANE_ERROR_CONFIRM_MS,
        dedupMs: PANE_ERROR_DEDUP_MS,
        clearMs: PANE_ERROR_CLEAR_MS,
      })
      if (decision.next.firstSeenAt === null) {
        paneErrorState.delete(t.session)
      } else {
        paneErrorState.set(t.session, decision.next)
      }
      if (decision.alert) {
        const label = t.isMarveen ? BOT_NAME : (t.agentName ?? t.session)
        logger.error({ session: t.session, agent: label }, 'Agent wedged on thinking-block API error -- manual reset needed')
        sendAlert(`🚨 A(z) ${label} ágens elakadt egy thinking-block API hibában (a session-history korrupt, minden új prompt ugyanazt a 400-at adja). Kézi reset kell: állítsd le és indítsd újra, friss session indul. Részletek: tmux attach -t ${t.session}`)
      }
    }

    // Blocking-menu recovery (main + sub-agents). A session parked in an
    // interactive modal (/mcp manager, model/config picker, permission dialog)
    // is neither busy nor idle, so detectPaneState reads 'unknown' and the
    // scheduler/router silently skip it -- the session goes deaf with nothing
    // alerting (observed: main session sat in /mcp ~6h). A single Escape pops
    // the modal back to the prompt without touching the conversation, so unlike
    // the thinking-block error this is safe to auto-recover. Same debounce
    // machine as the error pass (alert == "recover now") so a one-tick frame
    // never fires and the Escape is not re-sent every tick.
    let menuTargetsWalked = 0
    let menuTargetsInMenu = 0
    let menuTargetsFirstRun = 0
    // A worksourceChannel agent WITHOUT a chat channel is not in `targets` (no
    // plugin to probe), yet every one of its launches parks on the
    // development-channels warning. The post-spawn watch in
    // scheduleIdentitySetup answers it -- but that is a timer inside the
    // process that spawned the agent. Measured on a live install: the
    // dashboard was restarted by its service manager 5.7s after the context
    // guard restarted such an agent, the timer died with it, and nothing in
    // the successor ever looked at that pane again; it sat on the dialog ~10 minutes until a
    // human pressed Enter. So these agents join THIS pass, gate-only: they get
    // the first-run answers (the same answerFirstRunGates) and NEVER the
    // generic Escape below -- on that dialog Escape quits the TUI.
    const menuTargets: Array<{ session: string; isMarveen: boolean; agentName?: string; gateOnly?: boolean }> = [...targets]
    // Same dedupe as the targets loop above: this second per-agent
    // isAgentRunning() pass reads the identical query, answered once.
    withTmuxBatch(() => {
      for (const a of listAgentNames()) {
        if (agentHasChannel(a) || !readAgentWorksourceChannel(a) || readAgentRemoteHost(a) || !isAgentRunning(a)) continue
        menuTargets.push({ session: agentSessionName(a), isMarveen: false, agentName: a, gateOnly: true })
      }
    })
    for (const t of menuTargets) {
      // UNLOCKASYNCSLEEP1218: the plugin unlock opens /mcp on purpose and types
      // into it over ~10 s without blocking the event loop. Neither count that
      // menu as a sighting nor Escape it: skip the session, keeping its spell
      // state as it was, until the sequence is done.
      if (isUnlockSequenceInFlight(t.session)) continue
      const pane = capturePane(t.session)
      menuTargetsWalked++
      // First-run gates (fresh-install folder-trust / bypass acceptance /
      // login picker) are detected SEPARATELY from generic blocking menus,
      // because the recovery differs: Escape on the trust/bypass dialogs
      // selects "No, exit" and QUITS the TUI -- the session respawns straight
      // back into the same dialog (respawn loop), which is the fresh-install
      // "scheduled tasks pile up" incident (Oligo2000 VPS, 2026-07-22). These
      // panes get the channels.sh-style dialog answers instead; only the
      // login picker is alert-only (nobody can log in on the operator's behalf).
      const firstRunGate = pane != null ? detectsFirstRunGate(pane) : null
      const inMenu = firstRunGate != null || (!t.gateOnly && pane != null && detectsBlockingMenu(pane))
      if (firstRunGate != null) menuTargetsFirstRun++
      if (inMenu) menuTargetsInMenu++
      const prev = paneMenuState.get(t.session) ?? { firstSeenAt: null, lastAlertAt: null, lastErrorAt: null }
      const decision = decidePaneErrorAlert(inMenu, prev, Date.now(), {
        confirmMs: MENU_RECOVER_CONFIRM_MS,
        dedupMs: MENU_RECOVER_DEDUP_MS,
        clearMs: MENU_RECOVER_CLEAR_MS,
      })
      if (decision.next.firstSeenAt === null) {
        paneMenuState.delete(t.session)
        permPromptState.delete(t.session)
        // PERMFLOOD1012: the spell is over, so a later prompt is a new question.
        clearPermissionPromptAlert(t.session)
      } else {
        paneMenuState.set(t.session, decision.next)
      }
      if (decision.alert) {
        const label = t.isMarveen ? BOT_NAME : (t.agentName ?? t.session)
        if (firstRunGate === 'login') {
          logger.warn({ session: t.session, agent: label }, 'Session parked on the Claude Code login picker -- operator login needed, alerting (no keystrokes sent)')
          sendAlert(`🔑 A(z) ${label} agentnek Claude-belépés kell (első indítás, "Select login method" képernyő). Lépj be: tmux attach -t ${t.session}, majd válaszd ki a belépési módot. Addig az ütemezett feladatai és üzenetei várakoznak, belépés után maguktól kézbesítődnek.`)
        } else if (firstRunGate) {
          logger.warn({ session: t.session, agent: label, gate: firstRunGate }, 'Session parked on a Claude Code first-run dialog -- answering the dialog chain')
          const res = await answerFirstRunGates(t.session)
          if (res === 'login') {
            sendAlert(`🔑 A(z) ${label} agent első-indítási dialogjait továbbléptettem, de Claude-belépés kell ("Select login method"). Lépj be: tmux attach -t ${t.session}. Utána minden várakozó feladat magától kézbesítődik.`)
          } else if (res === 'blocked') {
            // TRUSTGATE901: the trust dialog rendered in a shape we do not
            // model, so NO keystroke was sent -- deliberately. Neither Enter
            // nor Escape is neutral on that panel (Escape is "No, exit", and
            // Enter confirms whatever is highlighted, which in 2.1.252 is the
            // exit). A human picks; we only say so, loudly.
            logger.warn({ session: t.session, agent: label, gate: firstRunGate }, 'first-run dialog in an unrecognised shape -- parked, NO keystrokes sent')
            if (firstRunGate === 'external-imports') {
              // EXTIMPORT1211: the agent's CLAUDE.md imports a file outside
              // its folder and the owner has not approved it (or not all of
              // it). Escape and Enter would both disable the import.
              sendAlert(`🛑 A(z) ${label} session a "Allow external CLAUDE.md file imports?" kérdésen parkol, és a kérdésben felsorolt fájlok között van olyan, amire nincs jóváhagyás (agent-config.json: approvedExternalImports), vagy a lista nem olvasható teljesen, ezért NEM nyomtam meg semmit. Az Escape és a kijelölt alapérték is kikapcsolja az importot. Válassz kézzel: tmux attach -t ${t.session}`)
            } else if (firstRunGate === 'dev-channels') {
              // Same rule, different panel. The highlighted
              // row was not "I am using this for local development", so Enter
              // would confirm something else -- and Escape quits the TUI.
              sendAlert(`🛑 A(z) ${label} session a "Loading development channels" figyelmeztetésen parkol, de a kijelölt sor nem az "I am using this for local development", ezért NEM nyomtam meg semmit (az Escape és az Exit is kilépteti). Válassz kézzel: tmux attach -t ${t.session}`)
            } else {
              sendAlert(`🛑 A(z) ${label} session a mappa-megbízhatósági dialóguson parkol, de a panel alakját nem ismerem fel, ezért NEM nyomtam meg semmit. Se az Enter, se az Escape nem semleges rajta (az Escape a "No, exit"). Válassz kézzel: tmux attach -t ${t.session}, majd a "Yes, I trust this folder" sort jelöld ki és Enter.`)
            }
          } else {
            sendRoutineAlert(`firstrun-gate:${label}`, `🧭 A(z) ${label} session a Claude Code első-indítási képernyőjén parkolt (${firstRunGate}); automatikusan továbbléptettem. A várakozó ütemezett feladatok a következő körben kézbesítődnek.`)
          }
        } else {
          // FABLEFALL1: the model usage-credit consent dialog is indistinguishable
          // from a stuck menu out here -- its footer says "Esc to cancel", so
          // detectsBlockingMenu matches it. But Escape on that dialog is recorded
          // as choice:"cancelled" and the CLI still continues on the FALLBACK
          // model (measured: 59 ms Escape->fallback-record at a customer; 5 events
          // and 514 silent Sonnet turns on this install). Probe for the dialog
          // first and answer it safely (option 1, keep the configured model);
          // only a genuine menu gets the blind Escape.
          const paneNow = capturePane(t.session)
          if (paneNow != null && detectsModelConsentDialog(paneNow)) {
            logger.warn({ session: t.session, agent: label }, 'Blocking "menu" is the model usage-credit consent dialog -- answering it safely instead of Escape')
            await dismissModelConsentDialogIfPresent(t.session)
            sendRoutineAlert(`model-consent:${label}`, `🎛️ A(z) ${label} session a modell-hozzájárulás dialóguson parkolt; az 1-es opcióval (a beállított modell megtartása) továbbléptettem. Modellváltás NEM történt.`)
          } else if (paneNow != null && detectsPermissionDialog(paneNow)) {
            // PERMDENY905: a tool-permission prompt also says "Esc to cancel",
            // so detectsBlockingMenu matches it -- but Escape there is NO, not a
            // dismiss. This monitor was therefore DENYING the agent's own
            // requests ~45s after they appeared, while the operator believed
            // they had approved them. Same rule as the unrecognised trust dialog
            // above: no keystroke is neutral, so send none and say so, loudly.
            // Card 68cb6715 + PERMFLOOD1012: this branch is reached once per dedup
            // window for as long as nobody answers. The main agent hears first
            // (an inter-agent message, Escape only); the owner hears at fixed
            // marks of the prompt's age (the first one, 15 min by default, is the
            // main agent's head start), and the message says what is asked. The
            // main agent's own prompt goes to the owner on the same marks. The
            // decision and both sends live in runPermissionPromptPass
            // (permission-prompt-alert.ts), where they are under test.
            const escalation = runPermissionPromptPass(label, t.session, paneNow, {
              captureWithHistory: capturePaneWithHistory,
              escalation: permPromptState,
              isMainAgent: t.isMarveen,
              messageMainAgent: (text) => { createAgentMessage('system', MAIN_AGENT_ID, text) },
              send: (text, meta) => sendAlert(text, meta),
            })
            logger.warn({ session: t.session, agent: label, escalation }, 'Blocking "menu" is a tool-permission prompt -- a human decides, NO keystrokes sent')
          } else {
            const onLimit = menuRecoveryOnUsageLimit(paneNow)
            if (onLimit === 'hold') {
              logger.info({ session: t.session, agent: label }, 'Blocking "menu" is the usage-limit banner -- the session resumes by itself, NO keystrokes sent')
            } else {
              logger.warn({ session: t.session, agent: label }, 'Session parked in a blocking interactive menu -- sending Escape to recover')
              try {
                execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(t.session), 'Escape'], { timeout: 5000 })
              } catch (err) {
                logger.warn({ err, session: t.session }, 'Menu-recovery Escape failed')
              }
              if (onLimit === 'quiet') {
                logger.info({ session: t.session, agent: label }, 'Menu-escape on a usage-limited session -- owner alert kept log-only')
              } else {
                sendRoutineAlert(`menu-escape:${label}`, `⌨️ A(z) ${label} session beragadt egy interaktív menübe (pl. /mcp) és nem dolgozott fel üzeneteket. Kiküldtem egy Escape-et, visszatérítettem a prompthoz. Ha ismétlődik: tmux attach -t ${t.session}`)
              }
            }
          }
        }
      }
    }
    // MODALOROSHATOKOR922: the menu pass reports that it RAN, rate-limited to
    // one INFO line per interval. Without this a pass that walks every target
    // and sees nothing is byte-identical in the log to a pass that never ran.
    // The line does not change what the pass does; it only makes its silence
    // measurable -- see src/web/monitor-trace.ts for the measured incident.
    menuPassesSinceTrace++
    {
      const traceNow = Date.now()
      if (decideMenuPassTrace(menuTraceLastAt, traceNow)) {
        logger.info({
          targets: menuTargetsWalked,
          inMenu: menuTargetsInMenu,
          firstRunGates: menuTargetsFirstRun,
          passesSinceLastTrace: menuPassesSinceTrace,
          ticksSkippedSinceLastTrace: ticksSkippedSinceTrace,
        }, 'channel-monitor: menu-pass trace')
        menuTraceLastAt = traceNow
        menuPassesSinceTrace = 0
        ticksSkippedSinceTrace = 0
      }
    }

    // Stuck channel-input recovery (main + sub-agents). Recover a channel
    // notification stranded at the ❯ prompt by getting it SUBMITTED. The entry
    // gate is ANY parked text (stuckInputSignature); what protects a human's
    // hand-typed draft is decideStuckInputAction, which since GH #717 makes no
    // move at all without positive machine origin. The older wording here
    // claimed the gate itself was origin-scoped, which it never was, and that
    // claim is how the Enter branch kept submitting operator drafts. Enter-first (faithful);
    // escalate to clear+re-inject only after MAIN_STUCK_ENTER_ATTEMPTS, and
    // only when the captured block looks COMPLETE -- a truncated capture stays
    // on Enter rather than risk a partial re-inject to the wrong chat_id.
    mainStuckInput = await recoverStuckInputForSession(MAIN_CHANNELS_SESSION, mainStuckInput, MAIN_STUCK_THRESHOLDS, false)
    // Reliable backstop: if the soft recovery is exhausted and the input is
    // STILL parked, the TUI is hard-wedged -- escalate to a respawn-pane (the
    // automated form of the manual `systemctl restart channels`). Rate-limited.
    await maybeRestartWedgedMainChannel(mainStuckInput)
    // Same recovery for every running sub-agent session: a parked channel
    // message wedges a sub-agent ("nem válaszol") exactly as it would the main
    // session. Per-session state lives in agentStuckInput; drop it once the
    // spell ends so the map never grows unbounded.
    for (const t of targets) {
      if (t.isMarveen) continue
      const prev = agentStuckInput.get(t.session) ?? { parkedSig: null, firstSeenAt: null, lastRecoverAt: null, attempts: 0 }
      const next = await recoverStuckInputForSession(t.session, prev, MAIN_STUCK_THRESHOLDS, true)
      if (next.parkedSig === null) {
        agentStuckInput.delete(t.session)
        subAgentOverdueAlertedAt.delete(t.session) // spell ended -> next wedge starts a fresh alert window
      } else {
        agentStuckInput.set(t.session, next)
        maybeAlertStuckSubAgent(t.session, t.agentName ?? null, next)
      }
    }

    // One ps snapshot for the whole liveness loop (null -> each probe takes its own).
    const sweepSnapshot = await takeProcSnapshotAsync()
    for (const t of targets) {
      const claudePid = await getClaudePidForSessionAsync(t.session)
      if (!claudePid) {
        if (!t.isMarveen && t.agentName) {
          const lastRestart = agentLastRestart.get(t.agentName)
          if (lastRestart && Date.now() - lastRestart < AGENT_RESTART_GRACE_MS) continue
        }
        if (t.isMarveen) {
          // GROMZONOPROVIDER1108 (Dani 73601): no claude, so no live Gromzo plugin either -> owner alerts are kept.
          // SLACKNOTIFYGROMZO1218: the same for a Gromzo channel beside the primary (it lives in that claude too).
          setGromzoMainLive(false)
          // The claude pid is gone. WHY decides recovery: a session that no
          // longer exists at all must be recreated from scratch (respawn-pane,
          // the only tool the down-cascade has on Linux, cannot resurrect a
          // vanished session); a session that still exists with a dead/wedged
          // claude is the down-cascade's job. Without this split a crashed,
          // self-updated or rebooted main session never returns on installs
          // with no supervising service, and every scheduled main-agent task
          // silently skips (scheduler !sessionExists branch).
          if (!mainChannelsSessionExists()) {
            // ASYNCHARDRESTART1205: a respawn that began after this sweep passed its entry check
            // can have the session down on purpose (the launchd reload's 2 s gap between unload and
            // load, before its channels.sh exists): starting channels.sh here would put a second
            // supervisor next to the one launchd is about to start. The next sweep decides.
            if (mainRespawnsInFlight === 0 && shouldEscalateMarveenDown() && createMainChannelsSession() === 'started') {
              // The cascade restarts from scratch on the new session, but an
              // outage that was already open stays open until the plugin is
              // seen alive, so the closing message still goes out with the
              // full duration.
              monitorMainRespawnAt = Date.now()
              marveenRecreatedOutage = carryOutageAcrossRecreate(marveenDownState, marveenRecreatedOutage)
              marveenDownState = null
              marveenSuspectFirstSeen = null
            }
          } else if (shouldEscalateMarveenDown()) {
            await handleMarveenDown()
          }
        }
        continue
      }
      // An 'alive' read from the shared snapshot is confirmed with a fresh ps when it would
      // close an open down spell (and reset its restart back-off): the poller may have died
      // after the snapshot was taken.
      const openDownSpell = t.isMarveen
        ? marveenSuspectFirstSeen !== null || marveenDownState !== null || marveenRecreatedOutage !== null
        : agentDownSince.has(t.session) || (t.agentName !== undefined && agentRestartFailures.has(t.agentName))
      // GROMZONOPROVIDER1108: a gromzo-pending main session runs WITHOUT its Gromzo channel on purpose (mxd's socket
      // not usable or the main agent not enrolled yet); channels.sh restarts it once it is ready. Not a dead plugin.
      if (t.isMarveen && t.provider === 'gromzo' && !mainGromzoPrimaryReady(readMainAgentIdRaw())) {
        logger.debug({ session: t.session }, 'Main session is gromzo-pending -- no Gromzo channel expected yet, no liveness action')
        setGromzoMainLive(false)
        continue
      }
      if (t.isMarveen && t.provider !== 'gromzo') await noteMainGromzoBesidePrimary(claudePid, sweepSnapshot ?? undefined)
      // CHANNELUNCONF1110: channels.sh launched the main session WITHOUT its primary channel (a token provider with no
      // token: store/.channel-unconfigured), and the rule still says so (a false marker alone does nothing, Dani K1).
      // An absent plugin is the expected state, not a dead one: no liveness action, no down ladder, nothing typed into
      // the session; channels.sh restarts it once the token is set. Said once per unconfigured spell.
      if (t.isMarveen && mainSessionRunsUnconfigured(t.provider)) {
        if (!mainUnconfiguredNoted) {
          mainUnconfiguredNoted = true
          logger.info({ session: t.session, provider: t.provider }, 'Main session runs without its channel: no token configured -- no liveness action until one is set')
        }
        continue
      }
      if (t.isMarveen) mainUnconfiguredNoted = false
      const liveness = await probeChannelPluginLivenessAsync(claudePid, t.provider, t.agentName, { confirmAlive: openDownSpell }, sweepSnapshot ?? undefined)
      if (liveness === 'unknown') {
        // The PROBE failed (ps timed out, state dir unreadable) -- that is not
        // evidence about the plugin. Leave every counter untouched (down-since,
        // failure budget, main escalation) and re-probe on the next sweep, so a
        // hiccup in our own monitoring can never hard-restart a healthy agent.
        logger.debug({ session: t.session, provider: t.provider }, 'Channel-plugin liveness unknown (probe failed) -- no action this sweep')
        continue
      }
      if (liveness === 'alive') {
        if (t.isMarveen) {
          handleMarveenUp()
          // GROMZONOPROVIDER1108 (Samu 73588, Dani 73601): the Gromzo plugin is alive in THIS session, so a relayed alert
          // reaches the owner now; the alerts kept while it was not go out. Ready alone is not enough (see notify.ts).
          if (t.provider === 'gromzo') {
            setGromzoMainLive(true)
            try { flushGromzoPendingOwnerAlerts() } catch (err) { logger.warn({ err }, 'gromzo pending alerts flush failed') }
          }
          // Process-alive does NOT prove the inbound MCP pipe is healthy (the
          // deafness blind spot). Cross-check the keep-alive freshness.
          await checkMainKeepaliveStaleness()
          // BOOTSTAGGER1007 (b): the primary is alive -- now the co-listen ones.
          await checkMainColistenChannels(claudePid)
        } else {
          if (agentDownSince.has(t.session)) {
            logger.info({ session: t.session, provider: t.provider }, 'Agent channel plugin recovered')
            recordChannelEvent({
              at: Date.now(),
              agent: t.agentName ?? t.session,
              provider: t.provider,
              event: 'recovered',
              detail: { downMs: Date.now() - (agentDownSince.get(t.session) ?? Date.now()) },
            })
            agentDownSince.delete(t.session)
          }
          // Healthy observation clears the exponential back-off so the next
          // down-spell starts again at the base grace.
          agentRestartFailures.delete(t.agentName!)
          clearPersistedAgentFailures(t.agentName!)
          // The re-alert clock belongs to the spell, not to the agent: a future
          // give-up must announce itself immediately rather than inheriting the
          // cadence of the last one.
          clearGiveUpAlertAt(t.agentName!)
          agentBusyDeferAlerted.delete(t.session)
          // Retire any stale absent verdict too, so a future down-spell starts
          // with the full restart budget rather than the absent-capped one.
          clearPluginAbsent(t.session)
        }
        continue
      }
      if (t.isMarveen) {
        // GROMZONOPROVIDER1108 (Dani 73601): no live Gromzo plugin -> an owner alert is kept, not relayed into it.
        if (t.provider === 'gromzo') setGromzoMainLive(false)
        if (shouldEscalateMarveenDown()) await handleMarveenDown()
      } else {
        if (!agentDownSince.has(t.session)) {
          agentDownSince.set(t.session, Date.now())
          // Countable record, once per spell: dashboard.log tells the story of
          // a drop, but its lines carry no date, so it cannot answer "how
          // often". See channel-event-log.
          recordChannelEvent({
            at: Date.now(),
            agent: t.agentName ?? t.session,
            provider: t.provider,
            event: 'down',
          })
          // First down observation of this spell: capture WHY before anything is
          // torn down. Without this the restart destroys the evidence and the
          // log can only say "down" -- which is exactly why the 10x/day churn
          // went undiagnosed. Once per spell, not per sweep.
          try {
            const evidence = collectPollerEvidence(t.provider, agentDir(t.agentName!), claudePid)
            logger.warn({ agent: t.agentName, provider: t.provider, claudePid, ...evidence },
              evidence.interpretation === 'in-tree'
                ? 'Plugin-down FORENSICS: a live poller IS in the claude tree -- the liveness probe is wrong, not the plugin'
                : evidence.interpretation === 'orphaned'
                  ? 'Plugin-down FORENSICS: a live poller exists but is OUTSIDE the claude tree (reparented / left over from a previous claude)'
                  : 'Plugin-down FORENSICS: no poller process alive for this channel dir -- the plugin really did exit')
          } catch (err) {
            logger.warn({ err, agent: t.agentName }, 'Plugin-down forensics failed (continuing)')
          }
        }
        // Awaited BEFORE the restart state below is read: the context guard calls
        // markAgentRestartPending() before its own stop, and a read taken before this
        // await could miss that mark and restart the agent a second time.
        const processAgeMs = await getProcessAgeMsAsync(claudePid)
        const lastRestart = agentLastRestart.get(t.agentName!)
        const failures = agentRestartFailures.get(t.agentName!) ?? 0
        // If the unlock probe confirmed the plugin ABSENT from /mcp (never
        // loaded), fresh-restarting cannot fix it -- cap the budget at one
        // attempt so we escalate to the operator instead of nuking the agent's
        // context 5x. A merely Failed/disabled plugin (still in the list) keeps
        // the full budget: a restart genuinely helps that case.
        const absentConfirmed = wasPluginConfirmedAbsent(t.session, PLUGIN_ABSENT_TTL_MS)
        const maxRestartAttempts = absentConfirmed
          ? PLUGIN_ABSENT_MAX_RESTART_ATTEMPTS
          : AGENT_MAX_RESTART_ATTEMPTS
        const msDown = Date.now() - (agentDownSince.get(t.session) ?? Date.now())
        // Busy-guard input: a pane that is generating must not be hard-restarted
        // out from under its own work. An unreadable pane reads 'unknown', which
        // is NOT busy -- we only defer on positive evidence of work in flight.
        const agentPane = capturePane(t.session)
        const agentPaneState = agentPane != null ? detectPaneState(agentPane) : null
        const agentBusy = shouldDeferKeepaliveRespawn(agentPaneState)
        const action = decideDownAgentAction({
          processAgeMs,
          msSinceLastRestart: lastRestart != null ? Date.now() - lastRestart : null,
          startupGraceMs: AGENT_STARTUP_GRACE_MS,
          restartGraceMs: AGENT_RESTART_GRACE_MS,
          consecutiveFailures: failures,
          maxRestartGraceMs: AGENT_MAX_RESTART_GRACE_MS,
          msDown,
          downConfirmMs: AGENT_DOWN_CONFIRM_MS,
          agentBusy,
          busyDeferMaxMs: AGENT_BUSY_DEFER_MAX_MS,
          msSinceGiveUpAlert: (() => {
            const at = loadGiveUpAlertAt(t.agentName!)
            return at != null ? Date.now() - at : null
          })(),
          giveUpRealertMs: GIVE_UP_REALERT_MS,
        }, maxRestartAttempts)
        if (action === 'alert-busy') {
          // The channel has been down past the deferral cap while the agent kept
          // working. Killing it would destroy live work; deferring further would
          // leave it deaf. Ask the operator once, then keep deferring.
          if (!agentBusyDeferAlerted.has(t.session)) {
            logger.error({ agent: t.agentName, provider: t.provider, msDown }, 'Agent channel plugin down past busy-defer cap -- agent still working, alerting operator instead of killing it')
            sendAlert(`⚠️ A(z) ${t.agentName} ágens ${t.provider} csatornája ${Math.round(msDown / 60000)} perce halott, de az ágens KÖZBEN DOLGOZIK. Nem indítom újra (a restart FRISS session -- elveszne a folyamatban lévő munkája). Döntsd el: várjuk meg amíg végez (akkor magától újraindul), vagy kézzel állítsd meg. Session: ${t.session}.`)
            agentBusyDeferAlerted.add(t.session)
          }
          continue
        }
        if (action === 'skip') {
          logger.debug({ agent: t.agentName, provider: t.provider, failures, msDown, agentBusy, paneState: agentPaneState },
            agentBusy
              ? 'Channel plugin down but agent is BUSY -- deferring restart until it goes idle (never kill work in flight)'
              : msDown < AGENT_DOWN_CONFIRM_MS
                ? 'Channel plugin reported down once -- awaiting confirmation on the next sweep before restarting'
                : 'Channel plugin probe reports down but agent is within startup/restart back-off -- deferring')
          continue
        }
        if (action === 'alert') {
          // The cap is reached: restarting is not bringing the plugin back, and
          // each restart costs the agent its whole session context. Stop the
          // loop and hand it to a human -- and keep saying so. The counter that
          // would end this spell is only cleared by a healthy observation, and
          // nothing restarts the plugin any more, so silence here lasts until
          // someone happens to look. Finy's did for five days.
          const isRepeat = failures > maxRestartAttempts
          const downSinceMs = agentDownSince.get(t.session)
          const spellHours = downSinceMs != null ? Math.round((Date.now() - downSinceMs) / 3600000) : null
          logger.error({ agent: t.agentName, provider: t.provider, failures, absentConfirmed, isRepeat, spellHours }, 'Agent channel plugin down after max restart attempts -- giving up, alerting operator')
          // The give-up ALERT repeats every GIVE_UP_REALERT_MS since #1215, but
          // the give-up EVENT is one per down-spell: recording it on every
          // re-alert cadence would inflate the very rate this log exists to
          // measure. First fire only; the healthy-sweep reset re-arms both.
          if (!isRepeat) {
            recordChannelEvent({
              at: Date.now(),
              agent: t.agentName ?? t.session,
              provider: t.provider,
              event: 'gave-up',
              detail: { failures, absentConfirmed },
            })
          }
          const stillPrefix = isRepeat
            ? `⛔ MÉG MINDIG: a(z) ${t.agentName} ágens ${t.provider} csatornája halott, és nem próbálom újraindítani. `
            : ''
          sendAlert(absentConfirmed
            ? `${stillPrefix}⛔ A(z) ${t.agentName} ágens ${t.provider} plugin-je BE SEM TÖLTŐDÖTT (absent a /mcp listából), a fresh-restart ezt nem javítja -- tovább nem próbálom (minden restart elveszi a session kontextusát). Kézi TISZTA újraindítás kell (üresen, más ágens indulásával nem átlapolva): ${t.session}.`
            : `${stillPrefix}⛔ A(z) ${t.agentName} ágens ${t.provider} csatornája ${AGENT_MAX_RESTART_ATTEMPTS} automatikus újraindítás után sem állt helyre. Tovább nem indítom újra (minden restart elveszi a session kontextusát). Kézi beavatkozás kell: nézd meg a ${t.session} session-t és a ${SERVICE_ID} csatorna-plugint.`)
          // Only the FIRST alert of a spell ticks the counter past the cap.
          // Later ones are the same standing fact repeated on a cadence, and
          // incrementing there would inflate a number the operator reads as
          // "restart attempts".
          if (failures === maxRestartAttempts) {
            agentRestartFailures.set(t.agentName!, failures + 1)
            savePersistedAgentFailures(t.agentName!, failures + 1)
          }
          saveGiveUpAlertAt(t.agentName!, Date.now())
          agentDownSince.delete(t.session)
          agentBusyDeferAlerted.delete(t.session)
          continue
        }
        const agentProvider = resolveAgentProvider(t.agentName!)
        const stateDir = channelStateDir(agentProvider, agentDir(t.agentName!))
        const agentToken = readChannelToken(agentProvider, join(stateDir, '.env'))
        if (!agentToken) {
          // A token-less agent (never paired a channel) trips the down-probe on
          // every sweep; the condition is permanent until an operator binds a
          // token, so warn once and drop the repeats to debug.
          if (!agentNoTokenWarned.has(t.agentName!)) {
            agentNoTokenWarned.add(t.agentName!)
            logger.warn({ agent: t.agentName, provider: agentProvider }, 'Agent has no channel token in state dir -- skipping restart to avoid token conflict (further occurrences logged at debug)')
          } else {
            logger.debug({ agent: t.agentName, provider: agentProvider }, 'Agent has no channel token in state dir -- skipping restart to avoid token conflict')
          }
          continue
        }
        agentNoTokenWarned.delete(t.agentName!)
        // Stagger: only one channel-down restart per CHANNEL_RESTART_STAGGER_MS
        // fleet-wide, so fresh sub-agent cold-boots serialise instead of racing.
        if (Date.now() - lastChannelAgentRestartAt < CHANNEL_RESTART_STAGGER_MS) {
          logger.debug({ agent: t.agentName }, 'Channel-down restart staggered -- deferring to avoid simultaneous cold-boot race')
          continue
        }
        // The channel-down restart is itself a stop -> (8s) -> start unit, so
        // it must hold the same in-flight slot every other supervisor honors:
        // without the claim, a context-guard rescue landing inside the 8s
        // settle window would interleave its own stop/start with this one --
        // the exact stomp the lock exists to prevent, through the one door the
        // original batch left open.
        if (!beginRestart(t.agentName!)) {
          logger.info({ agent: t.agentName }, 'Channel-down restart skipped -- a managed restart is already in flight')
          continue
        }
        logger.warn({ agent: t.agentName, provider: t.provider, failures }, 'Agent channel plugin down -- auto-restarting')
        recordChannelEvent({
          at: Date.now(),
          agent: t.agentName ?? t.session,
          provider: t.provider,
          event: 'restart',
          detail: { failures },
        })
        try {
          await stopAgentProcess(t.agentName!)
          // Settle before the fresh start. stopAgentProcess already reaps this
          // agent's channel orphans + waits 2s; add more so the shared plugin
          // cache (bun run --cwd <plugin>, .in_use markers) fully releases from
          // the torn-down claude before the new one loads the plugin. A too-short
          // gap is the suspected trigger for the plugin coming up ABSENT on a
          // rapid restart (2026-07-01 rocket/mantis loop). Fleet-wide staggering
          // (CHANNEL_RESTART_STAGGER_MS) means this extra block runs at most once
          // per 90s, so it does not stall the monitor's per-agent sweep.
          // Non-blocking (off the event loop); duration preserved exactly (#481
          // plugin-cache-release wait, added 2026-07-01 -- MUST stay 8s, never 2s).
          await delay(8000)
          lastChannelAgentRestartAt = Date.now()
          // FRESH (no --continue): on CC 2.1.193 a --continue resume does NOT load
          // the --channels plugin MCP server, so the agent comes up with no plugin
          // and no poller (verified: continue -> "Plugin not found" in /mcp; fresh
          // -> plugin loads + poller attaches). Context is dropped, memory persists.
          // startAgentProcess schedules the recovery brief itself for any
          // successful start (see agent-process): this path is not the only
          // door onto a new session, so the brief lives at the door rather
          // than at each caller.
          await startAgentProcess(t.agentName!, { fresh: true })
          agentLastRestart.set(t.agentName!, Date.now())
          agentDownSince.delete(t.session)
          agentBusyDeferAlerted.delete(t.session)
          // Count this restart as failed until a later sweep sees the plugin
          // alive (which resets the counter). Repeated failures back off the
          // next restart exponentially instead of churning every base-grace.
          // Persisted to disk so a dashboard restart does not reset the counter.
          agentRestartFailures.set(t.agentName!, failures + 1)
          savePersistedAgentFailures(t.agentName!, failures + 1)
        } catch (err) {
          logger.error({ err, agent: t.agentName }, 'Failed to auto-restart agent after channel plugin down')
        } finally {
          // A leaked slot silently disables every liveness auto-start for this
          // agent for the life of the process (see restart-lock.ts).
          endRestart(t.agentName!)
        }
      }
    }

    // Desired-state reconciliation: bring back agents the operator wants
    // running but whose tmux session vanished entirely (shared tmux server
    // killed by a channels-unit restart, or a machine reboot). The per-target
    // loop above only handles sessions that still exist with a dead plugin.
    // Staggered to avoid the simultaneous-start race that kills agents.
    void reconcileDesiredAgents()

    // Periodic detached-channel-claude reap (CB6CF755). Throttled; reuses the
    // respawn-time reaper so orphans accumulating between respawns are cleaned
    // up on a slow cadence too. Fail-safe + pane-guarded inside the reaper.
    if (shouldRunPeriodicReap(lastDetachedReapAt, Date.now(), DETACHED_REAP_INTERVAL_MS)) {
      lastDetachedReapAt = Date.now()
      try {
        const reaped = reapDetachedChannelClaudes({ tmuxPath: tmuxBin() })
        if (reaped.length > 0) {
          logger.warn({ reaped }, 'channel-monitor: periodic reap removed detached channel-claude orphans')
        }
      } catch (err) {
        logger.warn({ err }, 'channel-monitor: periodic detached-claude reap failed')
      }
      // MXDAGENTSOCKID1106 (b): after the detached claudes are gone, their gromzo plugins are orphans; sweep them.
      try {
        const killed = reapGromzoOrphans({ tmuxPath: tmuxBin() })
        if (killed.length > 0) logger.warn({ killed }, 'channel-monitor: periodic reap removed orphaned gromzo-channel plugin(s)')
      } catch (err) {
        logger.warn({ err }, 'channel-monitor: periodic gromzo-orphan reap failed')
      }
      // Also sweep foreign MAIN-token pollers (a thief that never fully tripped
      // the down cascade -- flapping getUpdates when a local-agent-mode subagent
      // holds the token intermittently). Telegram only; fail-safe internally.
      if (getMainAgentProvider() === 'telegram') {
        try {
          const killed = reapForeignMainPollers({ provider: 'telegram', mainSession: MAIN_CHANNELS_SESSION, tmuxPath: tmuxBin() })
          if (killed.length > 0) {
            logger.warn({ killed }, 'channel-monitor: periodic reap removed foreign main-token poller(s)')
          }
        } catch (err) {
          logger.warn({ err }, 'channel-monitor: periodic foreign-main poller reap failed')
        }
      }
    }
    } finally {
      checkRunning = false
    }
  }
  setTimeout(whileNotFrozen('channel-monitor', () => { void check() }), 30000)
  // KILLSWITCH1022: this tick also revives desired-but-missing agents
  // (reconcileDesiredAgents), which a stopped fleet must not do.
  return setInterval(whileNotFrozen('channel-monitor', () => { void check() }), 60000)
}

// Start desired-but-missing agents one at a time. The stagger is mandatory:
// starting several channel agents at once makes them all die in the
// resume-from-summary modal race. A single in-flight burst at a time.
// BOOTSTAGGER1007 (c): the main session first, then one agent at a time by
// readiness (or a quiet box), bounded -- see reconcile-stagger.ts.
let reconcileBurstInProgress = false
function delay(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }
const monitorModuleLoadedAt = Date.now()
let mainFirstWaitLogged = false

/** The main session is up for the owner: its primary channel plugin and every co-listen plugin are alive. */
function mainSessionChannelsReady(): boolean {
  const claudePid = getClaudePidForSession(MAIN_CHANNELS_SESSION)
  if (claudePid == null) return false
  const primary = getMainAgentProvider()
  if (probeChannelPluginLiveness(claudePid, primary) !== 'alive') return false
  const extras = colistenProviders(primary, readExtraChannelPluginIds(), ALL_PROVIDER_TYPES.map((t) => getProvider(t)))
  // strictTree: a Slack sub-agent's plugin must not stand in for the main
  // session's own (the #1762 review finding).
  return extras.every((p) => probeChannelPluginLiveness(claudePid, p, undefined, { strictTree: true }) === 'alive')
}

function loadPerCpu(): number | null {
  const n = cpus().length
  return n > 0 ? loadavg()[0] / n : null
}

// --- Commit 3 v1: fleet memory gate (safe-mode) ---
// Before starting a desired-but-down agent, ask scripts/fleet-memory-gate.sh
// whether the current MemAvailable + running-agent count allow it. The reconcile
// storm (every agent respawning at once after a user-manager re-init) drove the
// 7.4 GiB WSL VM to a 6.9G peak and an OOM poweroff (2026-07-09); this defers
// non-core starts under memory pressure. The gate exits 0 = allow, 10 = block
// (safe-mode band / hard pause / cap); it NEVER kills or restarts anything.
// FAIL-OPEN: any error/timeout allows the start, so a broken gate can never
// freeze the fleet (worst case = pre-Commit-3 behaviour). The kill-switch
// MARVEEN_MEM_GATE_DISABLE=1 is honoured inside the script.
const MEM_GATE_SCRIPT = join(PROJECT_ROOT, 'scripts', 'fleet-memory-gate.sh')
function memGateAllowsStart(agentName: string): boolean {
  try {
    execFileSync('/bin/bash', [MEM_GATE_SCRIPT, '--check', agentName], { timeout: 5000, stdio: 'ignore' })
    return true // exit 0 -> allow
  } catch (err: unknown) {
    const status = (err as { status?: number } | null)?.status
    if (status === 10) {
      logger.warn({ agent: agentName }, 'Memory gate blocked agent start (safe-mode / hard pause / cap) -- deferring')
      return false
    }
    logger.debug({ err, agent: agentName }, 'Memory gate check errored -- failing open (allow)')
    return true
  }
}

async function reconcileDesiredAgents(): Promise<void> {
  if (reconcileBurstInProgress) return
  const desired = getDesiredAgents()
  if (desired.size === 0) return
  const down = [...desired].filter((name) => !isAgentRunning(name))
  if (down.length === 0) return
  reconcileBurstInProgress = true
  try {
    // BOOTSTAGGER1007 (c): the gate, the skips and the readiness gap live in
    // runReconcileBurst (reconcile-stagger.ts), behaviour-tested there.
    const { gate } = await runReconcileBurst({
      down,
      isDesired: (name) => getDesiredAgents().has(name),
      mainReady: mainSessionChannelsReady,
      msSinceMonitorStart: Date.now() - monitorModuleLoadedAt,
      isAgentRunning,
      isRestartInFlight,
      isWithinRestartGrace,
      memGateAllowsStart,
      start: (name) => startAgentProcess(name),
      afterStart: (name) => { agentLastRestart.set(name, Date.now()) },
      gap: (name) => waitReconcileGap({
        now: Date.now,
        sleep: delay,
        // saturationLog 'debug': a saturated fresh agent is polled every 3 s
        // here; the refusal is not news on every poll (#1764 review).
        isReady: () => isSessionReadyForPrompt(agentSessionName(name), null, { saturationLog: 'debug' }),
        loadPerCpu,
      }),
      log: (level, fields, msg) => logger[level](fields, msg),
    })
    if (gate === 'wait') {
      if (!mainFirstWaitLogged) {
        logger.info({ pending: down, maxWaitMs: RECONCILE_MAIN_FIRST_MAX_WAIT_MS }, 'Reconcile: waiting for the main session\'s channels before starting sub-agents')
        mainFirstWaitLogged = true
      }
    } else {
      mainFirstWaitLogged = false
    }
  } finally {
    reconcileBurstInProgress = false
  }
}

// Backward-compatible alias
export const startTelegramPluginMonitor = startChannelPluginMonitor
