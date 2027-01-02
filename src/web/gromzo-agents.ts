// GROMZOAGENTPICK1101: the owner chooses, from the dashboard, which agents are on Gromzo.
//
// The way in is mxd's own (dash.sock, mxd-dash.ts): agent_add asks the owner to approve in the app, agent_add_check
// adds the agent once approved (mxd reloads to start it), agent_remove takes one off (mxd reloads to stop it). The
// dashboard never writes mxd's config.toml.
//
// Safety (Samu 64081 (3), Dani 64126):
// - A slug is checked BEFORE any mxd call: mxd's slug rule, an agent of this fleet, never the main agent. A bad one
//   makes no call at all.
// - The consent id stays on the SERVER, bound to the slug it was asked for. The check takes only the slug; the
//   client never sends an id, so a consent approved for A can never switch on B. mxd itself also answers with the
//   slug it added (the controller's), and a different slug writes nothing.
// - Only the agent in question is touched: its flag, and a restart of that one agent (so the Gromzo plugin loads or
//   goes). Nothing else is restarted, and a failure is that row's, not the others'.
// - A removal mxd refused leaves the flag as it is: the list never shows "off" for an agent mxd still runs.
// - One pending add at a time (Ábel 64168): a second slug is refused with add_in_progress until the first is decided
//   or lapses.
// - A held agent (mxd listed it, but its last start held it back: dash status held_agents) may be asked for again,
//   even with its flag on; the list shows it as held.
// - agent_add_check costs mxd an install_proof challenge, and mxd answers too_soon within MIN_ADD_CHECK_S (10 s,
//   one shared clock for every slug). The dashboard holds its own checks to one per CHECK_GAP_MS across all slugs:
//   a faster poll from the panel gets the pending answer back without a call.
// - GROMZONAMETAKEN1106: the name an agent gets on Gromzo. The controller refuses a name another member of the team
//   already wears (or one it confuses with it): name_taken. The owner may then send another name with the switch.
//   The main agent goes by the name the owner set for it (the .env BOT_NAME, as the rest of the dashboard reads it;
//   the owner's decision, Samu 71820).
// - GROMZOBRIDGEWIZARD1107 D1 (Samu 72469 (2), 72485): the SERVER sees an approval through, not only the open panel.
//   agent_add_check used to be called only by the panel's poll (routes/gromzo.ts), so an owner who approved in the
//   app with the panel (or the Bridge) closed got nothing. Now:
//   - the pending consent is saved (0600, setPendingConsentStore) and comes back after a dashboard restart;
//   - a server watcher (routes/gromzo.ts) checks it on its own, 11 s apart for the first minutes, then once a minute
//     (every check costs mxd an install_proof challenge, and an approval can live for hours), and stops on a final
//     answer;
//   - one check at a time (the panel and the watcher never ask mxd together);
//   - "used" (the consent was spent, e.g. a check whose reply was lost while mxd reloaded) is not dropped silently:
//     the agent is looked for in mxd's own status for a while (running and not held) and the switch finishes then;
//   - the final answer is kept per slug, so the panel shows refused / expired / used even when the server read it.
//   The cross-signed approval in the app is the owner's consent (the controller takes it only from a signed device),
//   so finishing it needs no owner session at that moment; the route logs that the server finished it.

import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import type { PaneState } from '../pane-state.js'
import type { MainInMxd } from './main-gromzo.js'
import type { MainLogin } from './main-login.js'
import { MXD_AGENT_SLUG_RE, checkAgentAdd, errorCode, requestAgentAdd, requestAgentAvatar, requestAgentRemove, type MxdDashCall } from './mxd-dash.js'
import { checkAvatarBytes, type AvatarProblem, type AvatarRead } from './gromzo-avatar.js'

export interface GromzoAgentDeps {
  call: MxdDashCall
  /** The fleet's agents (sub-agents; the main agent is added by the list itself). */
  agents: () => string[]
  readFlag: (slug: string) => boolean
  writeFlag: (slug: string, on: boolean) => void
  displayName: (slug: string) => string
  /** GROMZONAMETAKEN1106: the name the switch sends to Gromzo when the owner gives none (the row carries it).
   *  Absent: the display name. The route gives the main agent its configured bot name. */
  gromzoName?: (slug: string) => string
  isRunning: (slug: string) => boolean
  /** Runs the synchronous row building in one batch (the route: withTmuxBatch, so the run state costs one
   *  tmux call per server instead of one per agent). Optional: without it the rows are built as they are. */
  batch?: <T>(fn: () => T) => T
  /** The agent's picture, read under the guards of gromzo-avatar.ts (no symlink, size before read, magic bytes). */
  readAvatar: (slug: string) => AvatarRead
  /** What would stop the picture from being sent, without reading it (the list shows it); null = fine. */
  avatarProblem: (slug: string) => AvatarProblem | null
  /** The slugs mxd's last start held back (dash status held_agents); empty when unknown. */
  held: () => Promise<Set<string>>
  /** Restarts that ONE agent, once mxd is back from its reload (fire and forget). */
  restartOne: (slug: string) => void
  now: () => number
  /** GROMZOMAINAGENT1106: the main agent's launch state for its row (main-gromzo.ts); absent = 'idle'. `mxd`: where the
   *  main agent stands in mxd, from the list's own status call (statusFacts). */
  mainLaunchState?: (mxd?: MainInMxd | null) => string
  /** Which Claude sign-in the main agent starts with the next time (main-login.ts); absent = 'unknown'. */
  mainLogin?: () => MainLogin
  /** GROMZOBRIDGEWIZARD1107, GAGENTAUTHHONESTY1218: what the agent's own session pane shows (reauth-detect.ts): a
   *  sign-in failure, or channels that never started. null = no pane (no session, a failed capture): unknown.
   *  Absent = unknown for every row. Asked for the main row always, for another row only while its switch is on. */
  paneSignals?: (slug: string) => PaneSignals | null
  /** MXDAGENTSOCKID1106: the held agents and the agent.sock protection from ONE dash status call (statusFactsOf).
   *  When given, the list uses it instead of `held`, so a list load asks mxd once. `main`: the main agent in the same
   *  answer (main-gromzo.ts mainInMxdOf). `heldNames`: how mxd lists the held agents (absent from an older mxd).
   *  `mxd`: whether the answer says how the agents stand now (absent = ok). */
  statusFacts?: () => Promise<{ held: Set<string>, heldNames?: Map<string, HeldName>, protection: MxdProtection | null, stops?: AgentStop[], main?: MainInMxd | null, mxd?: MxdAnswer }>
}

