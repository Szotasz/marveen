// GSLASHCMD1222: the owner's slash commands typed in Gromzo, in the main agent's owner conversation.
//
// marveen-mxd decides WHO asked (the verified owner, on a signed device, in the main agent's own owner DM, once per
// message) and holds the command; this loop takes it over dash.sock (`command_wait`, with the list of names the
// registry knows), runs it through the registry the Telegram commands use, and hands the text back (`command_reply`).
//
// THE TRUST. This is an internal call and there is no HTTP way in (routes/commands.ts refuses the provider), so a
// WRITE runs here without the Telegram inbound evidence. What stands in its place is the socket: a process of the
// dashboard's own user (every agent on this machine is one) must not be able to pose as mxd. So before each call the
// socket and its folder are checked: no symlink, both owned by ANOTHER user, and a folder this user cannot write into.
//
// ORDER. /stop never waits for anything. Every other write runs one after the other; reads run at once. The loop asks
// for the next command as soon as it took one, so a slow command never keeps /stop from reaching this process.

import { lstatSync, accessSync, constants } from 'node:fs'
import { dirname } from 'node:path'
import { logger } from '../logger.js'
import { commandNames, dispatchCommand, isHelpRequest, parseCommand, resolveCommand } from './commands.js'
import { MxdDashError, type MxdDashReply, type MxdDashRequest } from './mxd-dash.js'

/** mxd holds a `command_wait` for 20 s (marveen-mxd command.rs WAIT_S): the call's own limit is above it. */
export const COMMAND_WAIT_TIMEOUT_MS = 30_000
export const COMMAND_REPLY_TIMEOUT_MS = 20_000
/** The pause after a round that cannot work soon: an mxd without the verb, a socket that is not to be trusted. */
export const COMMAND_BACKOFF_MS = 60_000
/** The pause after a round that may work in a moment (mxd restarts, another connection waits). mxd holds a new command
 *  for 8 s for a dashboard it saw lately, so this stays below that. */
export const COMMAND_RETRY_MS = 5_000
/** A write typed longer ago than this does not run (the server's and mxd's clock both count). */
export const WRITE_MAX_AGE_MS = 10 * 60_000
/** mxd takes the first answer for 5 minutes, then tells the owner that the outcome is unknown and that it will not run
 *  the command again: a write that waited behind another one this long must not start any more. */
export const WRITE_START_WITHIN_MS = 4 * 60_000
/** mxd's limit is 16 KiB (command.rs REPLY_MAX_BYTES); the rest is for the line about the cut. */
export const REPLY_MAX_BYTES = 16 * 1024 - 200
/** mxd takes at most this many names (command.rs NAMES_MAX). */
export const NAMES_MAX = 256

export type GromzoRound =
  | 'idle' // nothing came within the wait
  | 'taken' // a command came; it runs beside the loop
  | 'busy' // another connection waits
  | 'unsupported' // this mxd does not know the verb
  | 'no_token' // mxd gives commands only to a connection with its token, and there is none to read
  | 'untrusted' // the socket could be this user's own: nothing is taken from it
  | 'mxd_down'
  | 'bad_reply'

export interface GromzoCommand {
  id: string
  name: string
  text: string
  originMs: number
  receivedMs: number
}

export interface GromzoCommandDeps {
  /** Where dash.sock is. Read once for a check and its call, so the socket that was checked is the one that is asked. */
  socket: () => string
  /** Whether what answers on this socket can only be mxd; checked before EVERY call. */
  trust: (socket: string) => SocketTrust
  call: (socket: string, request: MxdDashRequest, timeoutMs: number) => Promise<MxdDashReply>
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** The quota lines in front of /usage, as the hook puts them there on Telegram. */
  quota: () => Promise<string>
  /** Queues a busy write for the end of the turn, with mxd's id for its later answer (null: mxd gave none). */
  queue: (text: string, continuation: string | null, now: number) => void
}

// ---- the socket ---------------------------------------------------------------

export type SocketTrust = 'ok' | 'missing' | 'untrusted'

export interface TrustProbe {
  lstat: (path: string) => { uid: number; isSymbolicLink(): boolean; isSocket(): boolean; isDirectory(): boolean }
  writable: (path: string) => boolean
  uid: number
}

const liveTrustProbe: TrustProbe = {
  lstat: (p) => lstatSync(p),
  writable: (p) => {
    try { accessSync(p, constants.W_OK); return true } catch { return false }
  },
  uid: process.getuid?.() ?? -1,
}

/** Can only another user's process stand behind this socket? The dashboard's own user (which every agent runs as) must
 *  own neither the socket nor its folder, must not be able to put a file into the folder, and neither may be a link.
 *  Root can write anywhere, so for a dashboard run by root the owner decides alone. */
