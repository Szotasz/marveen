// TELEGRAMCODEX: the Telegram channel of a Codex-engine agent, inbound half.
//
// A Claude agent hears its Telegram bot through the telegram plugin inside its own session. A Codex-engine agent has
// no plugin and no channel notifications, so the dashboard process polls the agent's OWN bot (getUpdates) and hands
// each allowed message to the message router, which types it into the agent's pane:
// - each update is written to the agent's spool on disk first (signed with the server's inbound-sig key), and only then
//   does the offset move past it; the entry is then delivered as an inter-agent row, and the entry is deleted. The
//   owner's message (a private chat whose user id is the install owner's, owner-identity.ts) is a row from
//   TELEGRAM_CODEX_OWNER_SENDER_ID ('channel-inbound', with its own preamble naming the reply tool); every other
//   allowed sender's message is a row from TELEGRAM_CODEX_SENDER_ID, a plain description the router wraps as untrusted
//   data. With no owner id nobody is the owner. A crash between any two
//   steps loses nothing and queues nothing twice: the spool ref is derived from the update_id and the row is found
//   again by its origin note. The spool entry's HMAC is over agent, ref and the JSON (as the Gromzo bridge's); an
//   unsigned or wrongly signed entry is dropped with a warning, never delivered as a person's words.
// - under any sandbox profile other than 'relay', an allowed sender who is not the owner is dropped with a log line.
// - first round: private chats only, from the ids in the agent's own access.json allowlist. Groups, channels, edits and
//   button presses are never delivered; media is not delivered as the person's words, only a line saying what was left
//   out (and the caption), with no file id or file name in the row.
// - this file is the inbound half only: the reply route and the agent start/stop wiring are elsewhere.
// SECRETS: the bot token is read from the agent's channel .env fresh on every pass and never leaves this process: not in
// a log line (an error message is redacted first), a row, the spool, the offset file or argv.

import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../config.js'
import { createAgentMessage, getDb } from '../db.js'
import { buildHandoffContent } from '../channel-coordinator.js'
import { getUpdates, mapUpdate, TelegramApiError, type NormalizedEvent } from '../channel-coordinator/telegram-client.js'
import { channelStateDir, readChannelToken } from '../channel-provider.js'
import { ensureInboundSigKey, readInboundSigKey } from '../inbound-sig.js'
import { logger } from '../logger.js'
import { normalizeChatId } from '../owner-chat.js'
import { resolveOwnerIdentity, TELEGRAM_USER_ID_RX } from '../owner-identity.js'
import { agentDir, readAgentEngineConfig } from './agent-config.js'
import type { CodexSandboxProfile } from './agent-engine.js'
import { TELEGRAM_CODEX_OWNER_SENDER_ID, TELEGRAM_CODEX_SENDER_ID } from './sanitize.js'

const REF_RE = /^[0-9]{13}-[0-9a-f]{12}$/

const LONG_POLL_S = 25
const POLL_LIMIT = 50
const NO_TOKEN_WAIT_MS = 30_000
const FATAL_WAIT_MS = 5 * 60_000
const TRANSIENT_START_MS = 1_000
const TRANSIENT_MAX_MS = 60_000
const CONFLICT_START_MS = 5_000
const CONFLICT_MAX_MS = 5 * 60_000
// After a week without updates Telegram picks the next update_id at random; an older saved offset could be higher and silently
// confirm it. Updates live at most 24 h on the server, so polling without an offset after six quiet days loses nothing.
const OFFSET_MAX_AGE_MS = 6 * 24 * 60 * 60_000

// ---- paths ---------------------------------------------------------------

function bridgeDir(agent: string): string {
  return join(PROJECT_ROOT, 'store', 'telegram-codex', agent)
}

export function telegramCodexSpoolDir(agent: string): string {
  return join(bridgeDir(agent), 'spool')
}

function offsetFile(agent: string, botId: string): string {
  return join(bridgeDir(agent), `offset-${botId}`)
}

