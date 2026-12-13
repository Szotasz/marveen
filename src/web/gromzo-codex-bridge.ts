// CODEXGROMZOCH1213: the Gromzo channel of a relay-mode Codex agent.
//
// A Claude agent hears Gromzo through the gromzo-channel plugin, which talks to mxd's agent.sock from inside the
// agent's own session. A relay-mode Codex agent runs in a sandbox that hides the mxd run dir and has no network, and
// Codex has no channel notifications. So the dashboard (outside every sandbox) holds the agent's ONE agent.sock
// connection here:
// - inbound: recv -> the message is written to the agent's spool on disk first (only then is it taken) -> an
//   inter-agent row the server signs (createAgentMessage) -> the message router types it into the Codex pane with the
//   existing envelope: the verified owner's plain text as the owner's channel message (telegram-coordinator lane),
//   everything else from "gromzo", which the router frames untrusted;
// - outbound: the agent's reply and typing shim tools reach the dashboard through the relay daemon
//   (routes/gromzo-relay.ts), which runs the fleet freeze and the outgoing-copy gate and then sends here.
// First round (Marveen 96596, K2): the owner DM only (owner scope). Attachments, voice, decision cards and team rooms
// are not delivered as the owner's words: they arrive as untrusted data with a line that says what was left out.
// The agent's mxd token is read from its file fresh on every connect and never leaves this process.

import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { PROJECT_ROOT } from '../config.js'
import { COORDINATOR_AGENT_ID } from '../channel-coordinator/ingest.js'
import { neutralizeChannelTags } from '../channel-coordinator.js'
import { createAgentMessage, getDb, hasAgentMessageContaining } from '../db.js'
import { logger } from '../logger.js'
import { gromzoTokenFile, MXD_AGENT_SOCK_DEFAULT } from './agent-extra-channels.js'

/** The sender id of a Gromzo message that is not the verified owner's plain text: the router frames it untrusted. */
export const GROMZO_UNTRUSTED_SENDER = 'gromzo'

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

function escapeUntrusted(t: string): string {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;')
}

/** What a message that is not the owner's plain text says it is, without its payload ids. */
function leftOutLine(m: MxdIncoming): string {
  if (m.voice !== undefined) return '[a voice-assistant message: not delivered as the owner\'s words in this channel]'
  if (m.decision !== undefined || m.room_kind === 'decisions') return '[a decision answer: decision cards are not handled in this channel]'
  if (m.attachment !== undefined || m.attachments !== undefined) return '[an attachment: attachments are not handled in this channel; ask the owner to send the text]'
  if (m.room_kind !== undefined) return '[a team-room message: team rooms are not handled in this channel]'
  return ''
}

/** The row the router delivers: sender id, content. `ref` is the spool entry's id, kept in the block for dedup. */
export function renderForCodex(m: MxdIncoming, ref: string): { from: string; content: string; owner: boolean } {
  if (isOwnerPlainText(m)) {
    const attrs = ['source="gromzo"', `ref="${ref}"`]
    if (LEDGER_KEY_RE.test(String(m.chat))) attrs.push(`chat_id="${m.chat}"`)
    if (LEDGER_KEY_RE.test(String(m.msg))) attrs.push(`message_id="${m.msg}"`)
    attrs.push('sender_role="owner"', 'verified="true"')
    const body = neutralizeChannelTags((m.body as string) || '(empty message)')
    return { from: COORDINATOR_AGENT_ID, owner: true, content: `<channel ${attrs.join(' ')}>\n${body}\n</channel>\nReply with the marveen_gromzo_reply tool.` }
  }
  const owner = m.sender_role === 'owner' && m.verified === true
  const reason = owner ? 'the owner, in a form this channel does not deliver as their words'
    : m.sender_role === 'colleague' ? 'a colleague, not the owner' : 'not the verified owner'
  const name = cleanName(m.sender_name)
  const text = [leftOutLine(m), typeof m.body === 'string' ? m.body : ''].filter(s => s !== '').join('\n')
  return {
    from: GROMZO_UNTRUSTED_SENDER,
    owner: false,
    content: `Gromzo message (ref ${ref}${name ? `, from ${name}` : ''}):\n<untrusted source="gromzo" reason="${reason}">\n${escapeUntrusted(text)}\n</untrusted>`,
  }
}

export function gromzoSpoolDir(agent: string): string {
  return join(PROJECT_ROOT, 'store', 'codex-gromzo', agent, 'spool')
}

/** Write one received message to the spool and fsync it: only after this does the bridge count it as taken. */
export function spoolWrite(dir: string, m: MxdIncoming, now: number = Date.now()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ref = `${String(now).padStart(13, '0')}-${randomBytes(6).toString('hex')}`
  const fd = openSync(join(dir, `${ref}.json`), 'wx', 0o600)
  try {
    writeSync(fd, JSON.stringify(m))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  return ref
}

/** The spool entries in arrival order (a damaged name is skipped, never read). */
export function spoolEntries(dir: string): string[] {
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return [] }
  return names.filter(n => n.endsWith('.json') && REF_RE.test(n.slice(0, -5))).map(n => n.slice(0, -5)).sort()
}

export interface BridgeDeps {
  enqueue: (from: string, to: string, content: string) => void
  alreadyQueued: (from: string, to: string, ref: string) => boolean
  ledgerIn: (agent: string, m: MxdIncoming) => void
}