/** What one status call says about the agents: "silent" = no usable answer (with its error code), "starting" = mxd runs
 *  none of them yet. */
export type MxdAnswer = { state: 'ok' | 'starting' } | { state: 'silent', code: string }

/** The same for the panel. "retrying": still starting after STARTING_SETTLED_MS. */
export type MxdAgentsState = 'ok' | 'starting' | 'retrying' | 'silent'

/** While mxd starts its agents, its held list is the one from before, until this start's own answer. A start that fails
 *  writes the list too, and waits 60 s before the next try (marveen-mxd main.rs runtime_backoff) with no agent running
 *  all along: so from here on the list counts again, or the only way out (a new approval) would stay hidden. */
export const STARTING_SETTLED_MS = 60_000
/** A longer gap between two looks starts that clock again: nobody saw whether it is still the same start. Above the
 *  page's own pace, its 6 s between two questions and up to 10 s for a silent answer. */
export const STARTING_GAP_MS = 30_000
/** When mxd was first seen starting its agents; null = it was not at the last look. */
let startingSince: number | null = null
let lastLookAt = 0
function mxdAgentsState(answer: MxdAnswer | undefined, now: number): MxdAgentsState {
  const state = answer?.state ?? 'ok'
  if (now - lastLookAt > STARTING_GAP_MS) startingSince = null
  lastLookAt = now
  if (state !== 'starting') {
    startingSince = null
    return state
  }
  startingSince ??= now
  return now - startingSince >= STARTING_SETTLED_MS ? 'retrying' : 'starting'
}

/** An mxd that is not linked starts no agent, and an older one does not say which ones it runs: both are "ok". */
function mxdAnswerOf(r: Record<string, unknown>): MxdAnswer {
  if (r.ok !== true) return { state: 'silent', code: errorCode(r) }
  return { state: r.linked === true && (r.agents as Record<string, unknown> | undefined)?.running === null ? 'starting' : 'ok' }
}

/** A held agent as mxd lists it. */
export interface HeldName {
  /** The name mxd asks for it again under. */
  name: string
  /** mxd would take another name for it now. mxd alone decides this; the dashboard never works it out itself. */
  rename: boolean
}

/** Why mxd did not start an agent, or any of them (dash status agent_stops; absent when there is no reason). */
export interface AgentStop {
  /** The agent it is about; null when mxd names none. */
  slug: string | null
  code: string
  /** alt_slug_local only: this machine's other agent that has the id. */
  other: string | null
  /** No agent starts, not only this one. */
  all: boolean
}

/** The reasons that stop every agent, whether or not mxd names one. */
const ALL_STOP_CODES: readonly string[] = ['both_slugs_held', 'agent_ids_unreadable', 'agent_ids_unwritable']

/** The status answer's agent_stops, checked. An item with a malformed code or agent id is dropped; a malformed `other`
 *  only loses the other agent. A reason without an agent, known or not, counts as stopping all of them. */
export function agentStopsOf(r: Record<string, unknown>): AgentStop[] {
  const isSlug = (v: unknown): v is string => typeof v === 'string' && MXD_AGENT_SLUG_RE.test(v)
  const out: AgentStop[] = []
  for (const x of Array.isArray(r.agent_stops) ? r.agent_stops : []) {
    const { slug, code, other } = (x ?? {}) as Record<string, unknown>
    if (typeof code !== 'string' || !/^[a-z0-9_]{1,40}$/.test(code)) continue
    const id = isSlug(slug) ? slug : null
    if (id === null && slug !== undefined && slug !== null) continue
    out.push({ slug: id, code, other: isSlug(other) ? other : null, all: id === null || ALL_STOP_CODES.includes(code) })
  }
  return out
}

/** The status answer's agents.held_names, checked: {"<slug>": {"name": "...", "rename": true|false}}. An older mxd sends
 *  none, and an item without a usable name is dropped: that agent is then treated as with an older mxd. `rename` counts
 *  only when it is exactly true. */
export function heldNamesOf(r: Record<string, unknown>): Map<string, HeldName> {
  const out = new Map<string, HeldName>()
  const names = (r.agents as Record<string, unknown> | undefined)?.held_names
  if (!names || typeof names !== 'object' || Array.isArray(names)) return out
  for (const [slug, x] of Object.entries(names)) {
    const { name, rename } = (x ?? {}) as Record<string, unknown>
    if (!MXD_AGENT_SLUG_RE.test(slug) || typeof name !== 'string' || !name.trim() || name.length > 64 || /\p{Cc}/u.test(name)) continue
    out.set(slug, { name, rename: rename === true })
  }
  return out
}