/** The bot id of a token: the digits before the first ':'. Null when the token has no such prefix. */
export function telegramBotId(token: string): string | null {
  const m = /^(\d{1,20}):/.exec(token)
  return m ? m[1]! : null
}

export function telegramCodexConflictAlertText(agent: string): string {
  return `Telegram bridge of the Codex agent ${agent}: another process is polling this agent's own bot (Telegram 409 Conflict), so messages to the agent are not delivered. Usually an old Claude Telegram plugin or a second install uses the same bot token: stop that one. The bridge keeps retrying with backoff.`
}

function storeDir(): string {
  return join(PROJECT_ROOT, 'store')
}

// ---- offset --------------------------------------------------------------

/** The next update_id to ask for. Missing, unreadable, junk, or last written more than OFFSET_MAX_AGE_MS before now is 0. */
function readOffset(agent: string, botId: string, now: number): number {
  try {
    const path = offsetFile(agent, botId)
    if (now - statSync(path).mtimeMs > OFFSET_MAX_AGE_MS) return 0
    const t = readFileSync(path, 'utf8').trim()
    if (!/^[0-9]{1,15}$/.test(t)) return 0
    return Number(t)
  } catch { return 0 }
}

/** Temp file in the same directory, fsync, rename: the offset file is always a whole number or absent. */
function writeOffset(agent: string, botId: string, offset: number): void {
  const dir = bridgeDir(agent)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `offset.tmp-${process.pid}`)
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, String(offset))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(tmp, offsetFile(agent, botId))
}

// ---- allowlist and acceptance -------------------------------------------

export interface TelegramAllowlist {
  dmPolicy: string
  allowFrom: Set<string>
}

const DENY_ALL: () => TelegramAllowlist = () => ({ dmPolicy: 'disabled', allowFrom: new Set() })

/** The agent's own telegram access.json. Missing, unparsable or not an object: deny all. */
export function readTelegramAllowlist(agentDirPath: string): TelegramAllowlist {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(join(channelStateDir('telegram', agentDirPath), 'access.json'), 'utf8'))
  } catch { return DENY_ALL() }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return DENY_ALL()
  const o = raw as { dmPolicy?: unknown; allowFrom?: unknown }
  const allowFrom = new Set<string>()
  if (Array.isArray(o.allowFrom)) {
    for (const e of o.allowFrom) {
      if (typeof e === 'number' && !Number.isSafeInteger(e)) continue
      if (typeof e !== 'number' && typeof e !== 'string') continue
      const id = normalizeChatId(String(e))
      if (id !== null && TELEGRAM_USER_ID_RX.test(id)) allowFrom.add(id)
    }
  }
  return { dmPolicy: typeof o.dmPolicy === 'string' ? o.dmPolicy : 'disabled', allowFrom }
}

/** Whether an update is delivered: a plain message in a private chat (chat id = user id) from an allowed user. */
export function acceptUpdate(ev: NormalizedEvent, allow: TelegramAllowlist): boolean {
  return ev.kind === 'message'
    && allow.dmPolicy !== 'disabled'
    && ev.chat_id !== null
    && ev.user_id !== null
    && String(ev.chat_id) === String(ev.user_id)
    && allow.allowFrom.has(String(ev.user_id))
}

// ---- rendering -----------------------------------------------------------

/** The text the agent is given as the person's words (media: a line saying what was left out, then the caption). */
function deliveredText(ev: NormalizedEvent): string {
  const meta = ev.meta ?? {}
  const what = meta['has_photo'] ? 'a photo' : meta['document'] ? 'a document' : meta['voice'] ? 'a voice message' : null
  if (what === null) return ev.content
  const line = `[${what}: attachments are not handled in this channel yet; ask the sender to type the text]`
  return ev.content ? `${line}\n${ev.content}` : line
}

/** The row content: the coordinator's <channel> block (topics off), with no media meta so no file id reaches the row. */
export function renderTelegramForCodex(ev: NormalizedEvent): string {
  return buildHandoffContent({
    kind: ev.kind, chat_id: ev.chat_id, user_id: ev.user_id, username: ev.username,
    message_id: ev.message_id, content: deliveredText(ev), tg_date: ev.tg_date,
  }, false)
}

