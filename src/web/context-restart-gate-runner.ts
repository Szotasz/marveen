import { tmuxStderr } from './tmux-stderr.js'
import { protectTrailingSemicolon } from './tmux-keys.js'
import { ownerQuestionHolds } from './open-question.js'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { logger } from '../logger.js'
import { makeLazyBinResolver } from '../platform.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { listAgentNames } from './agent-config.js'
import { resolveAgentConfigDirForRead } from './claude-plans.js'
import { agentSessionName, capturePane } from './agent-process.js'
import { sendSystemDirective } from './system-directive.js'
import { wakeTextLang } from './restart-wake.js'
import type { AgentTextLang } from './agent-text-lang.js'
import { detectPaneState } from '../pane-state.js'
import { detectsUsageLimit } from '../model-fallback.js'
import { readContextTokensFromProjectDir, projectsDirFor, readLastConversationTsFromProjectDir, readLastTurnActivityMs } from './active-model.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
// One copy, in a module neither runner owns (the gate imports the guard, so the
// guard cannot import the gate back). Re-exported below because #1382's test
// -- and any future reader -- looks for these names here.
import { configDirFor, newestMainConfigRoot } from './main-transcript-root.js'
import { withSessionSendLock } from './session-send-lock.js'
import { getHardGuardPhase } from './context-guard-runner.js'
import { readGateConfig, readGateRunState, writeGateRunState } from './context-restart-gate-store.js'
import {
  getDispatchedPendingStats,
  createAgentMessage,
  GATE_ALERT_ORIGIN_NOTE,
} from '../db.js'
import {
  decideGate,
  decideWake,
  nextBlockClock,
  WAKE_DELAY_MS,
  type GateInputs,
} from '../context-restart-gate.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { frozenSkip } from './fleet-freeze.js'

// Fleet context-restart gate: proactively send /clear to an agent session
// before the context grows unwieldy, while holding the send lane and only
// when ALL gate conditions confirm no work is in flight.
//
// This complements the hard context-guard (context-guard-runner.ts), which
// acts at 90%/97% of the context window via hard process restarts. The soft
// gate acts much earlier (default 400k tokens) via /clear -- the SessionStart
// hooks (clear-replay, taskstate-replay, and ledger-replay for the agents whose
// channel turns are logged) then inject a context snapshot into the fresh
// session automatically.
//
// The runner starts 3 minutes after dashboard boot (offset from context-guard's
// 4.5 min so the two sweeps do not fire simultaneously) and then sweeps on each
// agent's configured retryIntervalMs.

const INITIAL_DELAY_MS = 3 * 60_000   // 3 min

// The wake-nudge timing lives in context-restart-gate.ts (WAKE_DELAY_MS,
// WAKE_MAX_AGE_MS, decideWake) so the "is it due yet" rule stays pure and
// unit-tested; this module only performs the delivery.

/**
 * The nudge text. Deliberately short: the substance is already in the session
 * as SessionStart context, and re-stating it here would only compete with it.
 */
export function gateWakePrompt(name: string, lang: AgentTextLang = wakeTextLang()): string {
  // RESTARTWAKEI18N1125: in the install's agent-text language; the [CONTEXT-RESTART-GATE] prefix stays as it is.
  if (lang === 'en') {
    return (
      '[CONTEXT-RESTART-GATE] You started with a fresh context, because the gate restarted you (/clear). ' +
      'The restored blocks hold the end of the cleared thread (the last requests, your last answer, the path of the transcript) ' +
      'and, if you had running work, the TASK-FOLYTATAS block with the steps already done and the next action. ' +
      'Read them, check your kanban board and your hot memories, and CONTINUE from where it stopped. ' +
      'Do not start over what is already done, and do not delegate again what you already handed over. ' +
      'If you have a handoff (HANDOFF.md), an open item of its Next Steps is running work even without a card: ' +
      'in this first turn, create a card for every item that has none (or write next to the item why it needs none). ' +
      'If you had no running work and the handoff has no open item either, that is a complete state too: then do not invent a task for yourself. ' +
      'Do NOT send a message about the fresh context to your channel. ' +
      (name === MAIN_AGENT_ID
        ? 'If the handoff was faulty (the restored block is missing or unreadable, or a request was lost), record it in the transcript; do not message the owner.'
        : `Only if the handoff was faulty (the restored block is missing or unreadable, or a request was lost), report it in an inter-agent message to the main agent (${MAIN_AGENT_ID}), not to the owner.`)
    )
  }
  return (
    '[CONTEXT-RESTART-GATE] Friss kontextussal indultal, mert a kapu ujrainditott (/clear). ' +
    'A visszatoltott blokkokban ott a torolt szal vege (utolso keresek, utolso valaszod, az atirat utja) ' +
    'es -- ha volt futo munkad -- a TASK-FOLYTATAS a mar kesz lepesekkel es a kovetkezo akcioval. ' +
    'Olvasd be oket, ellenorizd a kanban tabladat es a hot memoriaidat, es FOLYTASD onnan ahol abbamaradt. ' +
    'Ne kezdd elolrol ami mar kesz, es ne delegald ujra amit mar atadtal. ' +
    // HANDOFFGATE1118 (as #2863 for the restart wake): an open HANDOFF item is running work even without a card.
    'Ha van atadod (HANDOFF.md), annak Next Steps nyitott tetele futo munka akkor is, ha nincs kartyaja: ' +
    'ebben az elso korben minden kartya nelkuli tetelre hozz letre kartyat (vagy ird a tetel melle, miert nem kell). ' +
    'Ha nem volt futo munkad es az atadoban sincs nyitott tetel, az is teljes erteku allapot -- olyankor ne talalj ki magadnak feladatot. ' +
    // Owner request 2026-10-21: no channel notice about the fresh context (several
    // agents' channel is the owner's Telegram); only a faulty restart is reported,
    // by a sub-agent to the main agent over the inter-agent queue.
    'A friss kontextusrol a csatornadra NE kuldj uzenetet. ' +
    (name === MAIN_AGENT_ID
      ? 'Ha az atadas hibas volt (hianyzik vagy olvashatatlan a visszatoltott blokk, vagy elveszett egy keres), azt a transzkriptben rogzitsd, a gazdanak ne kuldj uzenetet.'
      : `Csak ha az atadas hibas volt (hianyzik vagy olvashatatlan a visszatoltott blokk, vagy elveszett egy keres), azt jelezd inter-agent uzenetben a fo ugynoknek (${MAIN_AGENT_ID}), a gazdanak ne.`)
  )
}