/** MXDAGENTSOCKID1106: what one dash status says: held_agents (only when not empty, marveen-mxd link.rs) and the
 *  token protection (marveen-mxd main.rs status_agents; absent from an older mxd: null). Slugs only, checked. The held
 *  agents' names come beside them (heldNamesOf). */
export function statusFactsOf(r: Record<string, unknown>): { held: Set<string>, heldNames: Map<string, HeldName>, protection: MxdProtection | null, stops: AgentStop[], mxd: MxdAnswer } {
  const slugs = (v: unknown) => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && MXD_AGENT_SLUG_RE.test(x)) : [])
  const a = r.agents as Record<string, unknown> | undefined
  const protection = a && Array.isArray(a.protected) && Array.isArray(a.refused)
    ? { protected: slugs(a.protected), refused: slugs(a.refused), running: Array.isArray(a.running) ? slugs(a.running) : null, ratchetUnreadable: r.ratchet_unreadable === true }
    : null
  return { held: slugs(r.held_agents), heldNames: heldNamesOf(r), protection, stops: agentStopsOf(r), mxd: mxdAnswerOf(r) }
}

/** MXDAGENTSOCKID1106: what mxd's dash status says about the agents' tokens (marveen-mxd agent_tokens). */
export interface MxdProtection {
  /** Agents whose tokenless hello is refused for good (the ratchet). */
  protected: Set<string>
  /** Agents refused with token_required in the last 10 minutes: a plugin that sends no token. */
  refused: Set<string>
  /** Agents mxd runs, or null while they are still starting. */
  running: Set<string> | null
  /** The ratchet file is unreadable: mxd counts every agent as protected (fail closed). */
  ratchetUnreadable: boolean
}

export type GromzoProtection = 'protected' | 'unprotected' | 'refused'

/** An agent running this long without its first tokened bind shows as unprotected (Samu 71321). */
export const UNPROTECTED_AFTER_MS = 10 * 60_000
/** slug -> when it was first seen running in mxd without protection (in memory: a dashboard restart starts over). */
const unprotectedSince = new Map<string, number>()

/** The row's protection state; null when Gromzo is off for it, mxd says nothing, or it is too early to tell. */
export function protectionOf(slug: string, gromzo: boolean, p: MxdProtection | null, now: number): GromzoProtection | null {
  if (!gromzo || p === null) return null
  if (p.refused.has(slug)) return 'refused'
  if (p.ratchetUnreadable || p.protected.has(slug)) {
    unprotectedSince.delete(slug)
    return 'protected'
  }
  if (!p.running || !p.running.has(slug)) {
    unprotectedSince.delete(slug)
    return null
  }
  const since = unprotectedSince.get(slug) ?? now
  unprotectedSince.set(slug, since)
  return now - since >= UNPROTECTED_AFTER_MS ? 'unprotected' : null
}

/** For the tests: forget the first-seen times. */
export function resetProtectionClockForTest(): void {
  unprotectedSince.clear()
}

/**
 * GROMZONAMETAKEN1106: the controller's name rule (marveen-matrix-server NAME_RE, colleagues.ts and agent-consents.ts
 * validName): a letter or digit first, then letters, digits, space and . , ' ( ) _ -, at most 64. The dashboard
 * checks it before any mxd call; the team's collisions and the reserved names only the controller knows.
 */
export const GROMZO_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,'()_-]{0,63}$/u

/** The codes that mean "this name cannot be used": the panel asks for another one instead of "try again later". */
export const GROMZO_NAME_CODES: readonly string[] = ['name_taken', 'name_taken_elsewhere', 'reserved_name', 'bad_name', 'bad_display_name', 'mixed_script']

/** How mxd lists `slug`, when it holds it back and says so. */
function heldNameIn(facts: { held: Set<string>, heldNames?: Map<string, HeldName> }, slug: string): HeldName | undefined {
  return facts.held.has(slug) ? facts.heldNames?.get(slug) : undefined
}

/** The name the switch sends when the owner gives none, for an agent mxd does not hold back. */
export function defaultGromzoName(slug: string, deps: Pick<GromzoAgentDeps, 'displayName' | 'gromzoName'>): string {
  return deps.gromzoName ? deps.gromzoName(slug) : deps.displayName(slug)
}

export interface GromzoAgentRow {
  slug: string
  name: string
  /** GROMZONAMETAKEN1106: the name the switch would send to Gromzo (the panel prefills its name field with it). */
  gromzoName: string
  main: boolean
  gromzo: boolean
  running: boolean
  /** mxd lists it, but its last start held it back (the owner can ask for a new approval). */
  held: boolean
  /** Held, and mxd would take another name for it now: the panel may offer the name field. */
  heldRename: boolean
  /** Why its picture cannot go to Gromzo (missing, too large, not PNG/JPEG, not a plain file); null = fine. */
  avatarProblem: AvatarProblem | null
  /** A consent is waiting for the owner in the app (until this time, ms). */
  pendingUntil: number | null
  /** GROMZOMAINAGENT1106: the main row only: where its launch side stands (main-gromzo.ts); null on other rows. */
  mainLaunch: string | null
  /** The main row only: what the main session does now, for the sentence beside a waiting restart; null on other rows.
   *  Display only: the restart asks its own gate (manual-restart-gate.ts). */
  mainPane: MainPane | null
  /** The main row only: whether the dashboard's Claude sign-in reaches the main agent ("shared") or it starts with one of
   *  its own ("own"); null on other rows. */
  mainLogin: MainLogin | null
  /** MXDAGENTSOCKID1106: protected, unprotected (running 10 min without a token), refused (a plugin with no token). */
  protection: GromzoProtection | null
  /** GROMZOBRIDGEWIZARD1107 D1 expiry edge: the last FINAL answer of this agent's consent within LAST_RESULT_TTL_MS
   *  (added, refused, expired, used, or an error code such as consent_mismatch); null = none. The Bridge's wizard
   *  reads it so a lapsed request says so instead of falling back to the start button without a word. */
  lastResult: string | null
  /** The agent's session shows a sign-in failure ("Not logged in", 401, the rejected-sign-in startup notice;
   *  reauth-detect.ts), so it cannot answer on Gromzo even when mxd runs it. null when unknown (no pane, or another
   *  row with its switch off). GAGENTAUTHHONESTY1218: every row, no longer the main row only. */
  needsReauth: boolean | null
  /** GAGENTAUTHHONESTY1218: the session's startup notice says its --channels were ignored, so no Gromzo message
   *  reaches it. null when unknown, as needsReauth. */
  channelDown: boolean | null
  /** GMAINSLUGFIXDASH1217: the id is not one Gromzo binds (MXD_AGENT_SLUG_RE: at most 32 of [a-z0-9-]), so the enable
   *  would be refused (slugRefusal). The panel says so BEFORE the click, with the remedy; the id itself cannot change. */
  badSlug: boolean
}