function cleanName(n: unknown): string {
  return (typeof n === 'string' ? n : '').replace(/[^\p{L}\p{N} .,'()_-]/gu, '').trim().slice(0, 64)
}

/** Whether the message is the owner's: an owner id exists, the chat is private and the sender's user id is that id. Never
 *  from the text, the username or the display name. */
export function isTelegramOwnerMessage(ev: NormalizedEvent, ownerUserId: string | null): boolean {
  return ownerUserId !== null
    && ev.chat_id !== null
    && ev.user_id !== null
    && String(ev.chat_id) === String(ev.user_id)
    && String(ev.user_id) === String(ownerUserId)
}

/** The row content for an allowed sender who is not the owner: a plain description (no <channel> tag, no file id or
 *  name) the router wraps as untrusted data. */
export function renderTelegramForCodexNonOwner(ev: NormalizedEvent): string {
  const name = cleanName(ev.username)
  return `Telegram message to your own bot from an allowed sender who is not the owner (user id ${ev.user_id}, chat_id ${ev.chat_id}${name ? `, @${name}` : ''}):\n${deliveredText(ev)}`
}

// ---- spool ---------------------------------------------------------------

/** The row's origin note: the spool ref, which a second pass looks for instead of queuing the message twice. */
function originNote(ref: string): string {
  return `telegram-codex:${ref}`
}

/** Derived from the update_id: a re-fetched update lands on the same entry and the same origin note. */
function spoolRef(agent: string, updateId: number): string {
  return `${String(updateId).padStart(13, '0')}-${createHash('sha256').update(`${agent}\n${updateId}`).digest('hex').slice(0, 12)}`
}

function spoolSig(key: Buffer, agent: string, ref: string, json: string): string {
  return createHmac('sha256', key).update(`telegram-codex-spool-v1\n${agent}\n${ref}\n${json}`, 'utf8').digest('hex')
}

/** Write one accepted update to the spool, signed, and fsync it. An entry already there (a re-fetched update) stays. */
function spoolWrite(agent: string, dir: string, ev: NormalizedEvent): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ref = spoolRef(agent, ev.update_id)
  const json = JSON.stringify(ev)
  const key = ensureInboundSigKey(storeDir())
  let fd: number
  try {
    fd = openSync(join(dir, `${ref}.json`), 'wx', 0o600)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return ref
    throw e
  }
  try {
    writeSync(fd, JSON.stringify({ m: json, sig: key ? spoolSig(key, agent, ref, json) : null }))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return ref
}

function spoolRead(agent: string, dir: string, ref: string): { ev: NormalizedEvent; signed: boolean } {
  const raw = JSON.parse(readFileSync(join(dir, `${ref}.json`), 'utf-8')) as { m?: unknown; sig?: unknown }
  if (typeof raw !== 'object' || raw === null || typeof raw.m !== 'string') throw new Error('not a spool entry')
  const ev = JSON.parse(raw.m) as NormalizedEvent
  if (typeof ev !== 'object' || ev === null) throw new Error('not a spool entry')
  const key = readInboundSigKey(storeDir())
  if (!key || typeof raw.sig !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sig)) return { ev, signed: false }
  const want = Buffer.from(spoolSig(key, agent, ref, raw.m), 'hex')
  const got = Buffer.from(raw.sig, 'hex')
  return { ev, signed: want.length === got.length && timingSafeEqual(want, got) }
}

function spoolEntries(dir: string): string[] {
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return [] }
  return names.filter(n => n.endsWith('.json') && REF_RE.test(n.slice(0, -5))).map(n => n.slice(0, -5)).sort()
}