/** Hand one spooled message to the router, then drop the spool entry. A crash between the two leaves the entry,
 *  and the next pass finds the row by its ref and only drops it. */
export function deliverSpoolEntry(agent: string, dir: string, ref: string, deps: BridgeDeps): void {
  const path = join(dir, `${ref}.json`)
  let m: MxdIncoming
  try {
    m = JSON.parse(readFileSync(path, 'utf-8')) as MxdIncoming
  } catch (e) {
    logger.error({ agent, ref, err: e instanceof Error ? e.message : String(e) }, 'gromzo codex bridge: unreadable spool entry left in place')
    return
  }
  const row = renderForCodex(m, ref)
  if (!deps.alreadyQueued(row.from, agent, ref)) {
    deps.enqueue(row.from, agent, row.content)
    if (row.owner) deps.ledgerIn(agent, m)
  }
  unlinkSync(path)
}

const defaultDeps: BridgeDeps = {
  enqueue: (from, to, content) => { createAgentMessage(from, to, content, 'gromzo codex bridge') },
  alreadyQueued: (from, to, ref) => hasAgentMessageContaining(from, to, `ref ${ref}`, 0) || hasAgentMessageContaining(from, to, `ref="${ref}"`, 0),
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
  constructor(private readonly path: string, private readonly timeoutMs = 30_000) {}

  open(): Promise<void> {
    this.close()
    return new Promise((resolve, reject) => {
      const s = net.createConnection(this.path, () => resolve())
      const mine: typeof this.waiters = []
      let buf = ''
      s.once('error', reject)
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
    s?.destroy()
  }
}

interface Bridge {
  agent: string
  conn: MxdConn
  stopped: boolean
  /** The owner DM's ledger key from the owner's last message (null until one came). */
  chat: string | null
}

const bridges = new Map<string, Bridge>()

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms).unref())

function readToken(file: string): string | null {
  try {
    const t = readFileSync(file, 'utf8').trim()
    return /^[A-Za-z0-9_-]{43}$/.test(t) ? t : null
  } catch { return null }
}

async function connect(b: Bridge, sockPath: string): Promise<string | null> {
  const tokenFile = gromzoTokenFile(b.agent, sockPath)
  const token = tokenFile === null ? undefined : readToken(tokenFile)
  if (token === null) return 'token_not_ready'
  await b.conn.open()
  const r = await b.conn.call(token === undefined ? { verb: 'hello', agent: b.agent } : { verb: 'hello', agent: b.agent, token })
  if (r.ok !== true) {
    b.conn.close()
    return typeof r.error === 'string' ? r.error : 'unknown'
  }
  return null
}

async function run(b: Bridge, sockPath: string, deps: BridgeDeps): Promise<void> {
  const dir = gromzoSpoolDir(b.agent)
  let backoff = 1000
  while (!b.stopped) {
    try {
      // What a previous run took from mxd but did not hand on yet goes first.
      for (const ref of spoolEntries(dir)) deliverSpoolEntry(b.agent, dir, ref, deps)
      if (!b.conn.connected) {
        const refused = await connect(b, sockPath)
        if (refused !== null) {
          logger.warn({ agent: b.agent, code: refused }, 'gromzo codex bridge: mxd hello not accepted; retrying')
          await sleep(backoff)
          backoff = Math.min(backoff * 2, 60_000)
          continue
        }
        backoff = 1000
        logger.info({ agent: b.agent }, 'gromzo codex bridge: connected to mxd')
      }
      const r = await b.conn.call({ verb: 'recv' })
      if (r.ok !== true) throw new Error(`recv: ${String(r.error)}`)
      if (r.empty || !r.message || typeof r.message !== 'object') { await sleep(1000); continue }
      const m = r.message as MxdIncoming
      const ref = spoolWrite(dir, m)
      if (isOwnerPlainText(m) && LEDGER_KEY_RE.test(String(m.chat))) b.chat = String(m.chat)
      deliverSpoolEntry(b.agent, dir, ref, deps)
    } catch (e) {
      if (b.stopped) break
      logger.warn({ agent: b.agent, err: e instanceof Error ? e.message : String(e) }, 'gromzo codex bridge: connection lost; reconnecting')
      b.conn.close()
      await sleep(backoff)
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
}

/** Start the agent's bridge (idempotent). */
export function startGromzoCodexBridge(agent: string, sockPath: string = MXD_AGENT_SOCK_DEFAULT, deps: BridgeDeps = defaultDeps): void {
  if (bridges.has(agent)) return
  const b: Bridge = { agent, conn: new MxdConn(sockPath), stopped: false, chat: null }
  bridges.set(agent, b)
  void run(b, sockPath, deps).finally(() => { if (bridges.get(agent) === b) bridges.delete(agent) })
}

export function stopGromzoCodexBridge(agent: string): void {
  const b = bridges.get(agent)
  if (!b) return
  b.stopped = true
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
  const r = await b.conn.call({ verb: 'send', body: text })
  return { error: r.ok === true ? null : typeof r.error === 'string' ? r.error : 'send_failed', chat: b.chat }
}

export async function gromzoCodexTyping(agent: string, on: boolean): Promise<string | null> {
  const b = bridges.get(agent)
  if (!b || !b.conn.connected) return 'not_connected'
  const r = await b.conn.call({ verb: 'typing', on })
  return r.ok === true ? null : typeof r.error === 'string' ? r.error : 'typing_failed'
}