export type GromzoAgentOutcome =
  | { ok: true, state: 'pending', expiresIn: number }
  | { ok: true, state: 'added' | 'removed' | 'on' | 'refused' | 'expired' | 'used' }
  | { ok: true, state: 'avatar_sent', applied: boolean, pending: boolean, bytes: number }
  /** added: on consent_mismatch, the slug mxd actually added (its flag stays as it was). */
  | { ok: false, code: string, added?: string }

/** A consent asked for one slug (server side only). `verifyUntil`: mxd answered "used"; until then the agent is
 *  looked for in mxd's status before the answer is final. `held`: mxd held the agent back when it was asked. */
interface PendingConsent { consentId: string, expiresAt: number, startedAt: number, verifyUntil?: number, held?: boolean }
/** slug -> the consent asked for it (server side only). */
const pending = new Map<string, PendingConsent>()
/** slug -> the last FINAL answer of its consent (added, refused, expired, used, consent_mismatch): the panel reads it
 *  even when the server's watcher was the one that got it. Cleared by a new enable or a disable. */
const lastResult = new Map<string, { outcome: GromzoAgentOutcome, at: number }>()
/** A final answer is shown for this long after it came. */
export const LAST_RESULT_TTL_MS = 60 * 60_000
/** After "used", how long the agent is looked for in mxd's status (mxd reloads to start it). */
export const USED_VERIFY_MS = 2 * 60_000
/** The watcher's pace: CHECK_GAP_MS for this long after the ask, then once a minute. */
export const FAST_CHECK_WINDOW_MS = 5 * 60_000
export const SLOW_CHECK_GAP_MS = 60_000
/** D1 expiry edge (Ábel 72981, Samu 72983): measured on the QA VPS, an approval 39 s before the local expiry was lost,
 *  because the once-a-minute watcher did not ask in time and the lapse dropped the consent without asking mxd. Now
 *  the last LATE_FAST_WINDOW_MS before the expiry is checked at CHECK_GAP_MS again, and a lapsed consent is kept
 *  EXPIRY_FINAL_CHECK_MS longer for one final mxd check: only mxd's answer (or the end of that window) makes it
 *  "expired". */
export const LATE_FAST_WINDOW_MS = 90_000
export const EXPIRY_FINAL_CHECK_MS = 60_000
/** A check in flight (the panel's or the watcher's): another one waits for the next round. */
let checking = false

/** Where the pending consent is kept across a dashboard restart (the route: a 0600 file in store/). */
export interface PendingConsentStore {
  read(): unknown
  write(entries: Array<{ slug: string, consentId: string, expiresAt: number, startedAt: number, held?: true }>): void
}
let consentStore: PendingConsentStore | null = null
/** Wires the store (null: memory only, the tests' default). */
export function setPendingConsentStore(s: PendingConsentStore | null): void {
  consentStore = s
}
function persist(): void {
  if (!consentStore) return
  // A failed save keeps the consent in memory (the switch still works while the dashboard runs); the caller of the
  // store logs it.
  consentStore.write([...pending].map(([slug, p]) => ({ slug, consentId: p.consentId, expiresAt: p.expiresAt, startedAt: p.startedAt, ...(p.held ? { held: true as const } : {}) })))
}
function setPending(slug: string, p: PendingConsent): void {
  pending.set(slug, p)
  persist()
}
function dropPending(slug: string): void {
  if (pending.delete(slug)) persist()
}
function remember(slug: string, outcome: GromzoAgentOutcome, now: number): GromzoAgentOutcome {
  lastResult.set(slug, { outcome, at: now })
  return outcome
}
/** What the main session does now: only a pane read as busy is "working" and only one read as idle is "idle". */
export type MainPane = 'working' | 'idle' | 'unknown'
export function mainPaneOf(state: PaneState): MainPane {
  return state === 'busy' ? 'working' : state === 'idle' ? 'idle' : 'unknown'
}
/** What a row says about its session, from the session's pane. `mainPane`: the main agent's only. */
export interface PaneSignals { needsReauth: boolean, channelDown: boolean, mainPane?: MainPane }
/** A row's signals from its session's pane (Dani 72997 m3): no pane (no session, a failed capture) is unknown (null),
 *  never "signed in". A pane answers by the dashboard agent card's markers plus the startup notices
 *  (GAGENTAUTHHONESTY1218): ignored channels are a channel down; the rejected-sign-in notice counts as needing a
 *  sign-in ONLY together with the ignored channels (the measured failing pane shows both). Alone it changes nothing:
 *  whether a healthy key-only install shows the same 401 notice is not measured (Samu's review 6418525965). */