export interface BridgeDeps {
  enqueue: (from: string, to: string, content: string, originNote: string) => void
  alreadyQueued: (from: string, to: string, originNote: string) => boolean
  ledgerIn: (agent: string, ev: NormalizedEvent) => void
  getUpdates: (token: string, offset: number, timeout: number, limit: number, signal: AbortSignal) => ReturnType<typeof getUpdates>
  readToken: (agent: string) => string | null
  agentDir: (agent: string) => string
  /** The install owner's Telegram user id, or null when none can be named; read fresh on each delivery. */
  ownerUserId: () => string | null
  /** The agent's Codex sandbox profile ('relay' or 'full-access'), or null when it cannot be read or the agent is not
   *  a Codex agent; read fresh on each delivery. */
  sandboxProfile: (agent: string) => CodexSandboxProfile | null
  /** Tells the main agent (an inter-agent row from 'system' in production). */
  alertMainAgent: (text: string) => void
  /** Tests only: the loop's wait, so every backoff it writes can be read. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** Hand one spool entry to the router under its ref, then drop it. A crash between the two leaves the entry, and the
 *  next pass finds the row by its origin note and only drops it. An unsigned or wrongly signed entry is dropped. */
export function deliverTelegramSpoolEntry(agent: string, dir: string, ref: string, deps: BridgeDeps): void {
  const file = join(dir, `${ref}.json`)
  let entry: { ev: NormalizedEvent; signed: boolean }
  try {
    entry = spoolRead(agent, dir, ref)
  } catch (e) {
    // Set aside once (spoolEntries no longer picks up the .bad name), so the loop does not retry it every pass.
    let aside = true
    try { renameSync(file, `${file}.bad`) } catch { aside = false }
    logger.error({ agent, ref, aside, err: e instanceof Error ? e.name : 'error' },
      aside ? 'telegram codex bridge: unreadable spool entry set aside as .bad' : 'telegram codex bridge: unreadable spool entry could not be set aside')
    return
  }
  if (!entry.signed) {
    logger.warn({ agent, ref }, 'telegram codex bridge: spool entry without a valid server signature: dropped, no row')
    unlinkSync(file)
    return
  }
  const note = originNote(ref)
  // The owner setting can change between a crash and the next pass: the row is looked for under both ids.
  if (!deps.alreadyQueued(TELEGRAM_CODEX_OWNER_SENDER_ID, agent, note) && !deps.alreadyQueued(TELEGRAM_CODEX_SENDER_ID, agent, note)) {
    let queued = false
    if (isTelegramOwnerMessage(entry.ev, deps.ownerUserId())) {
      deps.enqueue(TELEGRAM_CODEX_OWNER_SENDER_ID, agent, renderTelegramForCodex(entry.ev), note)
      queued = true
    } else {
      const profile = deps.sandboxProfile(agent)
      if (profile === 'relay') {
        deps.enqueue(TELEGRAM_CODEX_SENDER_ID, agent, renderTelegramForCodexNonOwner(entry.ev), note)
        queued = true
      } else {
        logger.warn({ agent, ref, userId: entry.ev.user_id, profile: profile ?? 'unreadable' },
          'telegram codex bridge: a message from an allowed sender who is not the owner was dropped: only the owner\'s messages reach an agent outside the relay sandbox')
      }
    }
    if (queued) {
      try { deps.ledgerIn(agent, entry.ev) } catch (e) {
        // The ledger is a record, not the delivery: a failing write never costs the row or leaves the entry to re-deliver.
        logger.warn({ agent, ref, err: e instanceof Error ? e.name : 'error' }, 'telegram codex bridge: ledger write failed')
      }
    }
  }
  unlinkSync(file)
}

const defaultDeps: BridgeDeps = {
  enqueue: (from, to, content, note) => { createAgentMessage(from, to, content, note) },
  alreadyQueued: (from, to, note) => getDb()
    .prepare('SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND origin_note = ? LIMIT 1').get(from, to, note) !== undefined,
  ledgerIn: (agent, ev) => {
    if (ev.chat_id === null || ev.message_id === null) return
    const ts = ev.tg_date ? new Date(ev.tg_date * 1000).toISOString() : null
    getDb().prepare(
      `INSERT OR IGNORE INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at, source, sender_id, sender_name)
       VALUES (?, ?, 'in', ?, ?, ?, ?, 'telegram-codex', ?, ?)`,
    ).run(agent, String(ev.chat_id), String(ev.message_id), deliveredText(ev), ts, Math.floor(Date.now() / 1000),
      ev.user_id === null ? null : String(ev.user_id), ev.username)
  },
  getUpdates: (token, offset, timeout, limit, signal) => getUpdates(token, offset, timeout, limit, signal),
  readToken: (agent) => readChannelToken('telegram', join(channelStateDir('telegram', agentDir(agent)), '.env')),
  agentDir: (agent) => agentDir(agent),
  ownerUserId: () => resolveOwnerIdentity().chatId,
  sandboxProfile: (agent) => {
    try {
      const config = readAgentEngineConfig(agent)
      return config.engine === 'codex' ? config.codexSandbox : null
    } catch {
      return null
    }
  },
  alertMainAgent: (text) => { createAgentMessage('system', MAIN_AGENT_ID, text) },
}

// ---- loop ----------------------------------------------------------------

interface Bridge {
  agent: string
  stopped: boolean
  abort: AbortController
  done: Promise<void>
}

const bridges = new Map<string, Bridge>()

const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms).unref())