/**
 * What the persistent-block alert may say about a blocking child process: its PID and age, nothing else.
 * Child argv is text a child process chooses, so it is attacker-controlled as far as this (signed, system-authored)
 * message is concerned. It is read locally for the gate's own classification and for the operator's doctor output,
 * and never crosses into the alert.
 */
export interface GateWorkChild {
  pid: number
  /** Seconds since the child started. */
  ageSeconds: number
}

/** Maximum number of children the alert names. */
export const GATE_ALERT_MAX_CHILDREN = 5

/** True if the record holds exactly the two numbers the alert is allowed to print (no coercion of strings/objects). */
function isGateWorkChild(c: unknown): c is GateWorkChild {
  if (c === null || typeof c !== 'object') return false
  const pid = (c as Record<string, unknown>)['pid']
  const age = (c as Record<string, unknown>)['ageSeconds']
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
    && typeof age === 'number' && Number.isFinite(age) && age >= 0
}

/** `PID 4321 (2m)` in English, `PID 4321 (2p)` in Hungarian; whole minutes, rounded as the doctor output rounds them. */
export function gateWorkChildLabel(c: GateWorkChild, lang: AgentTextLang): string {
  return `PID ${c.pid} (${Math.round(c.ageSeconds / 60)}${lang === 'en' ? 'm' : 'p'})`
}

/**
 * The persistent-block alert to the main agent (RESTARTWAKEI18N1125: in the install's agent-text language, like the
 * wake). The [CONTEXT-RESTART-GATE-RIASZTAS] prefix stays as it is in both languages: the readers match it.
 *
 * workChildren carries NUMERIC child metadata only (see GateWorkChild); there is deliberately no way to put free
 * text in the alert through it.
 */
export function gateAlertText(
  a: { name: string; blockedSinceMin: number | string; reason: string; workChildren: readonly GateWorkChild[]; thresholdTokens: number; stuckLong: boolean },
  lang: AgentTextLang = wakeTextLang(),
): string {
  const k = Math.round(a.thresholdTokens / 1000)
  const children = (Array.isArray(a.workChildren) ? a.workChildren : [])
    .filter(isGateWorkChild)
    .slice(0, GATE_ALERT_MAX_CHILDREN)
    .map(c => gateWorkChildLabel(c, lang))
    .join('; ')
  if (lang === 'en') {
    const childInfo = children ? ` Blocking child processes: ${children}` : ''
    const escalation = a.stuckLong
      ? ` WARNING: the same reason has not changed for ${a.blockedSinceMin} minutes, so this condition will most likely NOT clear by itself. This is a finding, not a wait: either the blocking thing has to be closed, or the gate has to be prepared for it.`
      : ''
    return `[CONTEXT-RESTART-GATE-RIASZTAS] The gate of the "${a.name}" agent has been blocked for ${a.blockedSinceMin} minutes. Reason: ${a.reason}.${childInfo} It reached the ${k}k token threshold, but the gate does not open -- check that no work is stuck.${escalation} (Information, not a request for action.)`
  }
  const childInfo = children ? ` Blokkolo gyerekfolyamatok: ${children}` : ''
  const escalation = a.stuckLong
    ? ` FIGYELEM: ugyanez az ok ${a.blockedSinceMin} perce valtozatlan, tehat ez a feltetel magatol valoszinuleg NEM fog megszunni. Ez lelet, nem varakozas: vagy a blokkolo dolgot kell lezarni, vagy a kaput kell ra felkesziteni.`
    : ''
  return `[CONTEXT-RESTART-GATE-RIASZTAS] A(z) "${a.name}" agens kapuja ${a.blockedSinceMin} perce folyamatosan blokkolt. Ok: ${a.reason}.${childInfo} A(z) ${k}k tokenes kuszob ele ert, de a kapu nem enged -- ellenorizd hogy nincs-e elakadt munka.${escalation} (Tajekoztatas, nem muveletkeres.)`
}

// tmux path. The hardcoded `/usr/bin/tmux` fallback that used to live here does
// not exist on a Homebrew macOS install (tmux is /opt/homebrew/bin/tmux), so
// getPanePid() threw on EVERY sweep, returned null, and the child-process check
// went fail-closed at its very first line -- this gate could never open here.
// The rest of the codebase already resolves binaries from PATH; do the same.
// (#976 rebase note: the wake delivery goes through sendPromptToSession, so the
// former TMUX constant from the PR branch has no remaining consumer.)
const tmuxBin = makeLazyBinResolver('tmux')

// Child-process measurement constants.
//
// Two-tier filter to separate "infrastructure" (MCP servers, telegram plugin,
// gmail runner) from "work" (Task-tool subagents, background Bash):
//
//   CHILD_MIN_AGE_S     -- lower bound: skip children younger than this to
//                          ignore transient exec() calls (<1s typical).
//
//   INFRA_AGE_DELTA_S   -- absolute delta upper bound: if a child's age is
//                          within this many seconds of the claude process age,
//                          it started near session boot and is infrastructure.
//                          Measured on this host: MCP servers start 1-3 seconds
//                          after claude (ratio 0.9996-0.9999). 60s is a generous
//                          but ABSOLUTE cap -- unlike a ratio, it does NOT loosen
//                          as session length grows. A Task-tool subagent running
//                          for 90 min in a 2h session would have a delta >> 60s.
//
// A child is treated as "possibly work" only when:
//   age >= CHILD_MIN_AGE_S  AND  age < claudeAgeS - INFRA_AGE_DELTA_S
//
// On ps failure (null age): fail-closed → treat as work.
const CHILD_MIN_AGE_S    = 3
const INFRA_AGE_DELTA_S  = 60   // seconds; 60s >> measured 3s max MCP startup delta

/**
 * Pure: true if a child process with the given age (seconds) should be treated
 * as infrastructure (MCP server, plugin runner) rather than in-flight work.
 * Exported for tests.
 *
 * Infrastructure is detected by absolute age delta from the claude process:
 *   - age < CHILD_MIN_AGE_S                          → transient exec() → infra
 *   - age >= claudeAgeS - INFRA_AGE_DELTA_S          → started within 60s of claude → infra
 *   - otherwise                                      → spawned during session → possibly work
 *
 * Using absolute delta (not ratio) is intentional: a ratio loosens with session
 * length, so a 90-min subagent in a 2h session would be misclassified. An
 * absolute 60s cap is generous yet immune to session age.
 */
export function isInfrastructureChild(childAgeS: number, claudeAgeS: number): boolean {
  if (childAgeS < CHILD_MIN_AGE_S) return true
  if (childAgeS >= claudeAgeS - INFRA_AGE_DELTA_S) return true
  return false
}

