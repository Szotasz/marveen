// CODEXGROMZOCH1213: the Gromzo channel of a relay-mode Codex agent.
//
// A Claude agent hears Gromzo through the gromzo-channel plugin, which talks to mxd's agent.sock from inside the
// agent's own session. A relay-mode Codex agent runs in a sandbox that hides the mxd run dir and has no network, and
// Codex has no channel notifications. So the dashboard (outside every sandbox) holds the agent's ONE agent.sock
// connection here:
// - inbound: recv -> the message is written to the agent's spool on disk first (only then is it taken) -> an
//   inter-agent row the server signs (createAgentMessage) -> the message router types it into the Codex pane: the
//   verified owner's plain text from GROMZO_OWNER_SENDER_ID ('gromzo-inbound': the server builds the envelope and
//   escapes the text at delivery, as for the desktop companion), everything else from GROMZO_SENDER_ID, which the
//   router frames untrusted. Owner and verified come from mxd's frame fields only, never from the text. The live path
//   hands on the message it got from recv, from memory; the spool is only the crash replay. A spool entry carries the
//   server's HMAC (the inbound-sig key) over agent, ref and the message, and only a signed entry can become an owner
//   row on replay: an entry another local process wrote is at most an untrusted row (Dani, #3523 review 6322853427).
//   The spool entry is deleted as soon as the row is written: the owner's text stays on disk only between recv and the row;
// - outbound: the agent's reply and typing shim tools reach the dashboard through the relay daemon
//   (routes/gromzo-relay.ts), which runs the fleet freeze and the outgoing-copy gate and then sends here.
// First round (Marveen 96596, K2): the owner DM only (owner scope). Attachments, voice, decision cards and team rooms
// are not delivered as the owner's words: they arrive as untrusted data with a line that says what was left out.
// The agent's mxd token is read from its file fresh on every connect and never leaves this process.
// GTYPINGAUTOCODEX1214 (owner decision 12-14 19:23): the typing notice is the bridge's job, as the gromzo-channel
// plugin does it for a Claude agent: on when the owner's message is handed to the agent, refreshed, off when the reply
// goes out, at most TYPING_MAX_MS. The agent's own typing tool stays.

import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { PROJECT_ROOT } from '../config.js'
import { createAgentMessage, getDb } from '../db.js'
import { isFleetFrozen } from './fleet-freeze.js'
import { ensureInboundSigKey, readInboundSigKey } from '../inbound-sig.js'
import { logger } from '../logger.js'
import { gromzoTokenFile, MXD_AGENT_SOCK_DEFAULT } from './agent-extra-channels.js'
import { GROMZO_OWNER_SENDER_ID, GROMZO_SENDER_ID } from './sanitize.js'

/** One message as mxd's agent.sock hands it out (marveen-mxd agent_sock.rs Incoming); only the fields read here. */
export interface MxdIncoming {
  sender_role?: unknown
  verified?: unknown
  kind?: unknown
  body?: unknown
  attachment?: unknown
  attachments?: unknown
  room_kind?: unknown
  voice?: unknown
  decision?: unknown
  sender_name?: unknown
  chat?: unknown
  msg?: unknown
  ts_ms?: unknown
}

const LEDGER_KEY_RE = /^gz[0-9a-f]{20}$/
const REF_RE = /^[0-9]{13}-[0-9a-f]{12}$/

/** Whether this is the verified owner's plain text in the owner DM: the only shape delivered as the owner's words. */
export function isOwnerPlainText(m: MxdIncoming): boolean {
  return m.sender_role === 'owner' && m.verified === true && m.room_kind === undefined && m.voice === undefined
    && m.decision === undefined && m.attachment === undefined && m.attachments === undefined
    && m.kind === 'text' && typeof m.body === 'string'
}

