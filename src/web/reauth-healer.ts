import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '../logger.js'
import { MAIN_AGENT_ID, PROJECT_ROOT, RESPAWN_ENABLED, APP_TZ } from '../config.js'
import { resolveFromPath } from '../platform.js'
import { agentConfigRoot, listAgentNames } from './agent-config.js'
import { resolveOauthTokenFileSetting } from './agent-oauth-token-file.js'
import { withTmuxBatch, tmuxBatchListSessionsFailed, isAgentRunning, capturePane, startAgentProcess, restartAgentProcess } from './agent-process.js'
import { isRestartInFlight } from './restart-lock.js'
import { quarantineFleetTokenIfDead } from './claude-credentials-guard.js'
import { resolveAgentSession } from './channel-mcp-reconnect.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'
import { detectReauthNeeded } from './reauth-detect.js'
import { loginSequence, literalKeyArgs, specialKeyArgs } from './tmux-keys.js'
import { withSessionSendLock } from './session-send-lock.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { whileNotFrozen } from './fleet-freeze.js'
import { mainLaunchedOnKey } from './main-auth.js'

// Autonomous re-auth healer (Adam stability-fix #1, scoped 2026-06-03).
//
// The watchdog only restarts MISSING sessions; the reauth badge only surfaces
// the dead-token state in the dashboard. Neither acts on a session that is
// ALIVE but whose OAuth token is dead (401) -- it silently stops working.
//
// There is NO magic full-heal for an expired OAuth: the /login flow needs a
// human browser authorize step, and a restart yields another unauthenticated
// session (cf. issue #248). So this loop is, honestly: autonomous DETECTION +
// best-effort /login (which recovers only the rare transient/refreshable case)
// + LOUD escalation to the owner via notify.sh (plugin-independent Bot API, so
// it reaches the owner even when the channel plugin is also wedged).
//
// Scope (Marveen-approved): sub-agents get best-effort /login send-keys +
// escalate; the MAIN agent (always-on channels session) is escalate-ONLY -- we
// do not inject /login into a live conversation autonomously. Production-host
// only (RESPAWN_ENABLED), like the other recovery loops.

const TMUX = resolveFromPath('tmux')
const NOTIFY_SCRIPT = join(PROJECT_ROOT, 'scripts', 'notify.sh')

const PROBE_INTERVAL_MS = 3 * 60 * 1000 // 3 min
const INITIAL_DELAY_MS = 90_000         // after boot-grace, offset from other watchers
const DEAD_PROBE_THRESHOLD = 3          // ~9 min of consecutive dead-token probes before acting
// Repeat-alert cadence for a still-dead token. The first escalation is what
// matters; every re-alert after it carries no new information, so keep it rare
// (owner request 2026-07-30: "elég pár óránként jelezni" -- a 30 min cadence
// produced ~10 identical alerts in one morning).
const ESCALATION_COOLDOWN_MS = 3 * 60 * 60 * 1000 // 1 alert / agent / 3h (re-alerts if still dead)

export interface ReauthHealerState {
  consecutiveDead: number
  lastActionAtMs: number | null
}

export interface ReauthHealerInput {
  isDeadToken: boolean
  sessionAlive: boolean
  isMain: boolean
  /**
   * Whether this host can actually complete an interactive /login (a browser
   * authorize step). FALSE on a headless Linux box: there a /login send-keys can
   * never finish AND it rotates the SHARED single-use OAuth refresh token, which
   * kicks every other fleet process into 401 -- the auth cascade. So on headless
   * we escalate-only and never inject /login.
   */
  canInteractiveLogin: boolean
  /**
   * The pane shows Claude Code's FIRST-RUN gate (the "Select login method"
   * picker, or the browser sign-in screen it advances into), not a dead token.
   * A /login send-keys is actively harmful there: on the picker the trailing
   * Enter accepts a login method and launches a browser OAuth flow on a
   * session whose credential is VALID (2026-07-15 bootcamp). The heal is a
   * restart -- startAgentProcess re-seeds hasCompletedOnboarding.
   */
  isFirstRunGate?: boolean
  /**
   * The agent authenticates from its own setup-token file (agent-config.json
   * "oauthTokenFile"). Its /login screen would RE-POINT the session's
   * credential away from that file -- the file is the source of truth, so an
   * interactive /login is never the fix. The heal is a token refresh: a fresh
   * process re-reads the (presumably still valid) file.
   */
  usesOwnTokenFile?: boolean
  /**
   * TOKENSWAPRESTART1123 (a): the sub-agent authenticates from the SHARED fleet token file
   * (agentUsesFleetToken). Its credential is the file, read at launch: a /login would point the session away from it,
   * and the heal after a token swap is a fresh process that reads the file again. So: no /login, a restart instead,
   * but only once the fleet token itself has passed its live probe (checkSession).
   */
  usesFleetToken?: boolean
  prev: ReauthHealerState
  nowMs: number
}

