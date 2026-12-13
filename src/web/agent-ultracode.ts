// Ultracode per agent, owner-toggled, with an expiry (AGENTEFFORT1211).
//
// WHAT ULTRACODE IS (measured in the installed Claude Code 2.1.332 binary, 2026-12-11, read with grep, no claude run):
// not an effort level but a session MODE on top of any level -- "standing dynamic-workflow orchestration at any effort
// level". While it is on, the model is told to "author and run a workflow for every substantive task by default", so
// every turn can fan out into several sub-agents. That is the cost risk this module is built around:
//
//   - OFF BY DEFAULT, PER AGENT, OWNER ONLY. Nothing here turns it on by itself. The switches are the owner's
//     `/model <agent> ultracode on [<idő>|keep]` (a WRITE command: Telegram owner chat + inbound evidence, routes/
//     commands.ts) and the dashboard toggle (PUT /api/agents/:name/ultracode, owner session). Scheduled heartbeats,
//     audits and briefs that reach the agent while it is on run in ultracode too.
//   - EXPIRES. Without a time it is 2 hours (the /model hold default); `keep` is the explicit "until I turn it off".
//     At expiry the sweep turns it off and tells the owner.
//   - SESSION ONLY, NEVER WRITTEN INTO A SETTINGS FILE. Claude Code reads a settings key `ultracode` at session start,
//     but this module does not write it: a second --settings flag would replace the bash-sandbox one, and the main
//     agent's config root may be the shared ~/.claude (or symlinks into it). Instead the switch is typed into the
//     running session (`/effort ultracode on|off`, the CLI's own toggle, "this session only"), and the sweep types it
//     again after a restart while the window is still open. A restart therefore drops it until the next sweep (minutes):
//     the safe direction. "The same session" is the pane PROCESS (pane pid + its start time, UltracodeDeps.sessionId),
//     not the tmux session: the main agent is restarted with `respawn-pane -k`, which keeps the session.
//   - NEEDS dynamic workflows and a model that supports it. Without them the CLI answers "Ultracode needs dynamic
//     workflows turned on" / "Ultracode isn't available on <model>"; that answer is read back from the pane, the entry
//     is dropped and the owner gets the CLI's words.
//
// State: store/agent-ultracode.json, { <agent>: UltracodeEntry }. A busy session is never typed into: the entry waits
// and the sweep (the main sweep cadence, plus a one-shot timer at the earliest expiry) retries.
//
// ONE WRITER AT A TIME (review round, race.ts / race2.ts): every operation on the file (an owner on, an owner off, a
// sweep) runs under one in-process lock, start to end, including the typing and the answer read (a few seconds at
// most per agent), and every write re-reads the file right before it (mutate()), so an operation never writes back a
// snapshot it read before an await. The owner notices of a sweep are sent after the lock is released.
//
// AN UNREADABLE FILE (corrupt.ts) is never overwritten, and AN UNWRITABLE ONE (read-only dir, full disk, permission
// drift; review round 2) cannot be: either way an off (the owner's or the expiry's) is still typed, and kept IN MEMORY
// (memOffs) until the file can be written again, so a restart in between does not bring the on back; an on is refused
// (it could never expire); the status says "unknown" (unreadable) or follows the in-memory off; the expiry timer is never
// re-armed in the past (that was a ~1/s sweep loop), it backs off (ULTRACODE_RETRY_MS); and the owner is told once per
// distinct breakage.
//
// THE LOCK AND THE OWNER'S COMMANDS: a sweep holds the lock while it types (per agent: the session's send lane, up to
// ~60 s when a delivery is in it, the tmux call, and the 3 s answer read). An owner command that arrives meanwhile waits
// for it, so a chat command can outlast the command hook's 90 s deferred-dispatch limit (marveen-commands.py
// DEFERRED_DISPATCH_TIMEOUT) and get the hook's "maybe ran" reply although it still runs a little later. Documented,
// not changed: an owner on/off must not interleave its typing with a sweep's.