function cleanName(n: unknown): string {
  return (typeof n === 'string' ? n : '').replace(/[^\p{L}\p{N} .,'()_-]/gu, '').trim().slice(0, 64)
}

/** What a message that is not the owner's plain text says it is, without its payload ids. */
function leftOutLine(m: MxdIncoming): string {
  if (m.voice !== undefined) return '[a voice-assistant message: not delivered as the owner\'s words in this channel]'
  if (m.decision !== undefined || m.room_kind === 'decisions') return '[a decision answer: decision cards are not handled in this channel]'
  if (m.attachment !== undefined || m.attachments !== undefined) return '[an attachment: attachments are not handled in this channel; ask the owner to send the text]'
  if (m.room_kind !== undefined) return '[a team-room message: team rooms are not handled in this channel]'
  return ''
}

/** The row the router delivers: sender id and content. The owner's row is the raw text (the envelope is built and the
 *  text escaped at delivery, prompt-safety.ts wrapGromzoInbound); any other row is a plain description the router
 *  wraps as untrusted data. */
export function renderForCodex(m: MxdIncoming): { from: string; content: string; owner: boolean } {
  if (isOwnerPlainText(m)) return { from: GROMZO_OWNER_SENDER_ID, owner: true, content: (m.body as string) || '(empty message)' }
  const owner = m.sender_role === 'owner' && m.verified === true
  const who = owner ? 'the owner, in a form this channel does not deliver as their words'
    : m.sender_role === 'colleague' ? 'a colleague, not the owner' : 'not the verified owner'
  const name = cleanName(m.sender_name)
  const lines = [`Gromzo message${name ? ` from ${name}` : ''} (${who}):`, leftOutLine(m), typeof m.body === 'string' ? m.body : '']
  return { from: GROMZO_SENDER_ID, owner: false, content: lines.filter(l => l !== '').join('\n') }
}

/** The row's origin note: the spool ref, which a second pass looks for instead of queuing the message twice. */
export function spoolOriginNote(ref: string): string {
  return `gromzo:${ref}`
}

export function gromzoSpoolDir(agent: string): string {
  return join(PROJECT_ROOT, 'store', 'codex-gromzo', agent, 'spool')
}

function storeDir(): string {
  return join(PROJECT_ROOT, 'store')
}

/** The spool entry's HMAC: bound to the agent and the ref, so a signed entry cannot be copied to another agent or
 *  under another ref (a second row). Domain-separated from the row signature by its first line. */
function spoolSig(key: Buffer, agent: string, ref: string, json: string): string {
  return createHmac('sha256', key).update(`gromzo-spool-v1\n${agent}\n${ref}\n${json}`, 'utf8').digest('hex')
}

/** Write one received message to the spool, signed with the server's key, and fsync it: only after this does the
 *  bridge count it as taken. Without a key the entry is written unsigned (a replay then gives an untrusted row). */
export function spoolWrite(agent: string, dir: string, m: MxdIncoming, now: number = Date.now()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ref = `${String(now).padStart(13, '0')}-${randomBytes(6).toString('hex')}`
  const json = JSON.stringify(m)
  const key = ensureInboundSigKey(storeDir())
  const fd = openSync(join(dir, `${ref}.json`), 'wx', 0o600)
  try {
    writeSync(fd, JSON.stringify({ m: json, sig: key ? spoolSig(key, agent, ref, json) : null }))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return ref
}

/** Read a spool entry. `signed` is true only when the server's HMAC over (agent, ref, message) checks out. */
export function spoolRead(agent: string, dir: string, ref: string): { m: MxdIncoming; signed: boolean } {
  const raw = JSON.parse(readFileSync(join(dir, `${ref}.json`), 'utf-8')) as { m?: unknown; sig?: unknown }
  if (typeof raw !== 'object' || raw === null || typeof raw.m !== 'string') throw new Error('not a spool entry')
  const m = JSON.parse(raw.m) as MxdIncoming
  if (typeof m !== 'object' || m === null) throw new Error('not a spool entry')
  const key = readInboundSigKey(storeDir())
  if (!key || typeof raw.sig !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sig)) return { m, signed: false }
  const want = Buffer.from(spoolSig(key, agent, ref, raw.m), 'hex')
  const got = Buffer.from(raw.sig, 'hex')
  return { m, signed: want.length === got.length && timingSafeEqual(want, got) }
}

/** The spool entries in arrival order (a damaged name is skipped, never read). */
export function spoolEntries(dir: string): string[] {
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return [] }
  return names.filter(n => n.endsWith('.json') && REF_RE.test(n.slice(0, -5))).map(n => n.slice(0, -5)).sort()
}

export interface BridgeDeps {
  enqueue: (from: string, to: string, content: string, originNote: string) => void
  alreadyQueued: (from: string, to: string, originNote: string) => boolean
  ledgerIn: (agent: string, m: MxdIncoming) => void
  /** Tests only: the loop's wait, so every backoff it writes can be read. */
  sleep?: (ms: number) => Promise<void>
  /** Tests only: the typing notice's clock (a fake one drives the refresh and the time limit). */
  typingTimers?: TypingTimers
}

/** Hand one message to the router under its spool ref, then drop the spool entry. A crash between the two leaves the
 *  entry, and the next pass finds the row by its ref and only drops it. The live path passes the message it got from
 *  recv; the owner role is never read back from the disk there. Returns whether an owner row was queued now. */
export function deliverMessage(agent: string, dir: string, ref: string, m: MxdIncoming, deps: BridgeDeps): boolean {
  const row = renderForCodex(m)
  const note = spoolOriginNote(ref)
  let ownerQueued = false
  if (!deps.alreadyQueued(row.from, agent, note)) {
    deps.enqueue(row.from, agent, row.content, note)
    if (row.owner) { deps.ledgerIn(agent, m); ownerQueued = true }
  }
  unlinkSync(join(dir, `${ref}.json`))
  return ownerQueued
}

// GTYPINGAUTOCODEX1214: the same refresh and limit as the gromzo-channel plugin's TypingKeeper (marveen-mxd
// plugin/gromzo-channel/typing.ts, #103), so a Codex agent shows the notice like a Claude agent. A Matrix typing notice
// expires on its own after 4 s (matrix-sdk), so it is refreshed just after 3 s. The limit: a Codex turn with tool calls
// can take minutes, and the plugin's 10 minutes is what the owner already sees from the Claude agents; past it a
// session that never replies does not leave the owner looking at "typing".
export const TYPING_REFRESH_MS = 3_200
export const TYPING_MAX_MS = 10 * 60_000

export interface TypingTimers {
  every: (fn: () => void, ms: number) => unknown
  cancel: (h: unknown) => void
  now: () => number
}

const realTypingTimers: TypingTimers = {
  every: (fn, ms) => { const h = setInterval(fn, ms); h.unref(); return h },
  cancel: (h) => clearInterval(h as NodeJS.Timeout),
  now: () => Date.now(),
}

/** The bridge's typing notice for one agent: one timer however many owner messages arrive. A failed notice is
 *  cosmetic: it never fails the delivery or the reply, and a failing refresh is logged once per on period. */
export class TypingKeeper {
  private handle: unknown = null
  private since = 0
  private starts = 0
  private onFailed = false

  constructor(
    private readonly send: (on: boolean) => Promise<void>,
    private readonly log: (msg: string) => void,
    private readonly timers: TypingTimers = realTypingTimers,
  ) {}

  get active(): boolean { return this.handle !== null }

  /** How many starts there were: a reply reads it before it sends (stopUnlessStartedSince). */
  get mark(): number { return this.starts }

  /** On, and kept on. A start while on only restarts the TYPING_MAX_MS window (one timer, never a second). */
  start(): void {
    this.since = this.timers.now()
    this.starts += 1
    if (this.handle !== null) return
    this.onFailed = false
    this.push(true)
    this.handle = this.timers.every(() => {
      if (this.timers.now() - this.since >= TYPING_MAX_MS) { this.stop(); return }
      this.push(true)
    }, TYPING_REFRESH_MS)
  }

  /** Off. Sends the off notice only when it was on, so a reply without a start sends nothing extra. */
  stop(): void {
    if (!this.halt()) return
    this.push(false)
  }

  /** A reply's stop: off, unless an owner message arrived (a start) after the reply began: that one is not answered
   *  yet, so the notice stays on for it. */
  stopUnlessStartedSince(mark: number): void {
    if (this.starts !== mark) return
    this.stop()
  }

  /** The timer goes, nothing is sent (the bridge stops, or the agent's own tool sends its off). True if it was on. */
  halt(): boolean {
    if (this.handle === null) return false
    this.timers.cancel(this.handle)
    this.handle = null
    return true
  }

  private push(on: boolean): void {
    let p: Promise<void>
    try { p = this.send(on) } catch (e) { p = Promise.reject(e) }
    p.then(
      () => { if (on) this.onFailed = false },
      (e: unknown) => {
        if (on && this.onFailed) return
        if (on) this.onFailed = true
        this.log(`typing ${on ? 'on' : 'off'} failed: ${e instanceof Error ? e.message : String(e)}`)
      },
    )
  }
}

/** Crash replay of one spool entry. Only an entry the server signed can become an owner row; an unsigned or wrongly
 *  signed one is delivered as an untrusted row at most (its owner and verified fields are not believed), and logged. */
export function deliverSpoolEntry(agent: string, dir: string, ref: string, deps: BridgeDeps): void {
  let entry: { m: MxdIncoming; signed: boolean }
  try {
    entry = spoolRead(agent, dir, ref)
  } catch (e) {
    // Set aside once (spoolEntries no longer picks up the .bad name), so the loop does not retry it every second.
    // A torn write (an empty file after 'wx') is enough to get here (Samu, #3523 review 6322919761).
    let aside = true
    try { renameSync(join(dir, `${ref}.json`), join(dir, `${ref}.json.bad`)) } catch { aside = false }
    logger.error({ agent, ref, aside, err: e instanceof Error ? e.message : String(e) },
      aside ? 'gromzo codex bridge: unreadable spool entry set aside as .bad' : 'gromzo codex bridge: unreadable spool entry could not be set aside')
    return
  }
  let m = entry.m
  if (!entry.signed) {
    logger.warn({ agent, ref }, 'gromzo codex bridge: spool entry without a valid server signature: delivered untrusted, never as the owner')
    m = { ...m, verified: false }
  }
  deliverMessage(agent, dir, ref, m, deps)
}

const defaultDeps: BridgeDeps = {
  enqueue: (from, to, content, note) => { createAgentMessage(from, to, content, note) },
  alreadyQueued: (from, to, note) => getDb()
    .prepare('SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND origin_note = ? LIMIT 1').get(from, to, note) !== undefined,
  ledgerIn: (agent, m) => {
    if (!LEDGER_KEY_RE.test(String(m.chat)) || !LEDGER_KEY_RE.test(String(m.msg))) return
    const ts = typeof m.ts_ms === 'number' && Number.isSafeInteger(m.ts_ms) && m.ts_ms > 0 ? new Date(m.ts_ms).toISOString() : null
    getDb().prepare(
      `INSERT OR IGNORE INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at, source, sender_name, sender_role)
       VALUES (?, ?, 'in', ?, ?, ?, ?, 'gromzo', ?, 'owner')`,
    ).run(agent, String(m.chat), String(m.msg), String(m.body), ts, Math.floor(Date.now() / 1000), cleanName(m.sender_name) || null)
  },
}

/** Write one outbound reply to the conversation ledger, under the owner DM's key when the bridge knows it. */
export function ledgerOut(agent: string, chat: string | null, text: string): void {
  if (chat === null || !LEDGER_KEY_RE.test(chat)) return
  getDb().prepare(
    `INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at, source)
     VALUES (?, ?, 'out', NULL, ?, ?, ?, 'gromzo')`,
  ).run(agent, chat, text, new Date().toISOString(), Math.floor(Date.now() / 1000))
}

/** A newline-JSON client of agent.sock: one request, one reply, in order (the plugin's mxd.ts MxdClient). */
class MxdConn {
  private sock: net.Socket | null = null
  private waiters: Array<{ ok: (line: string) => void; fail: (e: Error) => void }> = []
  /** The socket mxd accepted the hello on (GTYPINGAUTOCODEX1214): a timer-driven typing notice waits for it, so it
   *  never goes out on a new connection before the hello. */
  private helloSock: net.Socket | null = null
  constructor(private readonly path: string, private readonly timeoutMs = 30_000) {}

  /** Connected and past mxd's accepted hello. */
  get ready(): boolean { return this.sock !== null && this.helloSock === this.sock }

  markHello(): void { this.helloSock = this.sock }

  open(): Promise<void> {
    this.close()
    return new Promise((resolve, reject) => {
      const s = net.createConnection(this.path, () => resolve())
      const mine: typeof this.waiters = []
      let buf = ''
      // Before the connect this rejects the open; after it the 'close' that follows fails the waiters. Never an
      // unhandled 'error' event: that would take the dashboard down (Samu 97117, 3).
      s.on('error', reject)
      s.setEncoding('utf8')
      s.on('data', (d: string) => {
        buf += d
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          mine.shift()?.ok(line)
        }
      })
      s.on('close', () => {
        if (this.sock === s) this.sock = null
        for (const w of mine.splice(0)) w.fail(new Error('mxd closed'))
      })
      this.sock = s
      this.waiters = mine
    })
  }

  get connected(): boolean { return this.sock !== null }

  call(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const s = this.sock
    if (!s) return Promise.reject(new Error('not connected'))
    const waiters = this.waiters
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        // The order of replies on this connection is unknown now: drop it; the loop reconnects.
        if (this.sock === s) this.close(); else s.destroy()
        reject(new Error('mxd timeout'))
      }, this.timeoutMs)
      t.unref()
      waiters.push({
        ok: (line) => { clearTimeout(t); try { resolve(JSON.parse(line) as Record<string, unknown>) } catch (e) { reject(e as Error) } },
        fail: (e) => { clearTimeout(t); reject(e) },
      })
      s.write(JSON.stringify(req) + '\n')
    })
  }

  close(): void {
    const s = this.sock
    this.sock = null
    this.helloSock = null
    s?.destroy()
  }
}