export interface ReauthHealerThresholds {
  threshold: number
  cooldownMs: number
}

export interface ReauthHealerDecision {
  /** The raw threshold+cooldown firing, before the sendKeys/escalate gates. */
  fireNow: boolean
  sendKeys: boolean   // best-effort autonomous /login (sub-agents only)
  restartAgent: boolean // first-run-gate heal: restart the sub-agent (re-seeds the onboarding flag)
  restartFleetAgent: boolean // fleet-token sub-agent: restart it once the fleet token probes healthy (TOKENSWAPRESTART1123)
  restartMain: boolean // GAP 1 landed: a dead-token main respawn now legitimately fixes it (main only)
  escalate: boolean   // notify.sh alert to the owner
  next: ReauthHealerState
}

export const NO_REAUTH_STATE: ReauthHealerState = { consecutiveDead: 0, lastActionAtMs: null }

/**
 * Pure decision for the healer. A clean probe (token healed, or session gone)
 * resets the spell. A confirmed dead-token-but-alive session escalates once the
 * consecutive count reaches `threshold`, then re-fires no more than once per
 * `cooldownMs`. send-keys is gated to the same cadence (so /login is not spammed
 * into the session every tick) and never fires for the main agent.
 */
export function decideReauthAction(input: ReauthHealerInput, t: ReauthHealerThresholds): ReauthHealerDecision {
  const { isDeadToken, sessionAlive, isMain, canInteractiveLogin, isFirstRunGate, usesOwnTokenFile, usesFleetToken, prev, nowMs } = input

  // Clean / not-applicable: end the spell, allow a fresh alert next time.
  if (!isDeadToken || !sessionAlive) {
    return { fireNow: false, sendKeys: false, restartAgent: false, restartFleetAgent: false, restartMain: false, escalate: false, next: NO_REAUTH_STATE }
  }

  const consecutiveDead = prev.consecutiveDead + 1
  const atThreshold = consecutiveDead >= t.threshold
  const cooldownElapsed = prev.lastActionAtMs == null || (nowMs - prev.lastActionAtMs) >= t.cooldownMs
  const fireNow = atThreshold && cooldownElapsed

  return {
    // Autonomous /login only where it can actually help: a sub-agent, at a host
    // that can complete the browser step. On headless it would amplify the
    // cascade (rotates the shared token), so suppress it and escalate-only.
    // NEVER on the first-run gate: a /login there advances the picker into a
    // browser OAuth flow on a valid credential. NEVER for an agent that
    // authenticates from its own setup-token file: /login would replace the
    // session's credential with a new interactive one, overriding the file.
    // NEVER for a fleet-token agent either: its heal is the restart below (TOKENSWAPRESTART1123).
    sendKeys: fireNow && !isMain && canInteractiveLogin && isFirstRunGate !== true && usesOwnTokenFile !== true && usesFleetToken !== true,
    // First-run gate on a sub-agent: a restart heals it (startAgentProcess runs
    // ensureSharedClaudeOnboarded first). Works headless -- no browser step.
    restartAgent: fireNow && !isMain && isFirstRunGate === true,
    // A fleet-token sub-agent with a dead session token (typically: the fleet token was swapped while it ran): a
    // fresh process re-reads the file. The caller restarts only after the fleet token passes its live probe.
    restartFleetAgent: fireNow && !isMain && usesFleetToken === true && isFirstRunGate !== true,
    // Main agent, genuine dead-token (not first-run gate): once GAP 1 lands, the
    // main session authenticates from the long-lived fleet setup-token via an
    // isolated CLAUDE_CONFIG_DIR, so a fresh process either picks the still-good
    // token back up or (if the fleet token itself is dead) the quarantine logic
    // already fired by the `escalate` branch demotes it before the next launch --
    // either way a restart is now a legitimate fix, not a no-op. No
    // canInteractiveLogin gate: a main restart never sends /login keys, so the
    // headless cascade risk that gates sendKeys does not apply here. Stays
    // escalate-only on the first-run gate (a restart there is handled by the
    // existing monitored respawn paths, which already re-seed onboarding).
    restartMain: fireNow && isMain && isFirstRunGate !== true,
    escalate: fireNow,
    // Exposed for the caller's own branches: sendKeys is already the AND of
    // fireNow with its own gates, so fireNow alone is what the log line below
    // needs to distinguish "suppressed because of the token file" from
    // "suppressed by another gate".
    fireNow,
    next: {
      consecutiveDead,
      lastActionAtMs: fireNow ? nowMs : prev.lastActionAtMs,
    },
  }
}