import { existsSync, readFileSync, mkdirSync, statSync } from 'node:fs'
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
  /** When this intent was set (epoch ms): the identity a later write checks before it touches the entry. */
  set_at: number
  /** epoch ms of the last `/effort ultracode on` typed into the session; null = not typed in this window. */
  applied_at: number | null
  /** The pane process it was typed into (UltracodeDeps.sessionId); null = unknown. */
  applied_session: string | null
  /** The owner asked for this off: it is typed once the session is idle, whatever we typed before (a hand-typed on). */
  owner_off: boolean
  /** The off came from the expiry (the owner is told when it lands). */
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
        applied_session: typeof v.applied_session === 'string' ? v.applied_session : null,
        owner_off: v.owner_off === true,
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

/**
 * Two pane-process identities ("<pid>:<start>") name the same session. A start time that could not be read ("<pid>:?",
 * e.g. a `ps` timeout) is compared by the pid alone, so an intermittent read failure does not look like a restart.
 */
export function sameSession(a: string, b: string): boolean {
  if (a === b) return true
  const split = (x: string): [string, string] => { const i = x.indexOf(':'); return i < 0 ? [x, '?'] : [x.slice(0, i), x.slice(i + 1)] }
  const [pa, sa] = split(a)
  const [pb, sb] = split(b)
  return pa === pb && (sa === '?' || sb === '?')
}

/** Typed into the pane process that runs now (an unknown identity on either side counts as the same). */
function appliedHere(e: UltracodeEntry, sessionId: string | null): boolean {
  return e.applied_at !== null && (e.applied_session === null || sessionId === null || sameSession(e.applied_session, sessionId))
}

/**
 * A process's start time in clock ticks since boot, from the text of /proc/<pid>/stat (Linux): field 22, counted after
 * the command name, which is in parentheses and may itself hold spaces or parentheses. Null when it is not one.
 */
export function startTicksFromProcStat(stat: string): string | null {
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  // fields[0] is field 3 (state), so field 22 (starttime) is fields[19]
  const v = fields[19]
  return v && /^\d+$/.test(v) ? v : null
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
  /** The pane process running now (pane pid + its start time): a respawn changes it. Null when unknown. */
  sessionId: (agent: string) => string | null
  /** The agent still exists (its entry is dropped otherwise, a `keep` one too). */
  exists: (agent: string) => boolean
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

// ---- one writer at a time -----------------------------------------------------------------------------------------

let lockTail: Promise<void> = Promise.resolve()

/** Runs fn after every earlier operation on the state file has finished (one in-process queue). */
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lockTail.then(fn)
  lockTail = run.then(() => undefined, () => undefined)
  return run
}

/** The back-off when an end is due but cannot be processed (an unwritable file, a send that keeps failing). */
export const ULTRACODE_RETRY_MS = 60_000

/**
 * When the expiry timer should fire: the earliest open window's end; an end already past (its expiry could not be
 * written down, or its entry keeps failing) and any in-memory off waiting to be typed or written back get a retry in
 * ULTRACODE_RETRY_MS, never a time in the past (the timer would fire at once, again and again).
 */
function nextArm(state: UltracodeState, nowMs: number, file: string): number | null {
  const mem = memOffs.get(file)
  let next: number | null = null
  const consider = (t: number) => { next = next === null ? t : Math.min(next, t) }
  for (const [agent, e] of Object.entries(state)) {
    if (!e.on || e.until === null || mem?.has(agent)) continue
    consider(e.until > nowMs ? e.until : nowMs + ULTRACODE_RETRY_MS)
  }
  if (mem && mem.size > 0) consider(nowMs + ULTRACODE_RETRY_MS)
  return next
}

type MutateResult = 'ok' | 'unreadable' | 'unwritable'

/** The last write failure per file (its fs code), for the owner notice; cleared by the next successful write. */
const writeFailure = new Map<string, string>()

/**
 * Re-reads the file, applies fn, writes it back and re-arms the timer. 'unreadable': nothing written (the file is not
 * overwritten); 'unwritable': the write failed (read-only dir, full disk), logged and remembered for the owner notice.
 */