export function paneSignalsOf(
  pane: string | null,
  detect: (pane: string | null) => { needsReauth: boolean },
  notices: (pane: string | null) => { authRejected: boolean, channelsIgnored: boolean },
): PaneSignals | null {
  if (pane === null) return null
  const n = notices(pane)
  return { needsReauth: detect(pane).needsReauth || (n.authRejected && n.channelsIgnored), channelDown: n.channelsIgnored }
}
/** The row's view of the last final answer: its state, or its error code; null when none within the TTL. */
function lastResultOf(slug: string, now: number): string | null {
  const last = lastResult.get(slug)
  if (!last || now - last.at >= LAST_RESULT_TTL_MS) return null
  return last.outcome.ok ? last.outcome.state : last.outcome.code
}

const CONSENT_ID_SHAPE = /^[A-Za-z0-9_-]{8,128}$/
/**
 * Loads the saved pending consent after a dashboard restart. Only a well-formed, unexpired entry for a slug that may be
 * switched comes back, and only one (one pending add at a time). Returns the slug restored, or null.
 */
export function restorePendingGromzoConsents(deps: Pick<GromzoAgentDeps, 'agents' | 'now'>): string | null {
  if (!consentStore) return null
  let raw: unknown
  try { raw = consentStore.read() } catch { return null }
  const now = deps.now()
  for (const e of Array.isArray(raw) ? raw : []) {
    const o = e as Record<string, unknown>
    const slug = o?.slug, consentId = o?.consentId, expiresAt = o?.expiresAt, startedAt = o?.startedAt
    if (typeof slug !== 'string' || slugRefusal(slug, deps, true)) continue
    if (typeof consentId !== 'string' || !CONSENT_ID_SHAPE.test(consentId)) continue
    // A lapsed entry still inside its final-check window comes back too: its one final mxd check is still owed.
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt + EXPIRY_FINAL_CHECK_MS <= now) continue
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt > now) continue
    pending.clear()
    pending.set(slug, { consentId, expiresAt, startedAt, held: o.held === true })
    persist()
    return slug
  }
  pending.clear()
  persist()
  return null
}

/** The slug whose consent is pending, if any (the watcher's single job). */
export function pendingGromzoConsentSlug(): string | null {
  for (const slug of pending.keys()) return slug
  return null
}

/** When the watcher should check next: CHECK_GAP_MS in the first FAST_CHECK_WINDOW_MS, in the last
 *  LATE_FAST_WINDOW_MS before the expiry and after it (the final check); in between SLOW_CHECK_GAP_MS, cut short so
 *  the late window is never stepped over. */
export function watcherDelayMs(now: number): number | null {
  for (const p of pending.values()) {
    if (p.verifyUntil !== undefined) return CHECK_GAP_MS
    if (now - p.startedAt < FAST_CHECK_WINDOW_MS) return CHECK_GAP_MS
    // From expiry - LATE_FAST_WINDOW_MS on (and after the expiry) lateFrom - now <= 0, so this is CHECK_GAP_MS; before
    // it the slow gap, cut short at the window's start.
    const lateFrom = p.expiresAt - LATE_FAST_WINDOW_MS
    return Math.max(CHECK_GAP_MS, Math.min(SLOW_CHECK_GAP_MS, lateFrom - now))
  }
  return null
}

/** mxd's MIN_ADD_CHECK_S is 10 s (whole seconds, one clock for every slug); one more second keeps clear of it. */
export const CHECK_GAP_MS = 11_000
/** When the last agent_add_check went out (any slug); 0 = never. */
let lastCheckAt = 0

/** Test seam: forget every pending consent, the final answers, the check clock and the store. */
export function resetPendingGromzoConsents(): void {
  pending.clear()
  lastResult.clear()
  lastCheckAt = 0
  checking = false
  consentStore = null
  startingSince = null
  lastLookAt = 0
}

/** The consent of `slug` is over without an approval: dropped, kept as the final answer, and logged (the owner's
 *  panel and the log say "expired" instead of a silent start button). */
function expire(slug: string, now: number, why: string): GromzoAgentOutcome {
  dropPending(slug)
  logger.info({ slug, why }, 'gromzo agents: the approval request expired (no approval reached the server in time)')
  return remember(slug, { ok: true, state: 'expired' }, now)
}

/** Drops a consent only past its final-check window (D1 expiry edge): a lapsed one is kept EXPIRY_FINAL_CHECK_MS
 *  for one final mxd check, so an approval in the last seconds is not lost to the local clock. A consent whose
 *  "used" is being verified keeps its own clock (verifyUsed). */
function dropExpired(now: number): void {
  for (const [slug, p] of pending) {
    if (p.verifyUntil !== undefined) continue
    if (p.expiresAt + EXPIRY_FINAL_CHECK_MS > now) continue
    expire(slug, now, 'final_check_window_over')
  }
}

/**
 * Why a slug may not be switched, or null when it may. Checked before any mxd call.
 * GROMZOMAINAGENT1106: the main agent may be switched on, checked and switched off (`allowMain`), through the
 * same owner consent as every agent. Its picture is still not sent (sendGromzoAvatar keeps the refusal), and its
 * switch-off never removes it from mxd (disableGromzoAgent).
 */
export function slugRefusal(slug: string, deps: Pick<GromzoAgentDeps, 'agents'>, allowMain = false): string | null {
  if (!MXD_AGENT_SLUG_RE.test(slug)) return 'bad_request'
  if (slug === MAIN_AGENT_ID) return allowMain ? null : 'main_agent'
  if (!deps.agents().includes(slug)) return 'unknown_agent'
  return null
}