// drainSurfacedMessageId / openQuestionBlocks live in open-question.ts, shared
// with the context-guard's daily tier; re-exported for existing callers.
export { openQuestionBlocks } from './open-question.js'

function sessionFor(name: string): string {
  return name === MAIN_AGENT_ID ? MAIN_CHANNELS_SESSION : agentSessionName(name)
}

function workingDirFor(name: string): string {
  if (name === MAIN_AGENT_ID) return PROJECT_ROOT
  return join(PROJECT_ROOT, 'agents', name)
}

export { configDirFor, newestMainConfigRoot }

function agentIdForLedger(name: string): string {
  // The main agent's ledger key is the MAIN_AGENT_ID (e.g. "bigme"), same as
  // returned by ledger_lib.agent_id_from_cwd for the project root.
  return name
}

// ---- Pane helpers -----------------------------------------------------------

function capturePaneOrNull(session: string): string | null {
  try { return capturePane(session) } catch { return null }
}

// ---- Child-process detection ------------------------------------------------
//
// Session shapes measured on this host (see review #938 rounds 1+2):
//
//   Direct shape (most sessions):
//     pane_pid comm=claude → the pane IS the claude process.
//     bigme-channels, agent-eddie/ford/slarti/trillian/zaphod all have this.
//
//   Wrapper shape (worker sessions):
//     pane_pid comm=BASH → the pane is a shell; claude is a child.
//     bigme-worker (pane=2797), bigme-worker-fast (pane=2888) both have this.
//     If we skip the comm check and assume pane_pid=claude, we look at BASH's
//     children instead of claude's -- in the wrapper shape, claude itself is a
//     child of BASH with age ≈ BASH age (ratio ≈ 1.0 → classified as infra) and
//     all real work children of claude are invisible. This is a false-allow.
//
// Solution: read comm of pane_pid first; if not 'claude', find the child whose
// comm IS 'claude'. That is the process whose children we inspect.
//
// Two-tier age filter separates infrastructure from work (see constants above):
//   - age < CHILD_MIN_AGE_S                  → transient exec(), skip
//   - age >= claude_age - INFRA_AGE_DELTA_S  → started near boot = infra, skip
//   - otherwise                              → spawned during session = possibly work
//
// On ps failure for any PID: fail-closed (return null → decideGate blocks).

// TMUXWINDOWATTR920: stderr is PIPED, not inherited. Without a stdio option
// execFileSync copies the child's stderr onto the parent's stderr as well, so
// tmux's "can't find window/session: ..." landed in dashboard.error.log
// undated and unattributed (133 + ~3000 such lines measured 2026-09-20). The
// message now goes through the logger with the call site and the session.
function getPanePid(session: string): number | null {
  try {
    const raw = execFileSync(tmuxBin(), ['list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid}'],
      { timeout: 3000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    const pid = parseInt(raw.split('\n')[0]?.trim() ?? '', 10)
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch (err) {
    logger.warn({ site: 'context-restart-gate-runner.getPanePid', session, tmux: tmuxStderr(err) }, 'tmux list-panes failed')
    return null
  }
}

// PORTABILITY: `ps --ppid` is GNU/procps-only. BSD ps (macOS) rejects it with
// "illegal option -- -", so this returned [] for every parent -- and an empty
// child list reads as "no work running". Enumerating the whole table and
// filtering on ppid works on both platforms.
function getChildPids(parentPid: number): number[] {
  try {
    const out = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='],
      { timeout: 5000, encoding: 'utf-8' })
    const kids: number[] = []
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (m && parseInt(m[2], 10) === parentPid) kids.push(parseInt(m[1], 10))
    }
    return kids
  } catch { return [] }
}

/**
 * Parse ps `etime` ([[dd-]hh:]mm:ss) into seconds. Exported for tests.
 */
export function parseEtimeSeconds(raw: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(raw.trim())
  if (!m) return null
  const [, d, h, mi, s] = m
  return ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60 + Number(s)
}

// PORTABILITY: `etimes` (whole seconds) is GNU-only; BSD ps answers "keyword
// not found" and exits non-zero, so EVERY age lookup returned null. Since a
// null age is fail-closed, that pinned this gate permanently shut on macOS --
// the context restart could never fire. `etime` exists on both platforms.
function getPidAgeSeconds(pid: number): number | null {
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'etime='],
      { timeout: 2000, encoding: 'utf-8' })
    return parseEtimeSeconds(out)
  } catch { return null }
}

// True if the pid is still alive. EPERM means it exists but belongs to someone
// else, which is still "alive" for our purposes.
function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

function getChildArgsStr(pid: number): string | null {
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'args='],
      { timeout: 2000, encoding: 'utf-8' })
    return out.trim() || null
  } catch { return null }
}

function getCommForPid(pid: number): string | null {
  try {
    const out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='],
      { timeout: 2000, encoding: 'utf-8' })
    return out.trim() || null
  } catch { return null }
}

/**
 * Pure: given the pane process and its immediate children (comm already resolved),
 * returns the PID of the actual claude process in the tree.
 *
 * Direct shape (most sessions): pane comm=claude → pane IS claude.
 * Wrapper shape (worker sessions): pane comm=bash/BASH → claude is a child.
 * Returns null (fail-closed) if claude cannot be located in either position.
 *
 * Exported for tests.
 */
// PORTABILITY: `ps -o comm=` prints the bare command name on Linux but the FULL
// PATH on macOS ("/opt/homebrew/bin/claude"). Comparing the raw string against
// 'claude' therefore never matched here, findClaudePidInTree returned null, and
// a null result is fail-closed -- the third platform assumption in this chain
// that silently pinned the gate shut. Compare basenames instead.
export function commBasename(comm: string | null): string | null {
  if (comm === null) return null
  const trimmed = comm.trim()
  if (!trimmed) return null
  return trimmed.split('/').pop() || null
}

export function findClaudePidInTree(
  panePid: number,
  paneComm: string | null,
  children: ReadonlyArray<{ pid: number; comm: string | null }>,
): number | null {
  if (paneComm === null) return null
  if (commBasename(paneComm) === 'claude') return panePid
  for (const child of children) {
    if (commBasename(child.comm) === 'claude') return child.pid
  }
  return null
}