function mutate(deps: UltracodeDeps, fn: (state: UltracodeState) => void): MutateResult {
  const { state, error } = readUltracodeState(deps.file)
  if (error) {
    logger.warn({ file: deps.file, error }, 'agent-ultracode: state file unreadable, not overwritten')
    return 'unreadable'
  }
  fn(state)
  try {
    writeUltracodeState(state, deps.file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err))
    writeFailure.set(deps.file, code)
    logger.warn({ file: deps.file, code }, 'agent-ultracode: state file not writable, the change is kept in memory')
    return 'unwritable'
  }
  writeFailure.delete(deps.file)
  deps.scheduleExpiry(nextArm(state, deps.now(), deps.file))
  return 'ok'
}

/**
 * An off that could not be written down (unreadable or unwritable file), per file: typed when the session is idle, then
 * kept until the file takes it (its entry removed), and while it is here the file's entry for that agent is ignored (a
 * restart must not bring the on back). `set_at`: the entry it overrides is the one with this or an older set_at.
 */
interface MemOff { set_at: number; typed: boolean; expired: boolean; blocked_since: number | null; block_alert_at: number | null }
const memOffs = new Map<string, Map<string, MemOff>>()
const memOffsOf = (file: string): Map<string, MemOff> => {
  let m = memOffs.get(file)
  if (!m) { m = new Map(); memOffs.set(file, m) }
  return m
}
/** The last unreadable-file breakage and the last write failure the owner was told about, per file. */
const corruptNotified = new Map<string, string>()
const writeFailureNotified = new Map<string, string>()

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
export type UltracodeKind = 'applied' | 'unconfirmed' | 'kept' | 'busy' | 'not-running' | 'refused' | 'remote' | 'unreadable' | 'unwritable' | 'invalid-name'
export interface UltracodeResult { ok: boolean; kind: UltracodeKind; text: string; why?: string }

// ---- /model <agent> ultracode on|off, and the dashboard toggle ----------------------------------------------------

/**
 * A name outside AGENT_NAME_RE, refused before anything is written or typed. readUltracodeState drops such a name (it
 * ends up in a tmux target), so an on written for it could never be read back: the sweep would never see its end and
 * the session would stay in ultracode. The chat command never gets such a name (agentTarget refuses it); the dashboard
 * route only checks that the agent's directory exists, so this is where both paths meet.
 */
function invalidName(agent: string, on: boolean): UltracodeResult | null {
  if (AGENT_NAME_RE.test(agent)) return null
  const shown = JSON.stringify(agent.slice(0, 60))
  return {
    ok: false,
    kind: 'invalid-name',
    text: `Nem kapcsoltam ${on ? 'be' : 'ki'}: a(z) ${shown} név nem felel meg az ügynöknév-szabálynak (betű vagy szám az elején, utána betű, szám, pont, kötőjel, aláhúzás, legfeljebb 50 karakter); ilyen névnél a lejáratot nem tudom nyilvántartani. Nevezd át az ügynököt.`,
  }
}

export function ultracodeOn(agent: string, minutes: number | 'keep' | undefined, deps: UltracodeDeps): Promise<UltracodeResult> {
  const bad = invalidName(agent, true)
  if (bad) return Promise.resolve(bad)
  return withLock(() => onLocked(agent, minutes, deps))
}