// True when this host can complete an interactive browser /login. macOS dev
// hosts can; a headless Linux fleet host (no display server) cannot -- and there
// a /login both fails AND rotates the shared OAuth token into a fleet-wide 401
// cascade, so we escalate-only instead (BUG #1.3 from the isapp06 report).
function hostCanInteractiveLogin(): boolean {
  if (process.platform === 'darwin') return true
  return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

const watchState = new Map<string, ReauthHealerState>()

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

// Fire-and-forget best-effort /login into a sub-agent session. Reuses the same
// scripted sequence as the dashboard button (loginSequence('start')).
async function sendBestEffortLogin(session: string): Promise<void> {
  // PANEWRITERS805: the /login sequence is direct keystrokes into a pane that
  // also receives locked deliveries. Recover-mode (fail-closed): a busy lane
  // means a delivery is mid-chunk-stream and our keys would splice into its
  // framed text. Skip and log; the healer's own sweep cadence retries.
  const res = await withSessionSendLock(session, null, 'recover', async () => {
    for (const step of loginSequence('start')) {
      const args = step.kind === 'literal' ? literalKeyArgs(session, step.text) : specialKeyArgs(session, step.key)
      if (args) {
        await new Promise<void>((resolve) => {
          execFile(TMUX, args, { timeout: 5000 }, () => resolve())
        })
      }
      if (step.delayMs > 0) await sleep(step.delayMs)
    }
  })
  if (!res.ran) {
    logger.info({ session }, 'reauth-healer: /login send-keys skipped -- a delivery is in flight into this pane (fail-closed); next sweep retries')
  }
}

// -- Quiet hours (23:00-06:00 in the install zone, config.APP_TZ) ------------
//
// Overnight a dead token is not actionable: the fix is a manual browser
// /login, and nobody does that at 03:00 -- but the healer used to re-alert
// every 30 minutes all night (2026-07-09: spock+scotty alerted until morning).
// Inside the window the PROBE keeps running and the state stays accurate;
// ONLY the notify.sh escalation is held back. The first sweep after 06:00
// sends ONE summary naming the agents that are STILL dead at that moment
// (suppressed intermediates are dropped, healed agents are dropped silently),
// and the normal 30-min re-alert cadence resumes from that summary.
export const QUIET_START_HOUR = 23 // inclusive
export const QUIET_END_HOUR = 6    // exclusive

export function isQuietHour(hourLocal: number): boolean {
  return hourLocal >= QUIET_START_HOUR || hourLocal < QUIET_END_HOUR
}

// Wall-clock hour in the install zone (config.APP_TZ) regardless of the host TZ,
// the same explicit-TZ rule the whole fleet follows for time handling.
export function localHour(nowMs: number): number {
  return parseInt(
    new Intl.DateTimeFormat('en-GB', { timeZone: APP_TZ, hour: '2-digit', hour12: false }).format(new Date(nowMs)),
    10,
  )
}

export interface QuietSuppressedEntry {
  session: string
  label: string
  reason: string
  consecutiveDead: number
  /** The agent declares an oauthTokenFile: the owner must fix or refresh that file, not /login. */
  usesOwnTokenFile?: boolean
  /** ...and the setting is present but unusable (broken JSON, rejected value): the config itself needs a human. */
  tokenFileInvalid?: boolean
  /** ...and the session sits on the first-run gate: the heal there is a restart, not a token refresh and not a /login. */
  firstRunGate?: boolean
  /** MAINAUTH1107: the main agent runs on an API key: the failure is the key's (invalid, revoked, out of credit). */
  apiKey?: boolean
}

const quietSuppressed = new Map<string, QuietSuppressedEntry>()

export function buildEscalationMessage(label: string, reason: string, consecutiveDead: number, usesOwnTokenFile = false, tokenFileInvalid = false, firstRunGate = false, apiKey = false): string {
  // Dynamic duration: consecutiveDead probes at PROBE_INTERVAL_MS each. On a
  // re-alert (after the 30min cooldown, still dead) this grows past the initial
  // ~9min, so a hardcoded value would lie -- compute it from the probe count.
  const approxMin = Math.round((consecutiveDead * PROBE_INTERVAL_MS) / 60_000)
  // MAINAUTH1107: on an API key the OAuth wording and the /login advice are both wrong, and a restart does not help.
  if (apiKey) {
    return `🔐 A(z) ${label} ágens API-kulccsal fut, és a kulcs hibát ad (${reason}) több mint ~${approxMin} perce. Nézd meg a kulcsot és az egyenleget az Anthropic Console-ban, vagy a dashboardon állítsd a fő ügynök hitelesítését előfizetésre. Újraindítás ezen nem segít, ezért nem indítom újra.`
  }
  const head = `🔐 A(z) ${label} ágens halott OAuth tokent jelez (${reason}) több mint ~${approxMin} perce.`
  // An agent with its own oauthTokenFile: a /login would replace the credential the file provides.
  // First-run gate on a token-file agent: the restart the healer starts is the heal. No token refresh, no manual /login.
  if (usesOwnTokenFile && firstRunGate) {
    return `${head} Az ügynök az első indítási képernyőn akadt el, nem a token halt meg: újraindítom az ügynököt; ha ezután is itt akad el, indítsd újra kézzel.${tokenFileInvalid ? ' Az agent-config.json oauthTokenFile beállítása emellett hibás vagy nem olvasható: javítsd.' : ''}`
  }
  if (usesOwnTokenFile && tokenFileInvalid) {
    return `${head} Az ügynök agent-config.json fájljában az oauthTokenFile beállítás jelen van, de hibás vagy nem olvasható: ellenőrizd és javítsd a fájlt. Automatikus /login nem megy, mert felülírná a token-fájlos hitelesítést.`
  }
  if (usesOwnTokenFile) {
    return `${head} Az ügynök a saját token-fájljából (oauthTokenFile) hitelesít: a /login felülírná a token-fájlos hitelesítést. Frissítsd a token-fájlt, majd indítsd újra az ügynököt.`
  }
  return `${head} Manuális browser /login kell a dashboardon (az ügynök kártyáján a "Bejelentkezés" gomb), automatikusan nem gyógyítható.`
}

export function buildQuietSummaryMessage(entries: QuietSuppressedEntry[]): string {
  const lines = entries.map((e) => {
    const approxMin = Math.round((e.consecutiveDead * PROBE_INTERVAL_MS) / 60_000)
    if (e.apiKey) return `• ${e.label}: ${e.reason} (~${approxMin} perce), API-kulcs: nézd meg a kulcsot és az egyenleget az Anthropic Console-ban`
    return `• ${e.label}: ${e.reason} (~${approxMin} perce)${e.usesOwnTokenFile ? (e.firstRunGate ? `, első indítási képernyő: újraindítom az ügynököt; ha ezután is itt akad el, indítsd újra kézzel${e.tokenFileInvalid ? '; hibás oauthTokenFile beállítás: javítsd az agent-config.json-t' : ''}` : e.tokenFileInvalid ? ', hibás oauthTokenFile beállítás: javítsd az agent-config.json-t' : ', saját token-fájl: frissítsd a fájlt és indítsd újra') : ''}`
  })
  const needsLogin = entries.some((e) => !e.usesOwnTokenFile && !e.apiKey)
  return [
    `🔐 Reggeli token-összegzés: az éjszakai csendes sáv (${QUIET_START_HOUR}:00-0${QUIET_END_HOUR}:00) alatt elnyomott riasztások. MOST IS halott tokent jelez:`,
    ...lines,
    ...(needsLogin ? ['Manuális browser /login kell a dashboardon (az ügynök kártyáján a "Bejelentkezés" gomb).'] : []),
  ].join('\n')
}

/**
 * Route one escalation decision: outside quiet hours notify immediately;
 * inside, record it for the morning summary instead. Pure over its deps so
 * the night->morning sequence is simulatable in tests.
 */
export function routeEscalation(
  entry: QuietSuppressedEntry,
  quiet: boolean,
  notify: (msg: string) => void,
  suppressed: Map<string, QuietSuppressedEntry> = quietSuppressed,
): void {
  if (quiet) {
    suppressed.set(entry.session, entry)
    logger.warn({ label: entry.label, session: entry.session, reason: entry.reason }, 'reauth-healer: dead token escalation suppressed (quiet hours), queued for morning summary')
    return
  }
  notify(buildEscalationMessage(entry.label, entry.reason, entry.consecutiveDead, entry.usesOwnTokenFile === true, entry.tokenFileInvalid === true, entry.firstRunGate === true, entry.apiKey === true))
}

/**
 * First sweep after quiet hours: send ONE summary for agents still dead now,
 * stamp their cooldown from the summary (it IS an alert), and drop everything
 * else silently. No-op while still quiet or when nothing was suppressed.
 */
export function flushQuietSummary(
  quiet: boolean,
  stillDeadCount: (session: string) => number,
  notify: (msg: string) => void,
  stampAlert: (session: string) => void,
  suppressed: Map<string, QuietSuppressedEntry> = quietSuppressed,
): void {
  if (quiet || suppressed.size === 0) return
  const entries = [...suppressed.values()]
  suppressed.clear()
  const stillDead = entries
    .map((e) => ({ ...e, consecutiveDead: stillDeadCount(e.session) }))
    .filter((e) => e.consecutiveDead > 0)
  if (stillDead.length === 0) return
  notify(buildQuietSummaryMessage(stillDead))
  for (const e of stillDead) stampAlert(e.session)
}

function sendNotify(msg: string): void {
  execFile('/bin/bash', [NOTIFY_SCRIPT, msg], { timeout: 10_000 }, (err) => {
    if (err) logger.warn({ err }, 'reauth-healer: notify.sh escalation failed')
  })
}

export type TokenFileState = 'unset' | 'set' | 'invalid'

/**
 * The state of the agent's "oauthTokenFile" setting in its agent-config.json:
 * 'unset'   -- the agent has no config file (ENOENT), no such agent (a name that cannot be an agent directory),
 *              or the file does not declare the field: the unchanged /login path;
 * 'set'     -- a usable path;
 * 'invalid' -- FAIL-CLOSED: the field is present but broken or rejected, OR the config exists but cannot be
 *              read or resolved (permission denied, a directory in its place, a resolver error). The
 *              healer cannot tell that the agent does NOT use a token file, so it must not /login it.
 */
export function agentTokenFileState(agentName: string): TokenFileState {
  // The NAME check is separate: a name that cannot be an agent directory (empty, ".", "..", a path separator, NUL)
  // is no agent at all, so there is nothing to protect -> 'unset'. Any OTHER failure below is fail-closed 'invalid'.
  if (isUnsafeAgentName(agentName)) return 'unset'
  let root: string
  try {
    root = agentConfigRoot(agentName)
  } catch {
    return 'invalid' // ANY failure of the path helper -- an ENOENT thrown there is not "the agent has no config"
  }
  let raw: string
  try {
    raw = readFileSync(join(root, 'agent-config.json'), 'utf-8')
  } catch (err) {
    // ENOENT of the config FILE itself: the agent has no config. Everything else (permission denied, a directory in its
    // place) is a config that exists or may exist but cannot be read.
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'unset' : 'invalid'
  }
  try {
    return resolveOauthTokenFileSetting(raw).state
  } catch {
    return 'invalid'
  }
}

function isUnsafeAgentName(name: string): boolean {
  return name === '' || name === '.' || name === '..' || /[\\/\0]/.test(name) || name.split(/[\\/]/).includes('..')
}

/**
 * FAIL-CLOSED: true whenever the agent DECLARES an oauthTokenFile ('set' or 'invalid'). A /login
 * would replace the file-backed credential, so a present-but-unusable setting is a human's call, not
 * the healer's: no /login, the escalation says the config is broken.
 */
export function agentUsesOwnTokenFile(agentName: string): boolean {
  return tokenFileSignals(agentTokenFileState(agentName)).usesOwnTokenFile
}

/** The two flags checkSession feeds the decision and the escalation from the config state (fail-closed on 'invalid'). */
export function tokenFileSignals(state: TokenFileState): { usesOwnTokenFile: boolean; tokenFileInvalid: boolean } {
  return { usesOwnTokenFile: state !== 'unset', tokenFileInvalid: state === 'invalid' }
}

/**
 * What the owner ALERT may say about the token file. The signals pass through; on the first-run gate the alert
 * additionally carries firstRunGate, because the heal there is a restart: the text then says "restart", never
 * "refresh the token file" and never "manual /login" (the /login block in the decision is unchanged).
 */
export function escalationTokenFileHint(
  signals: { usesOwnTokenFile: boolean; tokenFileInvalid: boolean },
  isFirstRunGate: boolean,
): { usesOwnTokenFile: boolean; tokenFileInvalid: boolean; firstRunGate: boolean } {
  return { ...signals, firstRunGate: signals.usesOwnTokenFile && isFirstRunGate }
}

export interface SessionEvalInput {
  label: string
  isMain: boolean
  isDeadToken: boolean
  sessionAlive: boolean
  canInteractiveLogin: boolean
  isFirstRunGate: boolean
  usesFleetToken?: boolean
  prev: ReauthHealerState
  nowMs: number
}

/**
 * The whole per-session chain in ONE exported function (checkSession calls it): the agent label -> the config state
 * -> the two flags -> the decision -> the alert hint. Exported so a wrong label or a dropped call at the call site is
 * visible to a test, not only to the type checker.
 */
export function evaluateSession(input: SessionEvalInput, t: ReauthHealerThresholds) {
  const tokenFileState: TokenFileState = input.isMain ? 'unset' : agentTokenFileState(input.label)
  const signals = tokenFileSignals(tokenFileState)
  const decision = decideReauthAction(
    {
      isDeadToken: input.isDeadToken,
      sessionAlive: input.sessionAlive,
      isMain: input.isMain,
      canInteractiveLogin: input.canInteractiveLogin,
      isFirstRunGate: input.isFirstRunGate,
      usesOwnTokenFile: signals.usesOwnTokenFile,
      usesFleetToken: !input.isMain && input.usesFleetToken === true,
      prev: input.prev,
      nowMs: input.nowMs,
    },
    t,
  )
  return { decision, tokenFileState, ...signals, escalationHint: escalationTokenFileHint(signals, input.isFirstRunGate) }
}

/**
 * Whether the "token refresh needed. /login skipped" line is due: the decision
 * fired, this is a sub-agent with its own token file, and it is NOT the
 * first-run gate (there the heal is a restart, not a token refresh, so the line
 * would name the wrong cause).
 */
export function logsTokenFileSkip(
  decision: { fireNow: boolean },
  isMain: boolean,
  usesOwnTokenFile: boolean,
  isFirstRunGate: boolean,
): boolean {
  return decision.fireNow && !isMain && usesOwnTokenFile === true && !isFirstRunGate
}

export function checkSession(label: string, session: string, isMain: boolean, quiet: boolean): void {
  const pane = capturePane(session)
  const sessionAlive = pane != null
  const reauth = detectReauthNeeded(pane)
  const prev = watchState.get(session) ?? NO_REAUTH_STATE
  // The reasons produced by the two first-run-gate markers in reauth-detect.
  const isFirstRunGate = /onboarding picker|sign-in screen/i.test(reauth.reason ?? '')

  // Per-agent setup-token file (agent-config.json "oauthTokenFile"): an agent
  // that authenticates from its own file is NOT /login-able -- the file is the
  // credential. A missing/unreadable agent-config.json resolves to 'unset', so
  // an agent without the field is byte-identical to before.
  // The main agent is never /login-healed here (isMain gates every branch), so evaluateSession skips the disk read for it.
  const { decision, tokenFileState, usesOwnTokenFile, escalationHint } = evaluateSession(
    { label, isMain, isDeadToken: reauth.needsReauth, sessionAlive, canInteractiveLogin: hostCanInteractiveLogin(), isFirstRunGate, usesFleetToken: !isMain && agentUsesFleetTokenNow(label), prev, nowMs: Date.now() },
    { threshold: DEAD_PROBE_THRESHOLD, cooldownMs: ESCALATION_COOLDOWN_MS },
  )

  if (decision.next.consecutiveDead === 0) {
    watchState.delete(session)
    // A healed agent's suppressed overnight alert is obsolete -- drop it so it
    // never appears in the morning summary.
    quietSuppressed.delete(session)
  } else {
    watchState.set(session, decision.next)
  }

  if (decision.sendKeys) {
    logger.warn({ label, session }, 'reauth-healer: confirmed dead token on live sub-agent -- best-effort /login send-keys')
    void sendBestEffortLogin(session)
  } else if (logsTokenFileSkip(decision, isMain, usesOwnTokenFile, isFirstRunGate)) {
    // /login was suppressed because this agent authenticates from its own
    // setup-token file -- an interactive /login would override the file-backed
    // credential. The state is "token refresh needed", not "login": refresh the
    // file (or a fresh process re-reads it). Fires whenever the decision fired
    // but /login was not sent for this reason (covers headless hosts too, where
    // canInteractiveLogin is also false).
    if (tokenFileState === 'invalid') {
      logger.warn({ label, session }, 'reauth-healer: oauthTokenFile setting is present but unusable. /login skipped (it would override the file-backed credential); the owner must fix agent-config.json')
    } else {
      logger.info({ label, session }, 'reauth-healer: token refresh needed. /login skipped for token-file agent (would override its oauthTokenFile)')
    }
  }
  if (decision.restartAgent) {
    logger.warn({ label, session, reason: reauth.reason }, 'reauth-healer: first-run gate on live sub-agent -- restarting it (re-seeds hasCompletedOnboarding)')
    void restartFirstRunGatedAgent(label, session)
  }
  // MAINAUTH1107: a main agent on an API key fails on the KEY: the fleet-token probe would judge the wrong credential,
  // and a restart re-launches on the same key (a restart loop that heals nothing). The owner gets a key message.
  const mainOnKey = isMain && !isFirstRunGate && mainLaunchedOnKey()
  if (decision.escalate) {
    logger.error({ label, session, reason: reauth.reason, quiet, mainOnKey }, mainOnKey ? 'reauth-healer: the main agent\'s API key fails on a live session -- escalating to owner' : 'reauth-healer: dead OAuth token on live session -- escalating to owner')
    routeEscalation(
      { session, label, reason: reauth.reason ?? 'auth failure', consecutiveDead: decision.next.consecutiveDead, ...escalationHint, ...(mainOnKey ? { apiKey: true } : {}) },
      quiet,
      sendNotify,
    )
    // A genuine 401 family failure while a fleet token exists: probe that token
    // once and quarantine it if the probe proves it dead (server-side
    // revocation). Without this there is NO recovery path -- every new launch
    // re-injects the dead env token (which strictly overrides valid file
    // creds), and a manual delete would be undone by the boot sync. Cadence is
    // bounded by the escalation cooldown. Skipped for the first-run gate: the
    // credential there is typically fine.
    if (!isFirstRunGate && !mainOnKey) {
      quarantineFleetTokenIfDead()
        .then((r) => {
          if (r !== 'no-token') logger.warn({ label, result: r }, 'reauth-healer: fleet-token liveness check')
          // TOKENSWAPRESTART1123 (a): a fleet-token sub-agent is restarted only when the fleet token itself is
          // healthy; a quarantined or unproven token would just bring the agent back on a dead credential.
          if (decision.restartFleetAgent && r === 'healthy') void restartFleetTokenAgent(label)
          // Restart the main agent AFTER the fleet-token liveness check above has
          // had a chance to quarantine a proven-dead token -- ordered inside this
          // .then() per PLAN.md GAP 2a, so a fresh process launched by the restart
          // cannot re-read a token that is only now being quarantined. Dynamic
          // import (matches inbound-probe.ts:318) to avoid a circular module
          // dependency with channel-monitor.ts.
          if (decision.restartMain) {
            import('./channel-monitor.js').then(async ({ hardRestartMarveenChannels, lastMainRespawnAt }) => {
              const RESPAWN_GRACE_MS = 15 * 60 * 1000 // mirror channel-monitor.ts's KEEPALIVE_RESPAWN_GRACE_MS
              const now = Date.now()
              if (lastMainRespawnAt() > 0 && now - lastMainRespawnAt() < RESPAWN_GRACE_MS) {
                logger.info('reauth-healer: main dead-token restart skipped -- within cross-path respawn grace')
                return
              }
              const r2 = await hardRestartMarveenChannels()
              logger.warn({ ok: r2.ok }, 'reauth-healer: main dead-token restart triggered')
            }).catch((err) => logger.debug({ err }, 'reauth-healer: main dead-token restart import failed'))
          }
        })
        .catch((err) => logger.debug({ err }, 'reauth-healer: fleet-token liveness check failed'))
    }
  }
}

// First-run-gate heal for a SUB-agent: kill the parked session (nothing is
// in-flight -- the TUI is blocked pre-boot on the picker) and relaunch it;
// startAgentProcess runs ensureSharedClaudeOnboarded before the fresh claude
// starts, so the relaunch comes up past the gate.
async function restartFirstRunGatedAgent(name: string, session: string): Promise<void> {
  // A managed restart already owns this agent; killing its session from here
  // would tear down the replacement mid-boot (see restart-lock.ts).
  if (isRestartInFlight(name)) {
    logger.info({ name }, 'reauth-healer: managed restart in flight -- skipping first-run-gate relaunch')
    return
  }
  await new Promise<void>((resolve) => {
    execFile(TMUX, ['kill-session', '-t', exactTmuxTarget(session)], { timeout: 5000 }, () => resolve())
  })
  await sleep(1000)
  try {
    const r = await startAgentProcess(name)
    if (!r.ok) logger.warn({ name, error: r.error }, 'reauth-healer: first-run-gate relaunch failed')
  } catch (err) {
    logger.warn({ err, name }, 'reauth-healer: first-run-gate relaunch threw')
  }
}

// TOKENSWAPRESTART1123 (a): whether a sub-agent runs on the shared fleet token. The rule lives in
// claude-plan-fleet-wiring.ts (usesFleetToken), which imports this module, so it is loaded lazily when the healer
// starts; until it has loaded, every agent counts as not fleet-token (the behaviour before this change).
let fleetTokenRule: ((name: string) => boolean) | null = null
export function agentUsesFleetTokenNow(name: string): boolean {
  try { return fleetTokenRule ? fleetTokenRule(name) : false } catch { return false }
}
/** Test seam. */
export function _setFleetTokenRuleForTest(rule: ((name: string) => boolean) | null): void {
  fleetTokenRule = rule
}

/**
 * Load the fleet-token rule (startReauthHealer calls it). Returns whether it loaded; a failed load is logged and keeps
 * the old behaviour (no fleet-token agent known, so the /login path stays). The importer is a test seam (Geri #3074).
 */
export async function loadFleetTokenRule(
  importer: () => Promise<{ usesFleetToken: (name: string) => boolean }> = () => import('./claude-plan-fleet-wiring.js'),
): Promise<boolean> {
  try {
    const m = await importer()
    if (typeof m.usesFleetToken !== 'function') throw new Error('usesFleetToken is not a function')
    fleetTokenRule = m.usesFleetToken
    return true
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'reauth-healer: fleet-token rule not loaded; fleet-token agents keep the /login path')
    return false
  }
}