// ---- MCP process pattern helpers --------------------------------------------
//
// After a channel-mcp-reconnect.ts-triggered reconnect, the MCP server process
// restarts with a fresh (young) age. The age-based infra filter would classify
// it as possibly-work and block the gate for up to 2h. To avoid this, we also
// check whether a child process's args identify it as an MCP server by:
//
//   1. Matching known plugin cache paths (/plugins/cache/) -- all Claude Code
//      channel plugins run from the global plugin cache dir.
//
//   2. Matching package names extracted from the session's .mcp.json -- covers
//      npm/npx-started MCP servers (e.g. gmail-mcp-server@1.0.30).
//
// A process matching either criterion is infra even if young.
//
// Tokens like 'npx', 'npm', 'exec', 'bun', 'node' are skipped; only the
// package/script name that uniquely identifies the server is extracted.

const MCP_SKIP_ARGS = new Set([
  'npx', 'npm', 'exec', '-y', '--yes', 'bun', 'node', 'deno',
  'python3', 'python', 'ruby', 'uvx', 'run', 'start',
])

/**
 * Pure: extract identifying package names from an mcpServers config object.
 * Strips runtime launchers (npx, npm, bun, node...) and version suffixes.
 * Exported for tests.
 */
export function extractMcpPackageNames(mcpServers: Record<string, unknown>): string[] {
  const names: string[] = []
  for (const v of Object.values(mcpServers) as Record<string, unknown>[]) {
    const allArgs = [
      typeof v['command'] === 'string' ? v['command'] : '',
      ...((Array.isArray(v['args']) ? v['args'] : []) as string[]),
    ]
    for (const raw of allArgs) {
      if (!raw || typeof raw !== 'string') continue
      if (raw.startsWith('-')) continue
      // Take basename (strip absolute path prefix) then version suffix
      const base = raw.split('/').at(-1)?.replace(/@.*$/, '') ?? ''
      if (base.length < 5 || MCP_SKIP_ARGS.has(base.toLowerCase())) continue
      names.push(base)
    }
  }
  return names
}

function getMcpJsonPatterns(workingDir: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(workingDir, '.mcp.json'), 'utf-8')) as Record<string, unknown>
    const servers = (raw['mcpServers'] ?? {}) as Record<string, unknown>
    return extractMcpPackageNames(servers)
  } catch { return [] }
}

// The .mcp.json pattern list only describes the CURRENT config; a live MCP
// server can outlive its config entry (edited or removed mid-session) or be
// launched from a config this runner never reads. Such a process matches no
// pattern, and because a reconnected server is younger than the age filter
// allows, it is classified as work FOREVER -- the age gap between it and the
// claude process never closes. That is how a sub-agent's gate sat shut on
// a stale @amitgurbani/mcp-server-woocommerce child (2026-08-12).
//
// So we also recognise MCP servers structurally, from the shape of the argv:
//
//   - a package/binary token containing 'mcp-server' or 'mcp_server', or an
//     '@scope/...mcp...' package name
//   - the npx package cache path (~/.npm/_npx/<hash>/...)
//
// The npx-cache rule is safe as a DIRECT child of claude: the Bash tool runs
// commands through a shell, so a user-run `npx` is a grandchild behind
// /bin/zsh, never a direct child. A direct npx-cache child was started by
// claude itself, which only does that for MCP servers.
const MCP_ARGV_SHAPE = /mcp[-_]server|@[\w.-]+\/[\w.-]*mcp[\w.-]*|\/_npx\//i

/**
 * Pure: true if a child process (identified by its full args string) is an
 * MCP server and should be treated as infrastructure regardless of age.
 *
 * Three criteria (any is sufficient):
 *   - args contains '/plugins/cache/' → channel plugin (telegram, slack, etc.)
 *   - args contains a package name from mcpPatterns → .mcp.json MCP server
 *   - args has the shape of an MCP server launch → config-independent fallback
 *
 * Exported for tests.
 */
export function isMcpProcess(childArgs: string, mcpPatterns: string[]): boolean {
  if (childArgs.includes('/plugins/cache/')) return true
  if (mcpPatterns.some(p => childArgs.includes(p))) return true
  return MCP_ARGV_SHAPE.test(childArgs)
}

// Environment helpers Claude Code spawns around its own work, never in-flight
// work themselves. `caffeinate -i -t 300` is re-spawned whenever the agent is
// active; counting it as a work child kept the gate blocked for the entire
// active period instead of only while real work ran.
const NON_WORK_HELPER_COMMANDS = ['caffeinate']

// Git's filesystem-monitor daemon, the second helper that is not work and that
// the age test cannot reach (GATEFSMONITOR1229). Git starts it on its own, it
// outlives the command that started it, and it only watches the worktree.
// Measured on the main agent 2026-12-29: one daemon 42h old under a 6-day-old
// claude process made switchVerdict answer live-child-processes on every sweep,
// and three queued `/model` commands in a row were dropped after their
// 10-minute window, with no way for the owner to tell why. Killing the daemon
// is not a fix either: git respawned it within 15 seconds of the next git call,
// and CHILD_MIN_AGE_S only forgives the first 3 seconds of its life.
//
// The match is on the argv TAIL, not on argv[0]: git runs the daemon through a
// `/bin/sh -c` wrapper whose first word is the shell, with two dozen `-c`
// options in between. Anchoring at the end keeps the rule narrow -- a command
// that merely NAMES the daemon (a grep, a kill, this file's own tests) still
// counts as work, so an agent cannot hide itself from the gate by quoting it.
const FSMONITOR_DAEMON_ARGV = /\bgit\b.*\bfsmonitor--daemon\s+(?:run|start)\s*$/

/**
 * Pure: true if the child's argv names a known environment helper rather than
 * agent work. Exported for tests.
 */
export function isNonWorkHelperProcess(childArgs: string): boolean {
  const first = childArgs.trim().split(/\s+/)[0] ?? ''
  if (NON_WORK_HELPER_COMMANDS.includes(first.split('/').pop() ?? '')) return true
  return FSMONITOR_DAEMON_ARGV.test(childArgs)
}

/**
 * Returns true if the session's claude process has live children that look
 * like in-flight work (Task-tool subagents, background Bash), false if only
 * infrastructure children are found, null if the check cannot be completed
 * (fail-closed → decideGate blocks).
 */