export function socketTrust(path: string, p: TrustProbe = liveTrustProbe): SocketTrust {
  try {
    const dir = p.lstat(dirname(path))
    const sock = p.lstat(path)
    if (!dir.isDirectory() || dir.isSymbolicLink() || !sock.isSocket() || sock.isSymbolicLink()) return 'untrusted'
    if (p.uid < 0 || dir.uid === p.uid || sock.uid === p.uid) return 'untrusted'
    return p.uid !== 0 && p.writable(dirname(path)) ? 'untrusted' : 'ok'
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'untrusted'
  }
}

// ---- one command ----------------------------------------------------------------

const COMMAND_ID_RE = /^[0-9a-f]{32}$/
const STOP = 'stop'

/** mxd's `command` object, checked; anything else is not run. The name must be the one this side reads out of the text,
 *  and one of those it asked for. */
export function readGromzoCommand(v: unknown, names: readonly string[]): GromzoCommand | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const c = v as Record<string, unknown>
  const ms = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0
  if (typeof c.id !== 'string' || !COMMAND_ID_RE.test(c.id) || typeof c.text !== 'string' || typeof c.name !== 'string') return null
  if (!ms(c.origin_ms) || !ms(c.received_ms)) return null
  if (parseCommand(c.text)?.name !== c.name || !names.includes(c.name)) return null
  return { id: c.id, name: c.name, text: c.text, originMs: c.origin_ms, receivedMs: c.received_ms }
}

export const TOO_OLD_REPLY = (name: string) => `Nem futott le: /${name}. Az üzenet több mint ${WRITE_MAX_AGE_MS / 60_000} perce íródott. Küldd el újra, ha még kell.`
export const WAITED_REPLY = (name: string) => `Nem futott le: /${name}. Túl sokáig várt egy másik parancs mögött. Küldd el újra, ha még kell.`
export const CUT_LINE = '(A válasz többi része nem fért ki.)'

/** What mxd takes: no control character but the line break and the tab, at most REPLY_MAX_BYTES, never empty. */
export function replyText(raw: string): string {
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim()
  if (!text) return 'Kész.'
  if (Buffer.byteLength(text) <= REPLY_MAX_BYTES) return text
  const kept: string[] = []
  let bytes = 0
  for (const line of text.split('\n')) {
    bytes += Buffer.byteLength(line) + 1
    if (bytes > REPLY_MAX_BYTES) break
    kept.push(line)
  }
  // One line over the limit by itself: cut on a character, never inside one.
  const head = kept.length > 0 ? kept.join('\n') : Buffer.from(text).subarray(0, REPLY_MAX_BYTES).toString('utf8').replace(/\ufffd+$/, '')
  return `${head}\n${CUT_LINE}`
}

/** These mean that nothing went out and the id is still good (mxd keeps it); every other refusal is final. */
const RETRY_CODES = new Set(['send_failed', 'owner_dm_not_ready', 'agent_not_running', 'record_failed'])
const REPLY_TRIES = 3
const REPLY_RETRY_MS = 2_000

export interface Answered {
  sent: boolean
  /** mxd's id for the later answer, when it was asked for. */
  next: string | null
}

/** Hands a command's answer to mxd. After a lost reply line the next try finds the id used, so an answer never goes out
 *  twice; whether the first one did is then not known here, and it counts as not sent. */
export async function answerGromzo(id: string, text: string, more: boolean, deps: Pick<GromzoCommandDeps, 'socket' | 'trust' | 'call' | 'sleep'>): Promise<Answered> {
  let why = ''
  for (let i = 0; i < REPLY_TRIES; i++) {
    if (i > 0) await deps.sleep(REPLY_RETRY_MS)
    const socket = deps.socket()
    if (deps.trust(socket) !== 'ok') { why = 'socket'; continue }
    let r: MxdDashReply
    try {
      r = await deps.call(socket, { verb: 'command_reply', id, text: replyText(text), ...(more ? { more: true } : {}) }, COMMAND_REPLY_TIMEOUT_MS)
    } catch (err) {
      why = err instanceof MxdDashError ? err.code : 'io'
      continue
    }
    if (r.ok === true) {
      const next = (r.next as { id?: unknown } | undefined)?.id
      return { sent: true, next: typeof next === 'string' && COMMAND_ID_RE.test(next) ? next : null }
    }
    why = typeof r.error === 'string' && /^[a-z0-9_]{1,40}$/.test(r.error) ? r.error : 'refused'
    if (!RETRY_CODES.has(why)) break
  }
  logger.warn({ why }, 'gromzo commands: an answer was not delivered')
  return { sent: false, next: null }
}