export async function listGromzoAgents(deps: GromzoAgentDeps): Promise<GromzoAgentRow[]> {
  return (await listGromzoAgentsWithStatus(deps)).agents
}

/** The list plus mxd's fail-closed ratchet state (MXDAGENTSOCKID1106: the owner sees it, Samu 71344 (1)), why an agent
 *  did not start, and whether mxd says how the agents stand now. */
export async function listGromzoAgentsWithStatus(deps: GromzoAgentDeps): Promise<{ agents: GromzoAgentRow[], ratchetUnreadable: boolean, stops: AgentStop[], mxd: MxdAgentsState }> {
  const facts: Awaited<ReturnType<NonNullable<GromzoAgentDeps['statusFacts']>>> = deps.statusFacts ? await deps.statusFacts() : { held: await deps.held(), protection: null, stops: [], main: null }
  const held = facts.held
  const heldAs = (slug: string): HeldName | undefined => heldNameIn(facts, slug)
  const prot = facts.protection
  const now = deps.now()
  dropExpired(now)
  // GAGENTAUTHHONESTY1218: a pane capture per row only where it is read (the main row, a row switched on).
  const signalsOf = (slug: string, wanted: boolean): Pick<GromzoAgentRow, 'needsReauth' | 'channelDown' | 'mainPane'> => {
    const s = wanted && deps.paneSignals ? deps.paneSignals(slug) : null
    return {
      needsReauth: s ? s.needsReauth : null, channelDown: s ? s.channelDown : null,
      mainPane: slug === MAIN_AGENT_ID ? s?.mainPane ?? 'unknown' : null,
    }
  }
  const build = (): GromzoAgentRow[] => {
    // GROMZOMAINAGENT1106: the main row shows what is there (the .env id, mxd's held list, a pending consent,
    // the launch side), no longer a fixed "always on Gromzo".
    const rows: GromzoAgentRow[] = [{
      slug: MAIN_AGENT_ID, name: deps.displayName(MAIN_AGENT_ID), gromzoName: heldAs(MAIN_AGENT_ID)?.name ?? defaultGromzoName(MAIN_AGENT_ID, deps), main: true,
      gromzo: deps.readFlag(MAIN_AGENT_ID), running: deps.isRunning(MAIN_AGENT_ID), held: held.has(MAIN_AGENT_ID),
      heldRename: heldAs(MAIN_AGENT_ID)?.rename === true,
      avatarProblem: null, pendingUntil: pending.get(MAIN_AGENT_ID)?.expiresAt ?? null,
      mainLaunch: deps.mainLaunchState ? deps.mainLaunchState(facts.main) : 'idle',
      mainLogin: deps.mainLogin ? deps.mainLogin() : 'unknown',
      protection: protectionOf(MAIN_AGENT_ID, deps.readFlag(MAIN_AGENT_ID), prot, now),
      lastResult: lastResultOf(MAIN_AGENT_ID, now),
      ...signalsOf(MAIN_AGENT_ID, true),
      badSlug: !MXD_AGENT_SLUG_RE.test(MAIN_AGENT_ID),
    }]
    for (const slug of [...deps.agents()].sort()) {
      if (slug === MAIN_AGENT_ID) continue
      rows.push({
        slug,
        name: deps.displayName(slug),
        gromzoName: heldAs(slug)?.name ?? defaultGromzoName(slug, deps),
        main: false,
        gromzo: deps.readFlag(slug),
        running: deps.isRunning(slug),
        held: held.has(slug),
        heldRename: heldAs(slug)?.rename === true,
        avatarProblem: deps.avatarProblem(slug),
        pendingUntil: pending.get(slug)?.expiresAt ?? null,
        mainLaunch: null,
        mainLogin: null,
        protection: protectionOf(slug, deps.readFlag(slug), prot, now),
        lastResult: lastResultOf(slug, now),
        ...signalsOf(slug, deps.readFlag(slug)),
        badSlug: !MXD_AGENT_SLUG_RE.test(slug),
      })
    }
    return rows
  }
  return { agents: deps.batch ? deps.batch(build) : build(), ratchetUnreadable: prot?.ratchetUnreadable === true, stops: facts.stops ?? [], mxd: mxdAgentsState(facts.mxd, now) }
}

/**
 * Switch on: the owner's consent first (in the app); the flag only after mxd added the agent.
 * GROMZONAMETAKEN1106: `name` is the owner's choice for Gromzo (after a name_taken); absent, the name mxd lists a held
 * agent under, and the default name for any other.
 * A name outside the controller's rule makes no mxd call (bad_display_name, the controller's own code).
 */
