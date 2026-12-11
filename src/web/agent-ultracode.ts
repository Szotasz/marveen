// Ultracode per agent, owner-toggled, with an expiry (AGENTEFFORT1211).
//
// WHAT ULTRACODE IS (measured in the installed Claude Code 2.1.332 binary, 2026-12-11, read with grep, no claude run):
// not an effort level but a session MODE on top of any level -- "standing dynamic-workflow orchestration at any effort
// level". While it is on, the model is told to "author and run a workflow for every substantive task by default", so
// every turn can fan out into several sub-agents. That is the cost risk this module is built around:
//
//   - OFF BY DEFAULT, PER AGENT, OWNER ONLY. Nothing here turns it on by itself. The only switch is the owner's
//     `/model <agent> ultracode on [<idő>|keep]`, a WRITE command: Telegram owner chat + inbound evidence (routes/
//     commands.ts). Scheduled heartbeats, audits and briefs that reach the agent while it is on run in ultracode too.
//   - EXPIRES. Without a time it is 2 hours (the /model hold default); `keep` is the explicit "until I turn it off".
//     At expiry the sweep turns it off and tells the owner.
//   - SESSION ONLY, NEVER WRITTEN INTO A SETTINGS FILE. Claude Code reads a settings key `ultracode` at session start,
//     but this module does not write it: a second --settings flag would replace the bash-sandbox one, and the main
//     agent's config root may be the shared ~/.claude (or symlinks into it). Instead the switch is typed into the
//     running session (`/effort ultracode on|off`, the CLI's own toggle, "this session only"), and the sweep types it
//     again after a restart while the window is still open. A restart therefore drops it until the next sweep (minutes):
//     the safe direction.
//   - NEEDS dynamic workflows and a model that supports it. Without them the CLI answers "Ultracode needs dynamic
//     workflows turned on" / "Ultracode isn't available on <model>"; that answer is read back from the pane, the entry
//     is dropped and the owner gets the CLI's words.
//
// State: store/agent-ultracode.json, { <agent>: UltracodeEntry }. A busy session is never typed into: the entry waits
// and the sweep (the main sweep cadence, plus a one-shot timer at the earliest expiry) retries.

import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { STORE_DIR, APP_TZ } from '../config.js'
import { logger } from '../logger.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { AGENT_NAME_RE } from '../config-registry.js'

export const ULTRACODE_FILE = join(STORE_DIR, 'agent-ultracode.json')
export const ULTRACODE_DEFAULT_MINUTES = 120
export const ULTRACODE_BLOCK_ALERT_MS = 30 * 60_000

export interface UltracodeEntry {
  /** true: the owner wants it on (until `until`); false: it is being turned off (waits for a quiet session). */
  on: boolean
  /** epoch ms; null = `keep` (until the owner turns it off). */
  until: number | null
  set_at: number
  /** epoch ms of the last `/effort ultracode on` typed into the session; null = not yet in this window. */
  applied_at: number | null
  /** The off came from the expiry (the owner is told when it lands), not from the owner's command. */
  expired: boolean
  blocked_since: number | null
  block_alert_at: number | null
}

export type UltracodeState = Record<string, UltracodeEntry>

export function readUltracodeState(file: string = ULTRACODE_FILE): { state: UltracodeState; error?: string } {
  if (!existsSync(file)) return { state: {} }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: {}, error: 'nem objektum' }
    const out: UltracodeState = {}
    for (const [name, v] of Object.entries(raw as Record<string, Partial<UltracodeEntry>>)) {
      // The names end up in a tmux target; the file is not the owner's words.
      if (!AGENT_NAME_RE.test(name) || !v || typeof v !== 'object') continue
      const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null)
      if (typeof v.on !== 'boolean') continue
      out[name] = {
        on: v.on,
        until: num(v.until),
        set_at: num(v.set_at) ?? 0,
        applied_at: num(v.applied_at),
        expired: v.expired === true,
        blocked_since: num(v.blocked_since),
        block_alert_at: num(v.block_alert_at),
      }
    }
    return { state: out }
  } catch (err) {
    return { state: {}, error: err instanceof Error ? err.message : String(err) }
  }
}