/** An error message with every occurrence of the token replaced. */
function redact(msg: string, token: string | null): string {
  return token ? msg.split(token).join('<redacted>') : msg
}

// Must stay above 2 x CONFLICT_MAX_MS: at the longest backoff a lasting conflict then keeps three times in the window, so the hourly report repeats.
const CONFLICT_WINDOW_MS = 15 * 60_000
const CONFLICT_ALERT_COUNT = 3
const CONFLICT_ALERT_MIN_SPAN_MS = 60_000
const CONFLICT_ALERT_INTERVAL_MS = 60 * 60_000
/** Per agent: when the main agent was last told about a conflict (survives a bridge restart in this process). */
const lastConflictAlertAt = new Map<string, number>()

async function run(b: Bridge, deps: BridgeDeps): Promise<void> {
  const agent = b.agent
  const dir = telegramCodexSpoolDir(agent)
  const sleep = deps.sleep ?? realSleep
  const aborted = new Promise<'aborted'>(r => b.abort.signal.addEventListener('abort', () => r('aborted'), { once: true }))
  const wait = async (ms: number) => { await Promise.race([sleep(ms), aborted]) }
  let transientMs = TRANSIENT_START_MS
  let conflictMs = CONFLICT_START_MS
  let tokenMissing = false
  const conflictTimes: number[] = []
  const deliverAll = () => {
    for (const ref of spoolEntries(dir)) {
      try {
        deliverTelegramSpoolEntry(agent, dir, ref, deps)
      } catch (e2) {
        logger.warn({ agent, ref, err: e2 instanceof Error ? e2.name : 'error' },
          'telegram codex bridge: a spooled entry was not handed on; kept for the next pass')
      }
    }
  }
  while (!b.stopped) {
    let token: string | null = null
    try {
      // What a previous pass spooled but did not hand on yet goes first.
      deliverAll()
      token = deps.readToken(agent)
      if (token === null) {
        if (!tokenMissing) logger.warn({ agent }, 'telegram codex bridge: no bot token in the agent\'s channel .env; waiting')
        tokenMissing = true
        await wait(NO_TOKEN_WAIT_MS)
        continue
      }
      if (tokenMissing) logger.info({ agent }, 'telegram codex bridge: bot token found')
      tokenMissing = false
      const botId = telegramBotId(token)
      if (botId === null) {
        logger.error({ agent }, 'telegram codex bridge: the bot token is malformed; waiting 5 min')
        await wait(FATAL_WAIT_MS)
        continue
      }
      const allow = readTelegramAllowlist(deps.agentDir(agent))
      let offset = readOffset(agent, botId, (deps.now ?? Date.now)())
      const updates = await Promise.race([deps.getUpdates(token, offset, LONG_POLL_S, POLL_LIMIT, b.abort.signal), aborted])
      if (updates === 'aborted' || b.stopped) break
      transientMs = TRANSIENT_START_MS
      conflictMs = CONFLICT_START_MS
      let accepted = 0
      for (const raw of updates) {
        const ev = mapUpdate(raw)
        if (ev !== null && acceptUpdate(ev, allow)) { spoolWrite(agent, dir, ev); accepted++ }
        // Only after the entry is on disk does the offset move past the update.
        if (raw.update_id + 1 > offset) { offset = raw.update_id + 1; writeOffset(agent, botId, offset) }
      }
      if (updates.length > 0) logger.info({ agent, updates: updates.length, accepted }, 'telegram codex bridge: poll')
      deliverAll()
    } catch (e) {
      if (b.stopped) break
      if (e instanceof TelegramApiError) {
        const err = redact(e.message, token)
        if (e.kind === 'fatal') {
          logger.error({ agent, kind: e.kind }, 'telegram codex bridge: the bot token was refused; waiting 5 min')
          await wait(FATAL_WAIT_MS)
        } else if (e.kind === 'rate_limit') {
          const ms = Math.max(1, e.retryAfterSec ?? 1) * 1000
          logger.warn({ agent, kind: e.kind, wait_ms: ms }, 'telegram codex bridge: rate limited')
          await wait(ms)
        } else if (e.kind === 'conflict') {
          logger.warn({ agent, kind: e.kind, wait_ms: conflictMs }, 'telegram codex bridge: another poller holds this bot')
          const t = (deps.now ?? Date.now)()
          conflictTimes.push(t)
          while (conflictTimes.length > 0 && t - conflictTimes[0]! > CONFLICT_WINDOW_MS) conflictTimes.shift()
          const last = lastConflictAlertAt.get(agent)
          if (conflictTimes.length >= CONFLICT_ALERT_COUNT && t - conflictTimes[0]! >= CONFLICT_ALERT_MIN_SPAN_MS
              && (last === undefined || t - last >= CONFLICT_ALERT_INTERVAL_MS)) {
            lastConflictAlertAt.set(agent, t)
            try { deps.alertMainAgent(telegramCodexConflictAlertText(agent)) } catch (e2) {
              logger.warn({ agent, err: e2 instanceof Error ? e2.name : 'error' }, 'telegram codex bridge: main agent alert failed')
            }
          }
          await wait(conflictMs)
          conflictMs = Math.min(conflictMs * 2, CONFLICT_MAX_MS)
        } else {
          logger.warn({ agent, kind: e.kind, wait_ms: transientMs, err }, 'telegram codex bridge: poll failed; retrying with backoff')
          await wait(transientMs)
          transientMs = Math.min(transientMs * 2, TRANSIENT_MAX_MS)
        }
      } else {
        logger.warn({ agent, kind: 'transient', wait_ms: transientMs, err: redact(e instanceof Error ? e.message : String(e), token) },
          'telegram codex bridge: pass failed; retrying with backoff')
        await wait(transientMs)
        transientMs = Math.min(transientMs * 2, TRANSIENT_MAX_MS)
      }
    }
  }
}

/** Start the agent's bridge (idempotent). */
export function startTelegramCodexBridge(agent: string, deps: BridgeDeps = defaultDeps): void {
  if (bridges.has(agent)) return
  const b: Bridge = { agent, stopped: false, abort: new AbortController(), done: Promise.resolve() }
  b.done = run(b, deps).catch((e: unknown) => {
    logger.error({ agent, err: e instanceof Error ? e.name : 'error' }, 'telegram codex bridge: loop crashed')
  }).finally(() => { if (bridges.get(agent) === b) bridges.delete(agent) })
  bridges.set(agent, b)
}

/** Stop the agent's bridge: the in-flight long poll is abandoned and the promise resolves once the loop has exited. */
export function stopTelegramCodexBridge(agent: string): Promise<void> {
  const b = bridges.get(agent)
  if (!b) return Promise.resolve()
  b.stopped = true
  b.abort.abort()
  bridges.delete(agent)
  return b.done
}

export function telegramCodexBridgeRunning(agent: string): boolean {
  return bridges.has(agent)
}