function hasLiveChildProcesses(session: string, mcpPatterns: string[]): boolean | null {
  const panePid = getPanePid(session)
  if (panePid === null) return null

  // Locate the actual claude process -- may be the pane itself (direct shape)
  // or a child of the pane shell (wrapper shape, e.g. bigme-worker).
  const paneComm = getCommForPid(panePid)
  const panePidChildren = getChildPids(panePid)
  const claudePid = findClaudePidInTree(
    panePid,
    paneComm,
    panePidChildren.map(pid => ({ pid, comm: getCommForPid(pid) })),
  )
  if (claudePid === null) return null   // can't locate claude -- fail-closed

  const claudeAge = getPidAgeSeconds(claudePid)
  if (claudeAge === null) return null

  // Inspect claude's own children (MCP servers + possible Task-tool subagents).
  const claudeChildren = claudePid === panePid ? panePidChildren : getChildPids(claudePid)
  if (claudeChildren.length === 0) return false

  for (const pid of claudeChildren) {
    const age = getPidAgeSeconds(pid)
    if (age === null) {
      // A child that exited between enumeration and this lookup is a FINISHED
      // process, not an unmeasurable one -- transient `Bash` shells hit this
      // constantly. Only a genuine ps failure on a still-live pid is
      // fail-closed.
      if (!pidExists(pid)) continue
      return null
    }
    if (isInfrastructureChild(age, claudeAge)) continue   // age-based infra
    // Age alone is not enough: a reconnected MCP server starts fresh (young).
    // Check process args to identify MCP servers regardless of age.
    const args = getChildArgsStr(pid) ?? ''
    if (isMcpProcess(args, mcpPatterns)) continue   // pattern-based infra
    if (isNonWorkHelperProcess(args)) continue      // caffeinate & friends
    return true   // live work child
  }
  return false
}

// ---- Transcript activity ----------------------------------------------------

/**
 * Milliseconds since the newest session transcript for this working dir was
 * written, or null when there is no readable transcript.
 *
 * This is the honest "is the agent working right now" signal: Claude Code
 * appends to the transcript on every turn and tool result, while the pane
 * snapshot only shows whatever the terminal painted last. Between two tool
 * calls the pane reads idle; the transcript does not.
 */
function msSinceTranscriptWrite(
  workingDir: string,
  nowMs: number,
  configDir?: string,
  agentForLog?: string,
): number | null {
  // Real conversation events first, file mtime only as a fallback (GATEMTIME922).
  // The two answer different questions: mtime says when the FILE last grew, and
  // an IDLE session grows it forever with untimestamped bookkeeping records
  // (atis-latch, mode, last-prompt, custom-title, agent-name,
  // file-history-snapshot, artifact-autoreact-ledger). A gate waiting for mtime
  // quiet is therefore waiting for something that cannot happen: measured
  // 2026-09-22, an agent blocked 240 minutes with no stuck work at all, and
  // again 2026-09-24, when all three sub-agents had been idle 12+ HOURS while
  // their transcript files were 2-3 minutes old. See
  // readLastConversationTsFromProjectDir for the full measurement.
  const lastTurn = readLastConversationTsFromProjectDir(workingDir, configDir)
  if (lastTurn !== null) return Math.max(0, nowMs - lastTurn)

  try {
    // configDir matters MORE here than for the token read: a missing root makes
    // this return a huge age, which reads as "quiet" and lets the gate clear a
    // session that is in fact mid-turn. Fail-open, so it must use the same root
    // the context read uses.
    const dir = projectsDirFor(workingDir, configDir)
    if (!existsSync(dir)) return null
    let newest = 0
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const m = statSync(join(dir, f)).mtimeMs
      if (m > newest) newest = m
    }
    if (newest === 0) return null
    // Reached only by a transcript with no timestamped line at all (a brand-new
    // session file). Logged rather than silent: if this ever becomes the normal
    // path, the GATEMTIME922 bug is back and this line is the only thing that
    // would say so.
    logger.debug({ agent: agentForLog ?? workingDir },
      'context-restart-gate: no timestamped transcript line found, falling back to file mtime')
    return Math.max(0, nowMs - newest)
  } catch { return null }
}

// ---- Task-state helper ------------------------------------------------------

// A taskstate record survives restarts by design (taskstate-replay re-injects
// it). Its mere existence does not mean work is running NOW -- an open thread
// can live for days. Only a RECENTLY-WRITTEN record (written during the current
// work session, not hours/days ago by a prior one) is a reliable signal of
// actively in-flight work. 10 minutes covers a PreCompact or a proactive write
// at the start of a task; anything older than that is a stale thread.
export const TASKSTATE_FRESH_WINDOW_MS = 10 * 60 * 1000  // 10 min

function hasLiveTaskStateFile(name: string, nowMs: number): boolean {
  const path = join(PROJECT_ROOT, 'store', 'agent-taskstate', `${name}.json`)
  if (!existsSync(path)) return false
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    if (raw.consumed === true) return false
    const nextAction = String(raw.nextAction ?? '').trim()
    if (!nextAction) return false
    // Only block if the record was written recently (active work session).
    const ts = typeof raw.ts === 'number' ? raw.ts : 0
    return ts > 0 && nowMs - ts <= TASKSTATE_FRESH_WINDOW_MS
  } catch { return false }
}

/** A live work child of the session's claude process, with the argv the classification used. */
interface LiveWorkChild extends GateWorkChild {
  args: string
}

/**
 * Enumerate the session's live work children once, with age and raw argv. PRIVATE to this module: the argv stays
 * local (classification, operator diagnostics) and must not be passed on as a whole -- callers project what they
 * are allowed to show (see getLiveWorkChildArgs and getLiveWorkChildMetadata).
 * Called only on the alert/doctor paths (infrequent) so the extra ps calls are fine.
 */
function collectLiveWorkChildren(session: string, mcpPatterns: string[]): LiveWorkChild[] {
  try {
    const panePid = getPanePid(session)
    if (panePid === null) return []
    const paneComm = getCommForPid(panePid)
    const panePidChildren = getChildPids(panePid)
    const claudePid = findClaudePidInTree(
      panePid, paneComm,
      panePidChildren.map(pid => ({ pid, comm: getCommForPid(pid) })),
    )
    if (claudePid === null) return []
    const claudeAge = getPidAgeSeconds(claudePid)
    if (claudeAge === null) return []
    const children = claudePid === panePid ? panePidChildren : getChildPids(claudePid)
    const result: LiveWorkChild[] = []
    for (const pid of children) {
      const age = getPidAgeSeconds(pid)
      if (age === null || isInfrastructureChild(age, claudeAge)) continue
      const args = getChildArgsStr(pid) ?? ''
      if (isMcpProcess(args, mcpPatterns)) continue
      if (isNonWorkHelperProcess(args)) continue   // keep in step with the decision path
      result.push({ pid, ageSeconds: age, args })
    }
    return result
  } catch { return [] }
}

/**
 * Doctor-only strings for the live work children, for the OPERATOR's read-only local diagnostic
 * (diagnoseAgent.liveWorkChildArgs). Not a system message, never signed, never sent to an agent.
 */