export function writeUltracodeState(state: UltracodeState, file: string = ULTRACODE_FILE): void {
  mkdirSync(dirname(file), { recursive: true })
  atomicWriteFileSync(file, JSON.stringify(state, null, 2) + '\n')
}

/** Is ultracode wanted for this agent right now (on, and not past its end)? */
export function ultracodeActive(e: UltracodeEntry | undefined, nowMs: number): boolean {
  return !!e && e.on && (e.until === null || nowMs < e.until)
}

// ---- the CLI's answers (2.1.332), read back from the pane ---------------------------------------------------------

/** The CLI's answer lines for /effort ultracode on|off, counted before and after our send. */
const ACK_ON = /Ultracode on \(this session only\)/g
const ACK_OFF = /Ultracode off\. Effort stays/g
const REFUSED = /Ultracode (?:needs dynamic workflows turned on|isn't available on [^\n.]*)/g

function count(re: RegExp, pane: string): number {
  return (pane.match(re) ?? []).length
}

function lastMatch(re: RegExp, pane: string): string | null {
  const all = pane.match(re)
  return all && all.length ? all[all.length - 1].replace(/\s+/g, ' ').trim() : null
}

export type LiveOutcome =
  | { kind: 'applied' }
  | { kind: 'unconfirmed' }
  | { kind: 'refused'; why: string }
  | { kind: 'busy'; reason: string }
  | { kind: 'not-running' }
  | { kind: 'remote' }

export interface UltracodeDeps {
  now: () => number
  file: string
  /** 'remote': runs on another host, its pane is not ours to type into. */
  runState: (agent: string) => 'running' | 'stopped' | 'remote'
  /** Session start, epoch ms; null when unknown. */
  runningSince: (agent: string) => number | null
  quiet: (agent: string, nowMs: number) => { quiet: true } | { quiet: false; reason: string }
  send: (agent: string, command: string) => Promise<void>
  pane: (agent: string) => string | null
  sleep: (ms: number) => Promise<void>
  notify: (text: string) => Promise<boolean>
  humanBusy: (reason: string) => string
  /** Arm (earliest expiry, ms) or disarm (null) the one-shot expiry timer. */
  scheduleExpiry: (untilMs: number | null) => void
  /** Scheduled tasks that wake this agent (names), for the "these run in ultracode too" warning. */
  scheduledTasksFor: (agent: string) => string[]
}

const ACK_WAIT_MS = 3000
const ACK_STEP_MS = 250

/** Types `/effort ultracode on|off` into a quiet session and reads the CLI's answer back (bounded wait). */
export async function applyLive(agent: string, on: boolean, deps: UltracodeDeps): Promise<LiveOutcome> {
  const rs = deps.runState(agent)
  if (rs === 'remote') return { kind: 'remote' }
  if (rs !== 'running') return { kind: 'not-running' }
  const verdict = deps.quiet(agent, deps.now())
  if (!verdict.quiet) return { kind: 'busy', reason: verdict.reason }
  const ack = on ? ACK_ON : ACK_OFF
  const before = deps.pane(agent)
  const ackBefore = before === null ? null : count(ack, before)
  const refBefore = before === null ? null : count(REFUSED, before)
  await deps.send(agent, `/effort ultracode ${on ? 'on' : 'off'}`)
  if (ackBefore === null || refBefore === null) return { kind: 'unconfirmed' }
  for (let waited = 0; waited < ACK_WAIT_MS; waited += ACK_STEP_MS) {
    await deps.sleep(ACK_STEP_MS)
    const pane = deps.pane(agent)
    if (pane === null) continue
    if (count(ack, pane) > ackBefore) return { kind: 'applied' }
    if (on && count(REFUSED, pane) > refBefore) return { kind: 'refused', why: lastMatch(REFUSED, pane) ?? '' }
  }
  return { kind: 'unconfirmed' }
}

// ---- owner-facing text --------------------------------------------------------------------------------------------

// The install's zone (APP_TZ), never a literal one (no-hardcoded-install-zone.test.ts). "16:20" when the end is on the
// same day as `nowMs`, "12. 13. 16:20" otherwise (a window may run up to 7 days).
function dayClock(ms: number): string {
  return new Intl.DateTimeFormat('hu-HU', { timeZone: APP_TZ, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms))
}

function untilText(e: UltracodeEntry, nowMs: number): string {
  if (e.until === null) return 'kikapcsolásig (keep)'
  const end = dayClock(e.until)
  return `${end.slice(0, -5) === dayClock(nowMs).slice(0, -5) ? end.slice(-5) : end}-ig`
}

function scheduledWarning(agent: string, deps: UltracodeDeps): string | null {
  const tasks = deps.scheduledTasksFor(agent)
  if (tasks.length === 0) return null
  const shown = tasks.slice(0, 5).join(', ') + (tasks.length > 5 ? ` és még ${tasks.length - 5}` : '')
  return `Figyelem: ${tasks.length} ütemezett feladat ébreszti (${shown}); ultracode alatt ezek is indíthatnak több-ügynökös workflow-t.`
}

/** What happened, for a caller that renders its own text (the dashboard); `text` is the owner-chat reply. */
export type UltracodeKind = 'applied' | 'unconfirmed' | 'kept' | 'busy' | 'not-running' | 'refused' | 'remote' | 'unreadable'
export interface UltracodeResult { ok: boolean; kind: UltracodeKind; text: string; why?: string }

function earliestExpiry(state: UltracodeState): number | null {
  const ends = Object.values(state).filter((e) => e.on && e.until !== null).map((e) => e.until as number)
  return ends.length ? Math.min(...ends) : null
}

function save(state: UltracodeState, deps: UltracodeDeps): void {
  writeUltracodeState(state, deps.file)
  deps.scheduleExpiry(earliestExpiry(state))
}

// ---- /model <agent> ultracode on|off ------------------------------------------------------------------------------

export async function ultracodeOn(agent: string, minutes: number | 'keep' | undefined, deps: UltracodeDeps): Promise<UltracodeResult> {
  const now = deps.now()
  const { state, error } = readUltracodeState(deps.file)
  if (error) return { ok: false, kind: 'unreadable', text: `Nem kapcsoltam be: az agent-ultracode.json olvashatatlan (${error}).` }
  const until = minutes === 'keep' ? null : now + (minutes ?? ULTRACODE_DEFAULT_MINUTES) * 60_000
  const prev = state[agent]
  // Already typed into the session that runs now, in an open window: no second send, only the new end.
  const since = deps.runningSince(agent)
  const keep = ultracodeActive(prev, now) && prev!.applied_at !== null && (since === null || since <= prev!.applied_at)
  const entry: UltracodeEntry = {
    on: true, until, set_at: now,
    applied_at: keep ? prev!.applied_at : null,
    expired: false, blocked_since: null, block_alert_at: null,
  }
  state[agent] = entry
  save(state, deps)
  const lines: string[] = []
  let kind: UltracodeKind = 'kept'
  if (entry.applied_at !== null) {
    lines.push(`Ultracode marad: ${agent}, mostantól ${untilText(entry, now)}.`)
  } else {
    const out = await applyLive(agent, true, deps)
    if (out.kind === 'refused' || out.kind === 'remote') {
      delete state[agent]
      save(state, deps)
      return {
        ok: false,
        kind: out.kind,
        ...(out.kind === 'refused' ? { why: out.why } : {}),
        text: out.kind === 'remote'
          ? `Nem kapcsoltam be: ${agent} távoli gépen fut, a munkamenetébe innen nem gépelek.`
          : `Nem kapcsoltam be: a Claude Code elutasította (${out.why || 'nincs indoklás'}). A dinamikus workflow-kat a ${agent} Claude Code-jában kell engedélyezni (/config).`,
      }
    }
    kind = out.kind
    if (out.kind === 'applied' || out.kind === 'unconfirmed') {
      state[agent] = { ...entry, applied_at: deps.now() }
      save(state, deps)
      lines.push(out.kind === 'applied'
        ? `Ultracode bekapcsolva: ${agent}, ${untilText(entry, now)}.`
        : `Ultracode elküldve: ${agent}, ${untilText(entry, now)} (a Claude Code még nem igazolta vissza).`)
    } else if (out.kind === 'busy') {
      lines.push(`Elmentve: ${agent} ${deps.humanBusy(out.reason)}; amint szabad, bekapcsolom (${untilText(entry, now)}), és szólok.`)
    } else {
      lines.push(`Elmentve: ${agent} most nem fut; amikor elindul, bekapcsolom (${untilText(entry, now)}).`)
    }
  }
  if (until !== null) lines.push('Lejáratkor kikapcsolom, és szólok.')
  else lines.push(`Kikapcsolás: /model ${agent} ultracode off`)
  const warn = scheduledWarning(agent, deps)
  if (warn) lines.push(warn)
  return { ok: true, kind, text: lines.join('\n') }
}

export async function ultracodeOff(agent: string, deps: UltracodeDeps): Promise<UltracodeResult> {
  const { state, error } = readUltracodeState(deps.file)
  if (error) return { ok: false, kind: 'unreadable', text: `Nem kapcsoltam ki: az agent-ultracode.json olvashatatlan (${error}).` }
  const prev = state[agent]
  // Typed even without an entry: the owner may have turned it on by hand in the session.
  state[agent] = { on: false, until: null, set_at: prev?.set_at ?? deps.now(), applied_at: prev?.applied_at ?? null, expired: false, blocked_since: null, block_alert_at: null }
  save(state, deps)
  const out = await applyLive(agent, false, deps)
  if (out.kind === 'busy') {
    return { ok: true, kind: 'busy', text: `Kikapcsolás elmentve: ${agent} ${deps.humanBusy(out.reason)}; amint szabad, kikapcsolom, és szólok.` }
  }
  delete state[agent]
  save(state, deps)
  if (out.kind === 'applied') return { ok: true, kind: 'applied', text: `Ultracode kikapcsolva: ${agent}.` }
  if (out.kind === 'unconfirmed') return { ok: true, kind: 'unconfirmed', text: `Ultracode kikapcsolás elküldve: ${agent} (a Claude Code még nem igazolta vissza).` }
  if (out.kind === 'remote') return { ok: true, kind: 'remote', text: `${agent} távoli gépen fut: a munkamenetébe nem gépelek; a bejegyzést töröltem, újraindulás után nem kapcsolom vissza.` }
  return { ok: true, kind: 'not-running', text: `Ultracode ki: ${agent} most nem fut, indulás után sem kapcsolom be.` }
}

/** The structured state for the dashboard (it renders its own, translated text): null when it is off. */
export interface UltracodeView {
  /** The owner wants it on and the window is open. */
  on: boolean
  /** epoch ms; null = keep (or an off in progress). */
  until: number | null
  /** Typed into the session in this window; false = waits for a quiet or running session. */
  applied: boolean
  /** An off (the owner's, or the expiry's) waits for a quiet session. */
  offPending: boolean
}

export function ultracodeView(agent: string, nowMs: number, file: string = ULTRACODE_FILE): UltracodeView | null {
  const e = readUltracodeState(file).state[agent]
  if (!e) return null
  const on = ultracodeActive(e, nowMs)
  return { on, until: on ? e.until : null, applied: e.applied_at !== null, offPending: !on }
}

/** One line for /model <agent>: null when it is off. */
export function ultracodeStatusLine(agent: string, nowMs: number, file: string = ULTRACODE_FILE): string | null {
  const e = readUltracodeState(file).state[agent]
  if (!e) return null
  if (!e.on) return 'kikapcsolás folyamatban (a munkamenet foglalt)'
  if (!ultracodeActive(e, nowMs)) return 'lejárt, kikapcsolás folyamatban'
  return `be, ${untilText(e, nowMs)}${e.applied_at === null ? ' (még nincs begépelve: a munkamenet foglalt vagy nem fut)' : ''}`
}

// ---- the sweep (main sweep cadence + the expiry timer) -------------------------------------------------------------

let sweeping = false

export async function sweepUltracode(nowMs: number, deps: UltracodeDeps): Promise<void> {
  if (sweeping) return
  sweeping = true
  try { await sweepOnce(nowMs, deps) } finally { sweeping = false }
}

async function sweepOnce(nowMs: number, deps: UltracodeDeps): Promise<void> {
  const { state, error } = readUltracodeState(deps.file)
  if (error) {
    logger.warn({ file: deps.file, error }, 'agent-ultracode: state file unreadable, nothing swept (fix or delete the file)')
    return
  }
  let dirty = false
  for (const [agent, e0] of Object.entries(state)) {
    let e = e0
    // Expiry: the window is over, turn it off.
    if (e.on && e.until !== null && nowMs >= e.until) {
      e = { ...e, on: false, expired: true, blocked_since: null, block_alert_at: null }
      state[agent] = e
      dirty = true
    }
    const since = deps.runningSince(agent)
    // The session typed into is still the one running (a restart after applied_at drops a session-only mode).
    const appliedHere = e.applied_at !== null && (since === null || since <= e.applied_at)
    if (e.on) {
      if (appliedHere) continue
      const out = await applyLive(agent, true, deps)
      if (out.kind === 'applied' || out.kind === 'unconfirmed') {
        const deferred = e.applied_at === null
        state[agent] = { ...e, applied_at: deps.now(), blocked_since: null }
        dirty = true
        if (deferred) await deps.notify(`Ultracode bekapcsolva: ${agent}, ${untilText(e, nowMs)}${out.kind === 'unconfirmed' ? ' (a Claude Code nem igazolta vissza)' : ''}.`)
        else logger.info({ agent }, 'agent-ultracode: re-applied after a session restart')
      } else if (out.kind === 'refused' || out.kind === 'remote') {
        delete state[agent]
        dirty = true
        await deps.notify(`Ultracode nem kapcsolható be: ${agent} (${out.kind === 'remote' ? 'távoli gépen fut' : out.why || 'a Claude Code elutasította'}). A bejegyzést töröltem.`)
      }
      // busy / not-running: the next sweep tries again; the window keeps running.
      continue
    }
    // Off (the owner's or the expiry's): only a session that got the on needs the off typed.
    if (!appliedHere || deps.runState(agent) !== 'running') {
      delete state[agent]
      dirty = true
      if (e.expired) await deps.notify(`Ultracode lejárt: ${agent}, kikapcsolva${appliedHere ? '' : ' (a munkamenet közben újraindult vagy nem fut)'}.`)
      continue
    }
    const out = await applyLive(agent, false, deps)
    if (out.kind === 'busy') {
      const blocked = e.blocked_since ?? nowMs
      const alertDue = nowMs - blocked >= ULTRACODE_BLOCK_ALERT_MS && e.block_alert_at === null
      state[agent] = { ...e, blocked_since: blocked, block_alert_at: alertDue ? nowMs : e.block_alert_at }
      dirty = true
      if (alertDue) await deps.notify(`Ultracode: ${agent} kikapcsolása ${Math.round((nowMs - blocked) / 60_000)} perce vár, mert a munkamenet foglalt (${deps.humanBusy(out.reason)}). Amint szabad, kikapcsolom.`)
      continue
    }
    delete state[agent]
    dirty = true
    if (e.expired || e.blocked_since !== null) {
      await deps.notify(`Ultracode ${e.expired ? 'lejárt' : 'ki'}: ${agent}, kikapcsolva${out.kind === 'unconfirmed' ? ' (a Claude Code nem igazolta vissza)' : ''}.`)
    }
  }
  if (dirty) save(state, deps)
  else deps.scheduleExpiry(earliestExpiry(state))
}

export function _resetUltracodeForTest(): void {
  sweeping = false
}