interface Bridge {
  agent: string
  conn: MxdConn
  stopped: boolean
  /** The owner DM's ledger key from the owner's last message (null until one came). */
  chat: string | null
  typing: TypingKeeper
}

/** The bridge's own typing notice: only on a connection past the hello, and never while the fleet is frozen (nothing
 *  goes out then, as on the relay route). */
function bridgeTypingSend(b: Bridge): (on: boolean) => Promise<void> {
  return async (on) => {
    if (isFleetFrozen()) return
    if (!b.conn.ready) throw new Error('not_connected')
    const r = await b.conn.call({ verb: 'typing', on })
    if (r.ok !== true) throw new Error(typeof r.error === 'string' ? r.error : 'typing_failed')
  }
}

const bridges = new Map<string, Bridge>()

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms).unref())

function readToken(file: string): string | null {
  try {
    const t = readFileSync(file, 'utf8').trim()
    return /^[A-Za-z0-9_-]{43}$/.test(t) ? t : null
  } catch { return null }
}

/** MXDTOKENPATHEXPORT1214: whether the token file's dir (mxd's `tokens`) is CERTAINLY not there: lstat says ENOENT.
 *  Any other answer, a dir, a file in its place or an error, is false: only a certain "no" may lead to a tokenless
 *  hello, everything else waits. The twin of the gromzo-channel plugin's tokenDirAbsent (marveen-mxd #130). */