function getLiveWorkChildArgs(session: string, mcpPatterns: string[]): string[] {
  return collectLiveWorkChildren(session, mcpPatterns).map(({ pid, ageSeconds: age, args }) =>
    // AGE IS PART OF THE EVIDENCE, not decoration (GATEDEADLOCK922). A
    // Task-tool subagent and a preview server we started ourselves look
    // identical in the args alone, and the gate blocks for both. What tells
    // them apart is how long they have been alive: the 2026-09-22 case was a
    // preview server at 6893s, which no turn can plausibly be. Without the
    // number the reader has to go and measure it before deciding anything.
    `${args || `PID ${pid}`} (${Math.round(age / 60)}p)`)
}

/**
 * The ONLY child data the signed persistent-block alert may carry: pid and age, no argv. Built field by field so
 * no other property of the internal record can travel with it.
 */
function getLiveWorkChildMetadata(session: string, mcpPatterns: string[]): GateWorkChild[] {
  return collectLiveWorkChildren(session, mcpPatterns).map(({ pid, ageSeconds }) => ({ pid, ageSeconds }))
}

/**
 * Minutes of an UNCHANGED block reason after which the alert stops describing a
 * wait and starts describing a defect. Deliberately longer than any plausible
 * single turn, so a genuinely busy session never trips it.
 */
const NEVER_CLEARS_MIN = 120

// ---- Gate check for one agent -----------------------------------------------

export interface GateSnapshot {
  cfg: ReturnType<typeof readGateConfig>
  session: string
  workingDir: string
  mcpPatterns: string[]
  inputs: GateInputs
  /** True when the dispatched-stats DB query failed (counted fail-closed). */
  dispatchedStatsFailed: boolean
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Deliver the wake nudge owed for an earlier /clear, if one is due.
 *
 * Retries across sweeps while the pane stays busy (the debt survives in the
 * state file), and gives up once the nudge is older than WAKE_MAX_AGE_MS --
 * by then the session has either been woken by someone else or moved on, and
 * typing a "you just restarted" prompt into live work would be worse than mute.
 */
async function deliverPendingWake(name: string, session: string, nowMs: number): Promise<void> {
  const due = readGateRunState(name).pendingWakeAt
  const action = decideWake(due, nowMs)
  if (action === 'none' || action === 'wait') return

  const clearDebt = (): void => {
    writeGateRunState(name, { ...readGateRunState(name), pendingWakeAt: null })
  }

  if (action === 'drop') {
    logger.info({ agent: name, ageMs: due === null ? null : nowMs - due },
      'context-restart-gate: wake nudge dropped (stale)')
    clearDebt()
    return
  }

  try {
    // GUARDHITELES903: anchored in agent_messages so the fresh session can
    // authenticate the "continue from the restored blocks" instruction. Same
    // outcome contract as sendPromptToSession; a deferred (busy) attempt
    // marks its anchor row failed and the retry creates a fresh one.
    const outcome = await sendSystemDirective(name, session, gateWakePrompt(name), null, {
      waitForIdle: true, onBusyTimeout: 'abort',
    })
    if (outcome === 'sent') {
      logger.info({ agent: name }, 'context-restart-gate: wake nudge delivered')
      clearDebt()
    } else {
      // Busy or lane-locked: keep the debt, retry on the next sweep.
      logger.info({ agent: name, outcome }, 'context-restart-gate: wake nudge deferred')
    }
  } catch (err) {
    logger.warn({ err, agent: name }, 'context-restart-gate: wake nudge failed (will retry)')
  }
}


/**
 * Gather every gate input for one agent. Pure I/O, no side effects: both the
 * live sweep and the doctor script go through this, so what the diagnostic
 * prints is exactly what the runner decides on -- no second implementation to
 * drift out of step.
 */
export function gatherGateInputs(name: string, nowMs: number): GateSnapshot {
  const cfg = readGateConfig(name)
  const session = sessionFor(name)
  const workingDir = workingDirFor(name)

  // Gather inputs (all deterministic, no AI inference).
  const paneRaw = capturePaneOrNull(session)
  const paneState = paneRaw !== null ? detectPaneState(paneRaw) : null
  const paneUsageLimited = paneRaw !== null ? detectsUsageLimit(paneRaw) : false

  const hardGuardPhase = getHardGuardPhase(name)

  const contextTokens = readContextTokensFromProjectDir(workingDir, configDirFor(name))

  const dispatchedStats = (() => {
    try { return getDispatchedPendingStats(name, nowMs, cfg.staleCutoffMs) }
    catch { return null }
  })()

  const openQuestion = (() => {
    try {
      const ledgerId = agentIdForLedger(name)
      return ownerQuestionHolds(ledgerId)
    }
    catch { return false }
  })()

  const liveTaskState = hasLiveTaskStateFile(name, nowMs)

  const mcpPatterns = getMcpJsonPatterns(workingDir)
  const childProcesses = (() => {
    try { return hasLiveChildProcesses(session, mcpPatterns) }
    catch { return null }
  })()

  const inputs: GateInputs = {
    nowMs,
    contextTokens,
    paneState,
    paneUsageLimited,
    hardGuardPhase,
    pendingOutboundCount:   dispatchedStats === null ? 1 : dispatchedStats.count,
    hasStaleOutbound:       dispatchedStats?.hasStale ?? false,
    hasChildProcesses:      childProcesses,
    msSinceTranscriptWrite: msSinceTranscriptWrite(workingDir, nowMs, configDirFor(name), name),
    msSinceTurnActivity: (() => {
      const at = readLastTurnActivityMs(workingDir, configDirFor(name))
      return at === null ? null : Math.max(0, nowMs - at)
    })(),
    hasOpenQuestion:        openQuestion,
    hasLiveTaskState:       liveTaskState,
  }

  return {
    cfg, session, workingDir, mcpPatterns, inputs,
    dispatchedStatsFailed: dispatchedStats === null,
  }
}

/**
 * Read-only gate evaluation for one agent: the same inputs and the same
 * decision the sweep would reach, without sending anything. Used by
 * scripts/context-restart-gate-doctor.mjs.
 */
export function diagnoseAgent(name: string, nowMs: number) {
  const snapshot = gatherGateInputs(name, nowMs)
  const runState = readGateRunState(name)
  return {
    ...snapshot,
    runState,
    decision: decideGate(snapshot.inputs, snapshot.cfg, runState.firstBlockedAt),
    liveWorkChildArgs: snapshot.inputs.hasChildProcesses === true
      ? getLiveWorkChildArgs(snapshot.session, snapshot.mcpPatterns)
      : [],
  }
}

/**
 * Type a slash command into a session on the send lane (the only writer to
 * the pane while it runs). Shared by the gate's /clear and the owner's
 * /model and /context clear, so every pane write takes the same lane.
 */
export async function sendSlashCommand(session: string, command: string): Promise<void> {
  await withSessionSendLock(session, null, 'deliver', async () => {
    execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(session), '-l', protectTrailingSemicolon(command)], { timeout: 5000 })
    execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(session), 'Enter'], { timeout: 5000 })
  })
}