/** Runs one command and answers it. Never throws. `turn` puts a write behind the writes before it. */
export async function runGromzoCommand(cmd: GromzoCommand, deps: GromzoCommandDeps, turn: (job: () => Promise<void>) => Promise<void>): Promise<void> {
  const parsed = parseCommand(cmd.text)
  if (!parsed) return
  const helpAsk = isHelpRequest(parsed.args)
  const spec = resolveCommand(parsed.name, helpAsk ? [] : parsed.args, 'gromzo')
  const write = !helpAsk && spec?.kind === 'write' && !spec.planned
  const takenAt = deps.now()

  const run = async (): Promise<void> => {
    const now = deps.now()
    const replies: string[] = []
    const queued: string[] = []
    let outcome = 'error'
    try {
      if (write && now - Math.min(cmd.originMs, cmd.receivedMs) > WRITE_MAX_AGE_MS) {
        outcome = 'too-old'
        replies.push(TOO_OLD_REPLY(cmd.name))
      } else if (write && now - takenAt > WRITE_START_WITHIN_MS) {
        outcome = 'waited-too-long'
        replies.push(WAITED_REPLY(cmd.name))
      } else {
        if (cmd.name === 'usage' && !helpAsk) replies.push(await deps.quota())
        outcome = await dispatchCommand(cmd.text, {
          reply: async (t: string) => { replies.push(t) },
          ownerId: 0, // no Telegram chat is behind this command
          now,
          channel: 'gromzo',
          deferWrite: (t) => { queued.push(t) },
        })
      }
    } catch (err) {
      logger.warn({ err, command: cmd.name }, 'gromzo commands: a command failed')
      replies.push(`Hiba a(z) /${cmd.name} futtatásakor. Részletek a dashboard naplójában.`)
    }
    const a = await answerGromzo(cmd.id, replies.join('\n\n'), queued.length > 0, deps)
    // Queued only when the owner was told so: mxd says "unknown, and not run again" about an answer that never came.
    if (a.sent && queued.length > 0) deps.queue(queued[0], a.next, now)
    logger.info({ command: cmd.name, outcome, answered: a.sent, queued: queued.length > 0 }, 'gromzo commands: ran')
  }

  try {
    if (write && cmd.name !== STOP) await turn(run)
    else await run()
  } catch (err) {
    logger.warn({ err, command: cmd.name }, 'gromzo commands: a command could not be finished')
  }
}

// ---- the loop -----------------------------------------------------------------

/** One round: waits for a command and starts it. Never throws. */
export async function serveGromzoRound(deps: GromzoCommandDeps, start: (cmd: GromzoCommand) => void): Promise<GromzoRound> {
  const socket = deps.socket()
  const trust = deps.trust(socket)
  if (trust !== 'ok') return trust === 'missing' ? 'mxd_down' : 'untrusted'
  const names = commandNames('gromzo').slice(0, NAMES_MAX)
  let r: MxdDashReply
  try {
    r = await deps.call(socket, { verb: 'command_wait', names }, COMMAND_WAIT_TIMEOUT_MS)
  } catch (err) {
    return err instanceof MxdDashError && err.code !== 'malformed' && err.code !== 'oversized' ? 'mxd_down' : 'bad_reply'
  }
  if (r.ok !== true) {
    if (r.error === 'already_waiting' || r.error === 'contended') return 'busy'
    if (r.error === 'unknown_verb' || r.error === 'unavailable') return 'unsupported'
    return r.error === 'auth_required' ? 'no_token' : 'bad_reply'
  }
  if (r.command === null || r.command === undefined) return 'idle'
  const cmd = readGromzoCommand(r.command, names)
  if (!cmd) return 'bad_reply'
  start(cmd)
  return 'taken'
}

export function gromzoPauseMs(round: GromzoRound): number {
  switch (round) {
    case 'idle': case 'taken': return 0
    case 'unsupported': case 'untrusted': return COMMAND_BACKOFF_MS
    default: return COMMAND_RETRY_MS
  }
}

let lastRound: GromzoRound | null = null
/** The loop's last round, for /status; null: the loop does not run in this process. */
export function gromzoCommandsState(): GromzoRound | null {
  return lastRound
}
export function setGromzoCommandsStateForTest(r: GromzoRound | null): void {
  lastRound = r
}

/** Runs the rounds until `stop()`. A change of state is logged once, not every round. */
export function startGromzoCommands(deps: GromzoCommandDeps): { stop: () => void } {
  let stopped = false
  let logged: GromzoRound | null = null
  let line: Promise<void> = Promise.resolve()
  const turn = (job: () => Promise<void>): Promise<void> => (line = line.then(job, job))
  void (async () => {
    while (!stopped) {
      let round: GromzoRound
      try {
        round = await serveGromzoRound(deps, (cmd) => { void runGromzoCommand(cmd, deps, turn) })
      } catch {
        round = 'bad_reply'
      }
      lastRound = round
      const state = round === 'taken' ? 'idle' : round
      if (state !== logged) logger[state === 'untrusted' ? 'warn' : 'info']({ round: state }, 'gromzo commands: state')
      logged = state
      const pause = gromzoPauseMs(round)
      if (pause > 0 && !stopped) await deps.sleep(pause)
    }
  })()
  return { stop: () => { stopped = true } }
}