// A fresh process re-reads the fleet token file. --continue keeps the conversation; the wake tells the agent why.
async function restartFleetTokenAgent(name: string): Promise<void> {
  if (isRestartInFlight(name)) {
    logger.info({ name }, 'reauth-healer: managed restart in flight -- skipping the fleet-token restart')
    return
  }
  try {
    const r = await restartAgentProcess(name, { wake: { reason: 'fleet-token-refresh' } })
    if (r.ok) logger.warn({ name }, 'reauth-healer: fleet-token sub-agent restarted to pick up the current fleet token')
    else logger.warn({ name, error: r.error }, 'reauth-healer: fleet-token restart failed')
  } catch (err) {
    logger.warn({ err, name }, 'reauth-healer: fleet-token restart threw')
  }
}

export function startReauthHealer(): NodeJS.Timeout | null {
  // Production-host only, like the other recovery loops: sending /login keys on
  // a dev box would fight the production host (and there is nothing to heal).
  if (!RESPAWN_ENABLED) {
    logger.info('reauth-healer disabled (respawn is production-only)')
    return null
  }
  // TOKENSWAPRESTART1123 (a): the fleet-token rule, loaded lazily (see agentUsesFleetTokenNow).
  void loadFleetTokenRule()

  function sweep(): void {
    const quiet = isQuietHour(localHour(Date.now()))
    // Main agent: escalate-only (no autonomous /login into a live always-on
    // conversation). capturePane returns null when it is down -> spell ends.
    try {
      checkSession(MAIN_AGENT_ID, MAIN_CHANNELS_SESSION, true, quiet)
    } catch (err) {
      logger.debug({ err }, 'reauth-healer: main agent check error')
    }
    const names = listAgentNames()
    // Read run state once at pass start; this synchronous loop keeps the same observation moment.
    const running = withTmuxBatch(() => new Map(names.map(name => [name, isAgentRunning(name)])))
    if (tmuxBatchListSessionsFailed()) {
      // A failed LOCAL batched list-sessions read must not erase every agent's escalation cooldown.
      logger.warn('reauth-healer: LOCAL batched list-sessions failed -- skipping agent pass')
    } else for (const name of names) {
      const session = resolveAgentSession(name)
      if (!running.get(name)) {
        watchState.delete(session)
        quietSuppressed.delete(session)
        continue
      }
      try {
        checkSession(name, session, false, quiet)
      } catch (err) {
        logger.debug({ err, agent: name }, 'reauth-healer: agent check error')
      }
    }
    // First sweep after 06:00: one summary for the agents still dead now.
    // The summary counts as the alert, so the 30-min cadence restarts from it.
    flushQuietSummary(
      quiet,
      (session) => watchState.get(session)?.consecutiveDead ?? 0,
      sendNotify,
      (session) => {
        const st = watchState.get(session)
        if (st) watchState.set(session, { ...st, lastActionAtMs: Date.now() })
      },
    )
  }

  setTimeout(whileNotFrozen('reauth-healer', sweep), INITIAL_DELAY_MS)
  return setInterval(whileNotFrozen('reauth-healer', sweep), PROBE_INTERVAL_MS)
}