// One named key into the pane (tmux key name, not literal text: '1', 'Enter'),
// on the same send lane as the slash commands. MODELCONFIRM1005: answers the
// CLI's "Switch model?" confirmation after a /model.
export async function sendKey(session: string, key: string): Promise<void> {
  await withSessionSendLock(session, null, 'deliver', async () => {
    try {
      execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(session), key], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      logger.warn({ site: 'context-restart-gate-runner.sendKey', session, key, tmux: tmuxStderr(err) }, 'tmux key send failed')
      throw err
    }
  })
}

// One Escape into the pane: Claude Code stops the running turn. Same send lane
// as the slash commands, so it never lands in the middle of a typed line.
export async function sendInterrupt(session: string): Promise<void> {
  await withSessionSendLock(session, null, 'deliver', async () => {
    try {
      execFileSync(tmuxBin(), ['send-keys', '-t', exactTmuxTarget(session), 'Escape'], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      logger.warn({ site: 'context-restart-gate-runner.sendInterrupt', session, tmux: tmuxStderr(err) }, 'tmux send-keys Escape failed')
      throw err
    }
  })
}

/**
 * The gate's soft restart: /clear on the send lane, the run state stamped,
 * and the wake nudge owed to the fresh session (the SessionStart replay hooks
 * carry the thread). Callers decide WHETHER (the gate's decision, or the
 * owner's /context clear after the same quiet checks); this is the one
 * code path for HOW. Throws when the send fails.
 */
export async function performSoftClear(
  name: string,
  session: string,
  nowMs: number,
  contextTokens: number | null,
): Promise<void> {
  // A pane that is truly idle should accept it immediately; the SessionStart
  // hooks fire on the next boot and inject the fresh context snapshot.
  await sendSlashCommand(session, '/clear')
  logger.info({ agent: name, contextTokens }, 'context-restart-gate: /clear sent')
  writeGateRunState(name, {
    ...readGateRunState(name),
    firstBlockedAt: null,
    lastClearAt: nowMs,
    // Owe the fresh session a wake nudge; see WAKE_DELAY_MS.
    pendingWakeAt: nowMs,
  })
  // Fast path: nudge in ~25s rather than at the next sweep (5 min by
  // default). The persisted debt above is the fallback if this is lost.
  await sleep(WAKE_DELAY_MS)
  await deliverPendingWake(name, session, Date.now())
}

/** The main session's tmux session name, as every runner resolves it. */
export function mainSessionName(): string {
  return sessionFor(MAIN_AGENT_ID)
}

// Work that shares the main agent's sweep cadence (CMD920: the model-hold
// revert runs "on the context-restart gate's sweep"). Registered, not
// imported, so the hook's module can import this one without a cycle. Runs on
// every main sweep tick, whether or not the gate itself is enabled.
let mainSweepHook: ((nowMs: number) => Promise<void>) | null = null

export function setMainSweepHook(fn: ((nowMs: number) => Promise<void>) | null): void {
  mainSweepHook = fn
}

async function runMainSweepHook(): Promise<void> {
  if (!mainSweepHook) return
  try { await mainSweepHook(Date.now()) }
  catch (err) { logger.warn({ err }, 'context-restart-gate: main sweep hook failed') }
}

/**
 * One gate evaluation for one agent, including the side effects (the /clear,
 * the persistent-block alert). EXPORTED FOR TESTS: the alert's envelope --
 * sender, prefix and the 120-minute wording escalation -- is only observable
 * from here, and all three were reverted by mutants that the suite passed
 * (2026-09-24 review). A rule nobody can reach from a test is a rule nobody is
 * measuring.
 */
export async function checkAgent(name: string, nowMs: number): Promise<void> {
  if (!readGateConfig(name).enabled) return   // fast-exit before any I/O

  // Settle any wake owed from an earlier /clear before measuring anything: the
  // inline nudge below can be lost to a dashboard restart, and this is what
  // makes the debt durable. Deliberately NOT in gatherGateInputs -- that is
  // shared with the read-only doctor path, which must never type into a pane.
  await deliverPendingWake(name, sessionFor(name), nowMs)
  const { cfg, session, mcpPatterns, inputs, dispatchedStatsFailed } = gatherGateInputs(name, nowMs)

  // If the DB query for dispatched stats failed, fail-closed by treating it as
  // if there are pending messages (count=1). Log the failure.
  if (dispatchedStatsFailed) {
    logger.warn({ agent: name }, 'context-restart-gate: dispatched-stats query failed (fail-closed)')
  }

  const contextTokens = inputs.contextTokens
  const paneState = inputs.paneState
  const hardGuardPhase = inputs.hardGuardPhase

  const runState = readGateRunState(name)
  const decision = decideGate(inputs, cfg, runState.firstBlockedAt)

  logger.debug({ agent: name, action: decision.action, reason: decision.reason,
    contextTokens, paneState, hardGuardPhase }, 'context-restart-gate: decision')

  switch (decision.action) {
    case 'allow': {
      if (decision.noteStaleOutbound) {
        logger.info({ agent: name },
          'context-restart-gate: opening despite stale dispatched messages (beyond staleCutoffMs)')
      }
      try {
        await performSoftClear(name, session, nowMs, contextTokens)
      } catch (err) {
        logger.warn({ err, agent: name }, 'context-restart-gate: /clear send failed')
      }
      break
    }

    case 'block-alert': {
      // Continuous blocking for >= persistentBlockAlertMs. Alert bigme, but
      // only once per persistentBlockAlertMs to avoid message spam.
      const alertDue = runState.lastAlertAt === null
        || nowMs - runState.lastAlertAt >= cfg.persistentBlockAlertMs
      if (alertDue) {
        const blockedSinceMin = runState.firstBlockedAt !== null
          ? Math.round((nowMs - runState.firstBlockedAt) / 60_000)
          : '?'
        try {
          // When the block reason is child processes, name them by PID and age so bigme
          // can find the culprit at a glance. NOT their argv: a child process picks its own
          // argv, and this row is signed in the system's name, so child-chosen text must
          // never appear in it. (The raw argv is still in the local doctor output.)
          const workChildren = decision.reason.startsWith('live-child-processes')
            ? getLiveWorkChildMetadata(session, mcpPatterns)
            : []
          // A BLOCK THAT CANNOT CLEAR IS A FINDING, NOT PATIENCE (GATEDEADLOCK922).
          // Three blocks on 2026-09-22 shared one shape: the condition waited on
          // had no path to becoming false. Two of the three causes are fixed at
          // the root (GATEMTIME922 above, GATESELFBLOCK922 in db.ts). The third
          // cannot be: a child process we started ourselves is legitimately
          // alive, and killing it to open the gate would be the gate deciding
          // something that is not its to decide. So the alert escalates in
          // WORDING instead of repeating the same sentence every two hours.
          const stuckLong = typeof blockedSinceMin === 'number'
            && blockedSinceMin >= NEVER_CLEARS_MIN
          // SENDER AND PREFIX BOTH MATTER HERE (GATESENDER922).
          //
          // This used to be createAgentMessage(name, ...), i.e. the supervisory
          // system wrote its own alert in the WATCHED AGENT'S NAME. Measured
          // 2026-09-22: 14 such rows existed under three different agent names,
          // the oldest three days old, and eight read from=hex to=hex, so the
          // main agent had been receiving its own gate alerts from itself for
          // days without noticing.
          //
          // Two independent harms, the second more expensive:
          //  1. The fleet rule for authenticating system directives requires
          //     from_agent='system', so a GENUINE supervisory alert failed its
          //     own authenticity test and looked like an injection.
          //  2. Teaching agents that a [CONTEXT-RESTART-GATE] message can
          //     legitimately arrive under an agent name erases exactly the
          //     difference that would expose a real injection.
          //
          // The prefix differs from the /clear continuation directive's on
          // purpose: one prefix for two senders and two meanings (act on this
          // vs. read this) forced the reader to tell them apart from the
          // sentence rather than from the envelope.
          createAgentMessage(
            'system',
            MAIN_AGENT_ID,
            gateAlertText({ name, blockedSinceMin, reason: decision.reason, workChildren, thresholdTokens: cfg.thresholdTokens, stuckLong }),
            GATE_ALERT_ORIGIN_NOTE,
          )
          logger.warn({ agent: name, reason: decision.reason, blockedSinceMin },
            'context-restart-gate: persistent-block alert sent')
          writeGateRunState(name, {
            ...runState,
            firstBlockedAt: runState.firstBlockedAt ?? nowMs,
            lastAlertAt: nowMs,
          })
        } catch (alertErr) {
          logger.warn({ alertErr, agent: name }, 'context-restart-gate: alert message failed')
        }
      }
      break
    }

    case 'block': {
      // Advance (or clear) the blocking-streak clock; see nextBlockClock.
      const firstBlockedAt = nextBlockClock(
        runState.firstBlockedAt, inputs.contextTokens, cfg.thresholdTokens, nowMs,
      )
      if (firstBlockedAt !== runState.firstBlockedAt) {
        writeGateRunState(name, { ...runState, firstBlockedAt })
      }
      break
    }
  }
}

// ---- Runner -----------------------------------------------------------------

const sweepTimers = new Map<string, NodeJS.Timeout>()

// How often a disabled agent re-reads its config. The gate is a cost control:
// enabling it must take effect on its own, not only after a dashboard restart.
const DISABLED_RECHECK_MS = 5 * 60 * 1000

// How often the roster itself is re-read. The sweep list used to be built once
// at boot, so an agent created later was never swept at all -- no gate, no
// /clear, no persistent-block alert, silently, until someone restarted the
// dashboard. Re-scanning makes agent creation self-sufficient. (A sub-agent
// sat at 545k tokens for a full day this way.)
const ROSTER_RESCAN_MS = 5 * 60 * 1000

/** Current roster: the main agent plus every visible sub-agent. */
function currentRoster(): string[] {
  const names = [MAIN_AGENT_ID, ...listAgentNames()]
  return [...new Set(names)]
}

function scheduleSweep(name: string, delayMs: number): void {
  sweepTimers.set(name, setTimeout(async () => {
    // An agent removed from the fleet stops being swept; without this its timer
    // would re-arm itself forever against a session that no longer exists.
    if (!currentRoster().includes(name)) {
      sweepTimers.delete(name)
      logger.info({ agent: name }, 'context-restart-gate: agent gone from roster, sweep retired')
      return
    }
    // KILLSWITCH1022: a frozen fleet is not restarted; keep the timer alive.
    if (frozenSkip('context-restart-gate')) {
      scheduleSweep(name, DISABLED_RECHECK_MS)
      return
    }
    if (name === MAIN_AGENT_ID) await runMainSweepHook()
    const cfg = readGateConfig(name)
    if (!cfg.enabled) {
      // Keep polling instead of self-terminating. Dropping the timer here made
      // `enabled: true` a silent no-op for the rest of the process lifetime --
      // the config said the gate was on, and nothing ever swept.
      scheduleSweep(name, DISABLED_RECHECK_MS)
      return
    }
    try { await checkAgent(name, Date.now()) }
    catch (err) { logger.debug({ err, agent: name }, 'context-restart-gate: sweep error') }
    // Re-schedule using the agent's current retryIntervalMs (may have changed).
    scheduleSweep(name, readGateConfig(name).retryIntervalMs)
  }, delayMs))
}

/**
 * Schedule a sweep for every rostered agent that does not have one yet.
 * Returns the names that were newly picked up. Exported for tests.
 */
export function syncSweepRoster(baseDelayMs: number): string[] {
  const added: string[] = []
  let offset = 0
  for (const name of currentRoster()) {
    if (sweepTimers.has(name)) continue
    // Every agent gets a sweep regardless of its current `enabled` value: the
    // sweep itself re-reads the config each tick, so a gate switched on later
    // starts working without a dashboard restart.
    scheduleSweep(name, baseDelayMs + offset)
    offset += 2_000  // 2s stagger per agent so they don't all hit the DB at once
    added.push(name)
  }
  return added
}

export function startContextRestartGateRunner(): void {
  syncSweepRoster(INITIAL_DELAY_MS)
  // Re-scan the roster periodically so an agent created after boot is covered
  // without a dashboard restart.
  const rescan = setInterval(() => {
    const added = syncSweepRoster(INITIAL_DELAY_MS)
    if (added.length > 0) {
      logger.info({ agents: added }, 'context-restart-gate: new agents picked up by roster rescan')
    }
  }, ROSTER_RESCAN_MS)
  rescan.unref?.()
}