async function onLocked(agent: string, minutes: number | 'keep' | undefined, deps: UltracodeDeps): Promise<UltracodeResult> {
  const now = deps.now()
  const { state, error } = readUltracodeState(deps.file)
  // No file to keep the end in: an on could never expire. Refused (an off still works, see offLocked).
  if (error) return { ok: false, kind: 'unreadable', text: `Nem kapcsoltam be: az agent-ultracode.json olvashatatlan (${error}); lejárat nélkül nem kapcsolok be. Javítsd vagy töröld a fájlt.` }
  const until = minutes === 'keep' ? null : now + (minutes ?? ULTRACODE_DEFAULT_MINUTES) * 60_000
  const prev = state[agent]
  const sid = deps.sessionId(agent)
  // Already typed into the pane process that runs now, in an open window: no second send, only the new end.
  const keep = ultracodeActive(prev, now) && appliedHere(prev!, sid)
  const entry: UltracodeEntry = {
    on: true, until, set_at: now,
    applied_at: keep ? prev!.applied_at : null, applied_session: keep ? prev!.applied_session : null,
    owner_off: false, expired: false, blocked_since: null, block_alert_at: null,
  }
  // An on that cannot be written down could never expire: refused before anything is typed.
  if (mutate(deps, (s) => { s[agent] = entry }) !== 'ok') {
    return { ok: false, kind: 'unwritable', text: `Nem kapcsoltam be: az agent-ultracode.json nem írható (${writeFailure.get(deps.file) ?? '?'}); lejárat nélkül nem kapcsolok be. Javítsd a jogosultságot vagy a lemezhelyet.` }
  }
  memOffsOf(deps.file).delete(agent) // the owner's newer word, now in the file
  const lines: string[] = []
  let kind: UltracodeKind = 'kept'
  if (keep) {
    lines.push(`Ultracode marad: ${agent}, mostantól ${untilText(entry, now)}.`)
  } else {
    const out = await applyLive(agent, true, deps)
    const mine = (s: UltracodeState) => s[agent]?.on === true && s[agent].set_at === entry.set_at
    if (out.kind === 'refused' || out.kind === 'remote') {
      mutate(deps, (s) => { if (mine(s)) delete s[agent] })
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
      const at = deps.now()
      mutate(deps, (s) => { if (mine(s)) s[agent] = { ...s[agent], applied_at: at, applied_session: sid } })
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

export function ultracodeOff(agent: string, deps: UltracodeDeps): Promise<UltracodeResult> {
  const bad = invalidName(agent, false)
  if (bad) return Promise.resolve(bad)
  return withLock(() => offLocked(agent, deps))
}

async function offLocked(agent: string, deps: UltracodeDeps): Promise<UltracodeResult> {
  const now = deps.now()
  const { state, error } = readUltracodeState(deps.file)
  const prev = state[agent]
  // Typed even without an entry: the owner may have turned it on by hand in the session.
  const entry: UltracodeEntry = {
    on: false, until: null, set_at: now, applied_at: prev?.applied_at ?? null, applied_session: prev?.applied_session ?? null,
    owner_off: true, expired: false, blocked_since: null, block_alert_at: null,
  }
  // Written down if the file takes it; otherwise (unreadable: never overwritten; unwritable) kept in memory. The off is
  // typed either way.
  const persisted = !error && mutate(deps, (s) => { s[agent] = entry }) === 'ok'
  const warnText = error
    ? ` Figyelem: az agent-ultracode.json olvashatatlan (${error}); javítsd vagy töröld a fájlt.`
    : persisted ? '' : ` Figyelem: az agent-ultracode.json nem írható (${writeFailure.get(deps.file) ?? '?'}); a kikapcsolást a memóriában tartom, amíg írható nem lesz.`
  if (!persisted) memOffsOf(deps.file).set(agent, { set_at: now, typed: false, expired: false, blocked_since: null, block_alert_at: null })
  const out = await applyLive(agent, false, deps)
  if (out.kind === 'busy') {
    return { ok: true, kind: 'busy', text: `Kikapcsolás elmentve: ${agent} ${deps.humanBusy(out.reason)}; amint szabad, kikapcsolom, és szólok.${warnText}` }
  }
  if (persisted) {
    mutate(deps, (s) => { if (s[agent]?.on === false && s[agent].set_at === entry.set_at) delete s[agent] })
  } else {
    // typed; kept until the file takes the removal of the agent's entry (the sweep retries the write)
    const m = memOffsOf(deps.file).get(agent)
    if (m) m.typed = true
  }
  if (out.kind === 'applied') return { ok: true, kind: 'applied', text: `Ultracode kikapcsolva: ${agent}.${warnText}` }
  if (out.kind === 'unconfirmed') return { ok: true, kind: 'unconfirmed', text: `Ultracode kikapcsolás elküldve: ${agent} (a Claude Code még nem igazolta vissza).${warnText}` }
  if (out.kind === 'remote') return { ok: true, kind: 'remote', text: `${agent} távoli gépen fut: a munkamenetébe nem gépelek; a bejegyzést töröltem, újraindulás után nem kapcsolom vissza.${warnText}` }
  return { ok: true, kind: 'not-running', text: `Ultracode ki: ${agent} most nem fut, indulás után sem kapcsolom be.${warnText}` }
}

// ---- what it shows ------------------------------------------------------------------------------------------------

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
  /** The state file is unreadable: on or off is not known. */
  unknown?: boolean
}

export function ultracodeView(agent: string, nowMs: number, file: string = ULTRACODE_FILE): UltracodeView | null {
  const { state, error } = readUltracodeState(file)
  const mem = memOffs.get(file)?.get(agent)
  if (error) return { on: false, until: null, applied: false, offPending: mem ? !mem.typed : false, unknown: true }
  // an off the file could not take overrides the file's entry
  if (mem) return { on: false, until: null, applied: false, offPending: !mem.typed }
  const e = state[agent]
  if (!e) return null
  const on = ultracodeActive(e, nowMs)
  return { on, until: on ? e.until : null, applied: e.applied_at !== null, offPending: !on }
}

/** One line for /model <agent>: null when it is off. */
export function ultracodeStatusLine(agent: string, nowMs: number, file: string = ULTRACODE_FILE): string | null {
  const { state, error } = readUltracodeState(file)
  if (error) return `ismeretlen (az agent-ultracode.json olvashatatlan: ${error})`
  const e = state[agent]
  const mem = memOffs.get(file)?.get(agent)
  if (mem) return mem.typed ? 'ki (az állapotfájl még nem vette át, a memóriában tartom)' : 'kikapcsolás folyamatban (a munkamenet foglalt)'
  if (!e) return null
  if (!e.on) return 'kikapcsolás folyamatban (a munkamenet foglalt)'
  if (!ultracodeActive(e, nowMs)) return 'lejárt, kikapcsolás folyamatban'
  return `be, ${untilText(e, nowMs)}${e.applied_at === null ? ' (még nincs begépelve: a munkamenet foglalt vagy nem fut)' : ''}`
}

// ---- the sweep (main sweep cadence + the expiry timer) -------------------------------------------------------------

/**
 * One pass over every entry: expiries, a deferred on or off, a re-apply after a restart, entries of agents that are
 * gone. One failing entry (its tmux send throws) is logged and skipped, never the whole pass; the expiry timer is
 * re-armed at the end whatever happened. The owner's notices go out after the lock is released.
 */
export async function sweepUltracode(nowMs: number, deps: UltracodeDeps): Promise<void> {
  const notes = await withLock(async () => {
    const out: string[] = []
    try {
      await sweepLocked(nowMs, deps, out)
    } finally {
      const { state, error } = readUltracodeState(deps.file)
      const now = deps.now()
      // unreadable: no end is known; the in-memory offs (if any) still get their retry
      deps.scheduleExpiry(error ? (memOffs.get(deps.file)?.size ? now + ULTRACODE_RETRY_MS : null) : nextArm(state, now, deps.file))
    }
    return out
  })
  for (const text of notes) {
    try { await deps.notify(text) } catch (err) { logger.warn({ err }, 'agent-ultracode: owner notice failed') }
  }
}

async function sweepLocked(nowMs: number, deps: UltracodeDeps, notes: string[]): Promise<void> {
  // The offs kept in memory (an unreadable or unwritable file at the time): typed once idle, then written back.
  for (const [agent, m] of [...memOffsOf(deps.file)]) {
    try {
      await processMemOff(agent, m, nowMs, deps, notes)
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), agent }, 'agent-ultracode: in-memory off failed, retried next sweep')
    }
  }
  const { state, error } = readUltracodeState(deps.file)
  if (error) {
    let sig = error
    try { const st = statSync(deps.file); sig = `${error}|${st.mtimeMs}|${st.size}` } catch { /* gone meanwhile */ }
    if (corruptNotified.get(deps.file) !== sig) {
      corruptNotified.set(deps.file, sig)
      logger.warn({ file: deps.file, error }, 'agent-ultracode: state file unreadable, nothing swept (fix or delete the file)')
      notes.push(`Ultracode: a store/agent-ultracode.json olvashatatlan (${error}). Amíg így marad, lejáratot nem kezelek és bekapcsolni sem tudok; kikapcsolni igen (/model <ügynök> ultracode off). Javítsd vagy töröld a fájlt.`)
    }
    return
  }
  corruptNotified.delete(deps.file)
  const mem = memOffsOf(deps.file)
  for (const agent of Object.keys(state)) {
    if (mem.has(agent)) continue // its off is in memory: the file's entry is ignored until the file takes it
    try {
      await sweepEntry(agent, nowMs, deps, notes)
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), agent }, 'agent-ultracode: entry failed in this sweep, retried next sweep')
    }
  }
  const failure = writeFailure.get(deps.file)
  if (failure && writeFailureNotified.get(deps.file) !== failure) {
    writeFailureNotified.set(deps.file, failure)
    notes.push(`Ultracode: a store/agent-ultracode.json nem írható (${failure}). Kikapcsolni tudok (a memóriában tartom, amíg írható nem lesz), bekapcsolni nem. Javítsd a jogosultságot vagy a lemezhelyet.`)
  }
  if (!failure) writeFailureNotified.delete(deps.file)
}