export async function enableGromzoAgent(slug: string, deps: GromzoAgentDeps, name?: string): Promise<GromzoAgentOutcome> {
  const refused = slugRefusal(slug, deps, true)
  if (refused) return { ok: false, code: refused }
  // The main agent's launch side stopped (the plugin or the .env): "on" would start nothing and leave the failure there,
  // so mxd is asked. An agent it lists runs the launch side again (agent_exists, below); any other needs the owner's consent.
  const launch = slug === MAIN_AGENT_ID ? deps.mainLaunchState?.() : undefined
  const launchStopped = launch === 'marketplace_failed' || launch === 'env_failed'
  const facts: { held: Set<string>, heldNames?: Map<string, HeldName>, mxd?: MxdAnswer } = deps.statusFacts ? await deps.statusFacts() : { held: await deps.held() }
  const heldAs = heldNameIn(facts, slug)
  const silent = facts.mxd?.state === 'silent' ? facts.mxd.code : null
  if (silent === null && deps.readFlag(slug) && !launchStopped && !facts.held.has(slug)) {
    // It runs: an earlier request's refusal no longer says anything about it (checkGromzoAgent answers that first).
    lastResult.delete(slug)
    return { ok: true, state: 'on' }
  }
  const now = deps.now()
  dropExpired(now)
  const waiting = pending.get(slug)
  if (waiting) return { ok: true, state: 'pending', expiresIn: Math.max(1, Math.round((waiting.expiresAt - now) / 1000)) }
  if (pending.size > 0) return { ok: false, code: 'add_in_progress' }
  // HELDMXDSILENT0102: without mxd's answer nobody knows whether the agent is held or runs, so this is not "on", and
  // mxd is not asked to add it either: coming back in between, it would say agent_exists for a main agent that runs,
  // and that restarts the main conversation (below).
  if (silent !== null) return { ok: false, code: silent }
  lastResult.delete(slug)
  const wanted = name === undefined ? heldAs?.name ?? defaultGromzoName(slug, deps) : name.trim()
  if (!GROMZO_NAME_RE.test(wanted)) return { ok: false, code: 'bad_display_name' }
  const r = await requestAgentAdd(deps.call, slug, wanted)
  // mxd said how it lists this held agent, and still refused: what it said a moment ago no longer holds (the agent
  // started meanwhile, or mxd takes no other name for it any more). Nobody was asked, so this is never "added".
  if (!r.ok && r.code === 'agent_exists' && heldAs) return { ok: false, code: 'held_changed' }
  // mxd's own check says bad_agent (reserved) or bad_request (not a name) for the id and the name alike. It lists this
  // agent already, so here it is the name the owner typed.
  if (!r.ok && heldAs && name !== undefined && (r.code === 'bad_agent' || r.code === 'bad_request')) {
    return { ok: false, code: r.code === 'bad_agent' ? 'reserved_name' : 'bad_display_name' }
  }
  // HELDMAINOK1231: an mxd that does not say the name asks the owner again for a held agent only under the one it lists
  // (marveen-mxd main.rs is_held). After a rename it answers agent_exists for one that is still held: nobody was asked,
  // nothing changed.
  if (!r.ok && r.code === 'agent_exists' && slug === MAIN_AGENT_ID && (facts.held.has(slug) || (await deps.held()).has(slug))) return { ok: false, code: 'held_renamed' }
  // GROMZOMAINAGENT1106: mxd already lists the main agent (its config agent, or an earlier consent whose
  // launch side failed). No second consent: the launch side runs again (marketplace, .env id, restart).
  // GROMZONAMETAKEN1106 (Dani 71877): not when the owner typed a name. mxd keeps the name it lists, so "added" would
  // drop the typed one without a word; the owner gets agent_exists instead.
  if (!r.ok && r.code === 'agent_exists' && slug === MAIN_AGENT_ID && name === undefined) {
    deps.writeFlag(slug, true)
    deps.restartOne(slug)
    return { ok: true, state: 'added' }
  }
  // GTWOMACHNAME1231: the main agent keeps name_taken. The Bridge's wizard switches it on through this same path, and
  // the Bridges already out know only that code.
  if (!r.ok && r.code === 'name_taken_elsewhere' && slug === MAIN_AGENT_ID) return { ok: false, code: 'name_taken' }
  if (!r.ok) return { ok: false, code: r.code }
  setPending(slug, { consentId: r.consentId, expiresAt: now + r.expiresIn * 1000, startedAt: now, held: facts.held.has(slug) })
  return { ok: true, state: 'pending', expiresIn: r.expiresIn }
}

/** A final answer after which the agent still waits for an approval: a name refused, or the request itself over. */
function endedWithoutAdding(o: GromzoAgentOutcome): boolean {
  if (o.ok) return o.state === 'refused' || o.state === 'expired' || o.state === 'used'
  return o.code === 'consent_mismatch' || GROMZO_NAME_CODES.includes(o.code)
}