export function tokenDirAbsent(file: string): boolean {
  try {
    lstatSync(dirname(file))
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

async function connect(b: Bridge, sockPath: string): Promise<string | null> {
  const tokenFile = gromzoTokenFile(b.agent, sockPath)
  let token = tokenFile === null ? undefined : readToken(tokenFile)
  if (token === null) {
    // MXDTOKENPATHEXPORT1214 (Samu 42282): gromzoTokenFile gives the path also when mxd's tokens dir is not there, so
    // an OLDER mxd (one that never makes it) is judged here, on the REAL connection, as the plugin does: mxd makes
    // `tokens` before it binds any socket, so a live agent.sock with no tokens dir is an mxd that asks for no token.
    // The dir is looked at again AFTER the connect (a new mxd starting in between has made it by then). A missing
    // file in a present dir, or anything but a certain "no", waits: token_not_ready, never a tokenless hello.
    if (tokenFile === null || !tokenDirAbsent(tokenFile)) return 'token_not_ready'
    await b.conn.open()
    if (!tokenDirAbsent(tokenFile)) {
      b.conn.close()
      return 'token_not_ready'
    }
    logger.warn({ agent: b.agent, tokenFile }, 'gromzo codex bridge: no tokens dir while agent.sock answers (an older mxd): hello without a token')
    token = undefined
  } else {
    await b.conn.open()
  }
  const r = await b.conn.call(token === undefined ? { verb: 'hello', agent: b.agent } : { verb: 'hello', agent: b.agent, token })
  if (r.ok !== true) {
    b.conn.close()
    return typeof r.error === 'string' ? r.error : 'unknown'
  }
  b.conn.markHello()
  return null
}

async function run(b: Bridge, sockPath: string, deps: BridgeDeps): Promise<void> {
  const dir = gromzoSpoolDir(b.agent)
  const wait = deps.sleep ?? sleep
  // GROMZORELAYGATEASYNC1214 (Dani 97174, Samu 97178/97220): the wait grows on every refusal and every lost connection,
  // and only a recv that mxd answered resets it. A hello that mxd accepts is not enough: since mxd #129 a second
  // receiver's hello is accepted and its recv is refused (receiver_taken), so a reset on connect made the bridge
  // reconnect every second while another receiver held the agent's scope.
  let backoff = 1000
  const backOff = async () => {
    await wait(backoff)
    backoff = Math.min(backoff * 2, 60_000)
  }
  while (!b.stopped) {
    try {
      // What a previous run took from mxd but did not hand on yet goes first.
      for (const ref of spoolEntries(dir)) deliverSpoolEntry(b.agent, dir, ref, deps)
      if (!b.conn.connected) {
        const refused = await connect(b, sockPath)
        if (refused !== null) {
          // MXDHARDEN1213 (Samu 97117, 5): mxd keeps one receiver per agent scope; when another one holds it, the hello
          // is refused, and the bridge waits and tries again (never a second receiver beside it).
          logger.warn({ agent: b.agent, code: refused }, 'gromzo codex bridge: mxd hello not accepted (refused, token not ready, or another receiver holds this agent); retrying with backoff')
          await backOff()
          continue
        }
        logger.info({ agent: b.agent }, 'gromzo codex bridge: connected to mxd')
      }
      const r = await b.conn.call({ verb: 'recv' })
      if (r.ok !== true && r.error === 'receiver_taken') {
        // mxd #129: another receiver holds this agent's scope. The bridge steps back and tries again later; it never
        // becomes a second receiver beside it.
        logger.warn({ agent: b.agent, wait_ms: backoff }, 'gromzo codex bridge: another receiver holds this agent in mxd (receiver_taken); retrying with backoff')
        b.conn.close()
        await backOff()
        continue
      }
      if (r.ok !== true) throw new Error(`recv: ${String(r.error)}`)
      backoff = 1000
      if (r.empty || !r.message || typeof r.message !== 'object') { await wait(1000); continue }
      const m = r.message as MxdIncoming
      const ref = spoolWrite(b.agent, dir, m)
      if (isOwnerPlainText(m) && LEDGER_KEY_RE.test(String(m.chat))) b.chat = String(m.chat)
      // GTYPINGAUTOCODEX1214: the owner's message is with the agent now, so the owner sees it typing. Only the live
      // path: a crash replay (above) hands on a message from before the restart, and the start is synchronous and
      // never throws, so a failing notice cannot hold up the delivery.
      if (deliverMessage(b.agent, dir, ref, m, deps)) b.typing.start()
    } catch (e) {
      if (b.stopped) break
      logger.warn({ agent: b.agent, err: e instanceof Error ? e.message : String(e) }, 'gromzo codex bridge: connection lost; reconnecting')
      b.conn.close()
      await backOff()
    }
  }
}

/** Start the agent's bridge (idempotent). */
export function startGromzoCodexBridge(agent: string, sockPath: string = MXD_AGENT_SOCK_DEFAULT, deps: BridgeDeps = defaultDeps): void {
  if (bridges.has(agent)) return
  const b = { agent, conn: new MxdConn(sockPath), stopped: false, chat: null } as Bridge
  b.typing = new TypingKeeper(bridgeTypingSend(b),
    (msg) => logger.warn({ agent }, `gromzo codex bridge: ${msg}`), deps.typingTimers)
  bridges.set(agent, b)
  void run(b, sockPath, deps).finally(() => { if (bridges.get(agent) === b) bridges.delete(agent) })
}

export function stopGromzoCodexBridge(agent: string): void {
  const b = bridges.get(agent)
  if (!b) return
  b.stopped = true
  // The timer goes with the bridge; no off is sent on the closing connection (the notice expires on its own in mxd).
  b.typing.halt()
  b.conn.close()
  bridges.delete(agent)
}

export function gromzoCodexBridgeRunning(agent: string): boolean {
  return bridges.has(agent)
}

/** Send the agent's reply to the owner DM over its connection. Returns mxd's refusal code, or null when it went out. */
export async function gromzoCodexSend(agent: string, text: string): Promise<{ error: string | null; chat: string | null }> {
  const b = bridges.get(agent)
  if (!b || !b.conn.connected) return { error: 'not_connected', chat: null }
  const mark = b.typing.mark
  const r = await b.conn.call({ verb: 'send', body: text })
  // GTYPINGAUTOCODEX1214: the reply is out, the notice goes off, unless a newer owner message came meanwhile.
  if (r.ok === true) b.typing.stopUnlessStartedSince(mark)
  return { error: r.ok === true ? null : typeof r.error === 'string' ? r.error : 'send_failed', chat: b.chat }
}

/** The agent's own typing tool. Its off also ends the bridge's refresh (else the next refresh would turn it back on);
 *  its on leaves the bridge's notice as it is. */
export async function gromzoCodexTyping(agent: string, on: boolean): Promise<string | null> {
  const b = bridges.get(agent)
  if (!b || !b.conn.connected) return 'not_connected'
  if (!on) b.typing.halt()
  const r = await b.conn.call({ verb: 'typing', on })
  return r.ok === true ? null : typeof r.error === 'string' ? r.error : 'typing_failed'
}