/** One in-memory off: typed once the session is idle (the owner told), then the agent's entry removed from the file. */
async function processMemOff(agent: string, m: MemOff, nowMs: number, deps: UltracodeDeps, notes: string[]): Promise<void> {
  if (!m.typed) {
    const running = deps.runState(agent) === 'running'
    const out = running ? await applyLive(agent, false, deps) : null
    if (out?.kind === 'busy') {
      const blocked = m.blocked_since ?? nowMs
      m.blocked_since = blocked
      if (nowMs - blocked >= ULTRACODE_BLOCK_ALERT_MS && m.block_alert_at === null) {
        m.block_alert_at = nowMs
        notes.push(`Ultracode: ${agent} kikapcsolása ${Math.round((nowMs - blocked) / 60_000)} perce vár, mert a munkamenet foglalt (${deps.humanBusy(out.reason)}). Amint szabad, kikapcsolom.`)
      }
      return
    }
    m.typed = true
    const how = out === null ? ' (nem fut)' : out.kind === 'unconfirmed' ? ' (a Claude Code nem igazolta vissza)' : ''
    notes.push(m.expired ? `Ultracode lejárt: ${agent}, kikapcsolva${how}.` : `Ultracode kikapcsolva: ${agent}${how}.`)
  }
  // Written back: the entry this off overrides goes (a newer one, an on after it, stays), and the memory is done.
  if (mutate(deps, (s) => { if (s[agent] && s[agent].set_at <= m.set_at) delete s[agent] }) === 'ok') memOffsOf(deps.file).delete(agent)
}