/** The pending consent of `slug` (the id is the server's own, never the client's). */
export async function checkGromzoAgent(slug: string, deps: GromzoAgentDeps): Promise<GromzoAgentOutcome> {
  const refused = slugRefusal(slug, deps, true)
  if (refused) return { ok: false, code: refused }
  const now = deps.now()
  dropExpired(now)
  const p = pending.get(slug)
  if (!p) {
    const last = lastResult.get(slug)
    // A request that ended without adding the agent comes before the flag: a held agent's flag is on, and "on" would
    // hide the answer (HELDREFUSED0102). Not held_changed: that agent started meanwhile, so "on" is true.
    if (last && now - last.at < LAST_RESULT_TTL_MS && endedWithoutAdding(last.outcome)) return last.outcome
    if (deps.readFlag(slug)) return { ok: true, state: 'on' }
    // D1: the final answer the server's watcher got (or this panel's earlier check), within the hour.
    if (last && now - last.at < LAST_RESULT_TTL_MS) return last.outcome
    return { ok: false, code: 'no_pending' }
  }
  const stillPending: GromzoAgentOutcome = { ok: true, state: 'pending', expiresIn: Math.max(1, Math.round((p.expiresAt - now) / 1000)) }
  // One check at a time: the panel's poll and the server's watcher never ask mxd together.
  if (checking) return stillPending
  if (p.verifyUntil !== undefined) return verifyUsed(slug, p, deps, now, stillPending)
  if (lastCheckAt !== 0 && now - lastCheckAt < CHECK_GAP_MS) return stillPending
  // D1 expiry edge: past the local expiry this is the final check; mxd's answer decides, not the local clock.
  const lapsed = now >= p.expiresAt
  lastCheckAt = now
  checking = true
  let r: Awaited<ReturnType<typeof checkAgentAdd>>
  try { r = await checkAgentAdd(deps.call, p.consentId) } finally { checking = false }
  // too_soon: mxd's own gap (another caller, a clock step); nothing was asked, so the consent is still pending.
  if (!r.ok && r.code === 'too_soon') return stillPending
  // The name was taken between the request and the approval, or the agent came up under its listed name meanwhile
  // (agent_exists): this consent cannot add it any more, and kept as pending it would block the next request until it
  // lapses. For an agent that was held when it was asked, agent_exists is held_changed here too; whether it was is kept
  // with the consent, because mxd no longer lists it as held by now.
  if (!r.ok && (r.code === 'agent_exists' || GROMZO_NAME_CODES.includes(r.code))) {
    dropPending(slug)
    return remember(slug, { ok: false, code: r.code === 'agent_exists' && p.held ? 'held_changed' : r.code }, now)
  }
  // Any other failure (mxd reloading or down, rate_limited, a refused pair) keeps the consent: the next check asks
  // again (past the expiry until the final-check window ends, dropExpired).
  if (!r.ok) return { ok: false, code: r.code }
  // Still pending at mxd after the local expiry: nobody approved in time.
  if (r.state === 'pending') return lapsed ? expire(slug, now, 'pending_after_expiry') : stillPending
  if (r.state === 'expired') return expire(slug, now, 'mxd_expired')
  // D1: "used" is not the end: a check whose reply was lost (mxd reloads right after it adds) spent the consent and
  // added the agent. Look for it in mxd's status for a while before the answer is final.
  if (r.state === 'used') {
    setPending(slug, { ...p, verifyUntil: now + USED_VERIFY_MS })
    return stillPending
  }
  dropPending(slug)
  if (r.state !== 'added') return remember(slug, { ok: true, state: r.state }, now)
  if (r.slug !== slug) return remember(slug, { ok: false, code: 'consent_mismatch', added: r.slug }, now)
  deps.writeFlag(slug, true)
  deps.restartOne(slug)
  return remember(slug, { ok: true, state: 'added' }, now)
}

/** D1: after "used", the agent counts as added once mxd runs it and did not hold it back (its own dash status, no
 *  side effect: agent_add would ask the owner again for a held agent). Past USED_VERIFY_MS the answer stays "used". */
async function verifyUsed(slug: string, p: PendingConsent, deps: GromzoAgentDeps, now: number, stillPending: GromzoAgentOutcome): Promise<GromzoAgentOutcome> {
  if (now > (p.verifyUntil as number)) {
    dropPending(slug)
    return remember(slug, { ok: true, state: 'used' }, now)
  }
  if (!deps.statusFacts) return stillPending
  checking = true
  let facts: Awaited<ReturnType<NonNullable<GromzoAgentDeps['statusFacts']>>>
  try { facts = await deps.statusFacts() } finally { checking = false }
  const running = facts.protection?.running
  if (!running || !running.has(slug) || facts.held.has(slug)) return stillPending
  dropPending(slug)
  deps.writeFlag(slug, true)
  deps.restartOne(slug)
  return remember(slug, { ok: true, state: 'added' }, now)
}

/** Switch off: mxd takes the agent off its list; only then the flag goes. */
export async function disableGromzoAgent(slug: string, deps: GromzoAgentDeps): Promise<GromzoAgentOutcome> {
  const refused = slugRefusal(slug, deps, true)
  if (refused) return { ok: false, code: refused }
  // GROMZOMAINAGENT1106: the main agent's switch-off takes only its launch side back (the .env id, a restart).
  // mxd keeps it: phase 1 never removes the main agent there (the Decisions room depends on it in phase 2).
  if (slug === MAIN_AGENT_ID) {
    dropPending(slug)
    lastResult.delete(slug)
    deps.writeFlag(slug, false)
    deps.restartOne(slug)
    return { ok: true, state: 'removed' }
  }
  const r = await requestAgentRemove(deps.call, slug)
  // unknown_agent: mxd does not list it, so it is off there already; the flag follows.
  if (!r.ok && r.code !== 'unknown_agent') return { ok: false, code: r.code }
  dropPending(slug)
  lastResult.delete(slug)
  deps.writeFlag(slug, false)
  deps.restartOne(slug)
  return { ok: true, state: 'removed' }
}

/** Sends the agent's dashboard picture to Gromzo (mxd agent_avatar): after an add (the agent's file), or after the
 *  owner saved a new one on the dashboard (GAVATARPUSH1223: `saved`, the very bytes of that save). The slug is checked
 *  first; the file is read only for a slug that passed. A failure is only that: it never undoes the add or the save.
 *  There is no other path: a picture the agent writes into its own folder later is never sent automatically
 *  (Dani 64587, Samu 64633). */
export async function sendGromzoAvatar(slug: string, deps: GromzoAgentDeps, saved?: Buffer): Promise<GromzoAgentOutcome> {
  const refused = slugRefusal(slug, deps)
  if (refused) return { ok: false, code: refused }
  const img = saved ? checkAvatarBytes(saved) : deps.readAvatar(slug)
  if (!img.ok) return { ok: false, code: img.code }
  const r = await requestAgentAvatar(deps.call, slug, img.bytes)
  if (!r.ok) return { ok: false, code: r.code }
  return { ok: true, state: 'avatar_sent', applied: r.applied, pending: r.pending, bytes: img.bytes.length }
}