async function sweepEntry(agent: string, nowMs: number, deps: UltracodeDeps, notes: string[]): Promise<void> {
  let e = readUltracodeState(deps.file).state[agent]
  if (!e) return
  const same = (s: UltracodeState) => s[agent] !== undefined && s[agent].set_at === e!.set_at && s[agent].on === e!.on
  if (!deps.exists(agent)) {
    // Its session may still run (deleted from the dashboard, the tmux session left): the off first, then the entry.
    if (deps.runState(agent) === 'running') {
      const out = await applyLive(agent, false, deps)
      if (out.kind === 'busy') return // the next sweep tries again
    }
    mutate(deps, (s) => { if (same(s)) delete s[agent] })
    logger.info({ agent }, 'agent-ultracode: entry of an agent that no longer exists dropped')
    return
  }
  // Expiry: the window is over, turn it off.
  if (e.on && e.until !== null && nowMs >= e.until) {
    const off: UltracodeEntry = { ...e, on: false, owner_off: false, expired: true, blocked_since: null, block_alert_at: null }
    if (mutate(deps, (s) => { if (same(s)) s[agent] = off }) !== 'ok') {
      // The file cannot take the expiry: the off goes into memory and is typed now (the timer must not spin on it).
      const m: MemOff = { set_at: e.set_at, typed: false, expired: true, blocked_since: null, block_alert_at: null }
      memOffsOf(deps.file).set(agent, m)
      await processMemOff(agent, m, nowMs, deps, notes)
      return
    }
    e = off
  }
  const sid = deps.sessionId(agent)
  if (e.on) {
    if (appliedHere(e, sid)) return
    const out = await applyLive(agent, true, deps)
    if (out.kind === 'applied' || out.kind === 'unconfirmed') {
      const at = deps.now()
      mutate(deps, (s) => { if (same(s)) s[agent] = { ...s[agent], applied_at: at, applied_session: sid, blocked_since: null } })
      if (e.applied_at === null) notes.push(`Ultracode bekapcsolva: ${agent}, ${untilText(e, nowMs)}${out.kind === 'unconfirmed' ? ' (a Claude Code nem igazolta vissza)' : ''}.`)
      else logger.info({ agent }, 'agent-ultracode: re-applied after a session restart')
    } else if (out.kind === 'refused' || out.kind === 'remote') {
      mutate(deps, (s) => { if (same(s)) delete s[agent] })
      notes.push(`Ultracode nem kapcsolható be: ${agent} (${out.kind === 'remote' ? 'távoli gépen fut' : out.why || 'a Claude Code elutasította'}). A bejegyzést töröltem.`)
    }
    // busy / not-running: the next sweep tries again; the window keeps running.
    return
  }
  // Off. The owner's off is typed whatever we typed before; the expiry's only into the session that got the on.
  const running = deps.runState(agent) === 'running'
  if (!running || (!e.owner_off && !appliedHere(e, sid))) {
    mutate(deps, (s) => { if (same(s)) delete s[agent] })
    if (e.expired) notes.push(`Ultracode lejárt: ${agent}, kikapcsolva (a munkamenet közben újraindult vagy nem fut).`)
    else if (e.owner_off) notes.push(`Ultracode kikapcsolva: ${agent} (a munkamenete közben leállt; indulás után sem kapcsolom be).`)
    return
  }
  const out = await applyLive(agent, false, deps)
  if (out.kind === 'busy') {
    const blocked = e.blocked_since ?? nowMs
    const alertDue = nowMs - blocked >= ULTRACODE_BLOCK_ALERT_MS && e.block_alert_at === null
    mutate(deps, (s) => { if (same(s)) s[agent] = { ...s[agent], blocked_since: blocked, block_alert_at: alertDue ? nowMs : s[agent].block_alert_at } })
    if (alertDue) notes.push(`Ultracode: ${agent} kikapcsolása ${Math.round((nowMs - blocked) / 60_000)} perce vár, mert a munkamenet foglalt (${deps.humanBusy(out.reason)}). Amint szabad, kikapcsolom.`)
    return
  }
  mutate(deps, (s) => { if (same(s)) delete s[agent] })
  const unconfirmed = out.kind === 'unconfirmed' ? ' (a Claude Code nem igazolta vissza)' : ''
  notes.push(e.expired ? `Ultracode lejárt: ${agent}, kikapcsolva${unconfirmed}.` : `Ultracode kikapcsolva: ${agent}${unconfirmed}.`)
}

export function _resetUltracodeForTest(): void {
  lockTail = Promise.resolve()
  memOffs.clear()
  writeFailure.clear()
  corruptNotified.clear()
  writeFailureNotified.clear()
}
