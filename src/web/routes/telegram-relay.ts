import { join } from 'node:path'
import { channelStateDir, readChannelToken } from '../../channel-provider.js'
import { getDb } from '../../db.js'
import { logger } from '../../logger.js'
import { normalizeChatId } from '../../owner-chat.js'
import { agentDir } from '../agent-config.js'
import { isFleetFrozen } from '../fleet-freeze.js'
import { json, methodNotAllowed, readBodyOrRefuse } from '../http-helpers.js'
import { readTelegramAllowlist, telegramCodexBridgeRunning } from '../telegram-codex-bridge.js'
import { copyGateVerdict } from './gromzo-relay.js'
import type { RouteContext } from './types.js'

// TELEGRAMCODEX: the outbound half of a Codex-engine agent's Telegram channel (inbound: telegram-codex-bridge.ts).
//
//   POST /api/telegram-relay/reply   {agent, chat_id, text} -> 200 {ok:true, message_id}
//   POST /api/telegram-relay/typing  {agent, chat_id}       -> 200 {ok:true}
//
// Same shape as routes/gromzo-relay.ts. Sent with the agent's OWN bot token (read fresh, never a fallback), only to
// the agent's own allowlisted private chats. The token never appears in a log line or a response.

const MAX_BODY_BYTES = 64 * 1024
const MAX_TEXT_CHARS = 4096
const AGENT_RE = /^[a-z0-9-]{1,32}$/
const SEND_TIMEOUT_MS = 20_000

type BotApiAnswer = { ok?: boolean; error_code?: number; description?: string; result?: { message_id?: number } }
export type TelegramSendResult ={ ok: true; message_id: string | number | null } | { ok: false; error: string }
export type TelegramSend = (token: string, method: 'sendMessage' | 'sendChatAction', payload: Record<string, unknown>) => Promise<TelegramSendResult>

export interface TelegramRelayDeps {
  send: TelegramSend
  copyGateVerdict: (text: string) => string | null
}

/** Default transport: a fetch to the Bot API with a 20 s timeout. Errors carry only status / error_code / description. */
export const defaultTelegramSend: TelegramSend = async (token, method, payload) => {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), SEND_TIMEOUT_MS)
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    })
    let data: BotApiAnswer | null = null
    try { data = await r.json() as BotApiAnswer } catch { /* not JSON */ }
    if (r.ok && data?.ok === true) return { ok: true, message_id: data.result?.message_id ?? null }
    const code = data?.error_code ?? r.status
    return { ok: false, error: `telegram refused: HTTP ${r.status}, error_code ${String(code)}${data?.description ? `, ${data.description}` : ''}` }
  } finally {
    clearTimeout(timer)
  }
}

const DEFAULT_DEPS: TelegramRelayDeps = { send: defaultTelegramSend, copyGateVerdict }

function redact(msg: string, token: string): string {
  return token ? msg.split(token).join('<redacted>') : msg
}

async function readObject(ctx: RouteContext): Promise<Record<string, unknown> | null> {
  const raw = await readBodyOrRefuse(ctx.req, ctx.res, { maxBytes: MAX_BODY_BYTES })
  if (raw === null) return null
  try {
    const v = JSON.parse(raw.toString('utf8')) as unknown
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch { /* below */ }
  json(ctx.res, { error: 'body must be a JSON object' }, 400)
  return null
}

export async function tryHandleTelegramRelay(ctx: RouteContext, deps: Partial<TelegramRelayDeps> = {}): Promise<boolean> {
  const { res, path, method } = ctx
  if (path !== '/api/telegram-relay/reply' && path !== '/api/telegram-relay/typing') return false
  if (!ctx.auth) { json(res, { error: 'Unauthorized' }, 401); return true }
  if (method !== 'POST') { methodNotAllowed(res, method, ['POST']); return true }
  const d: TelegramRelayDeps = { ...DEFAULT_DEPS, ...deps }
  const isReply = path.endsWith('/reply')
  const body = await readObject(ctx)
  if (body === null) return true

  // a. body
  const allowed = isReply ? ['agent', 'chat_id', 'text'] : ['agent', 'chat_id']
  if (Object.keys(body).some(k => !allowed.includes(k))) { json(res, { error: `body fields must be exactly: ${allowed.join(', ')}` }, 400); return true }
  const agent = typeof body.agent === 'string' ? body.agent : ''
  if (!AGENT_RE.test(agent)) { json(res, { error: 'agent must be an mxd slug' }, 400); return true }
  const rawChat = body.chat_id
  const chatId = typeof rawChat === 'string' ? normalizeChatId(rawChat)
    : typeof rawChat === 'number' && Number.isSafeInteger(rawChat) ? normalizeChatId(String(rawChat)) : null
  if (chatId === null) { json(res, { error: 'chat_id must be a chat id string or number' }, 400); return true }
  let text = ''
  if (isReply) {
    if (typeof body.text !== 'string' || body.text.trim() === '') { json(res, { error: 'text must be a non-empty string' }, 400); return true }
    if (body.text.length > MAX_TEXT_CHARS) {
      json(res, { error: `text is over ${MAX_TEXT_CHARS} characters (Telegram's limit): split a longer answer into several calls` }, 400)
      return true
    }
    text = body.text
  }

  // b. fleet freeze
  if (isFleetFrozen()) { json(res, { error: 'the fleet is frozen: nothing goes out' }, 423); return true }
  // c. bridge
  if (!telegramCodexBridgeRunning(agent)) { json(res, { error: 'telegram bridge not running for this agent' }, 409); return true }
  // d. allowlist
  const dir = agentDir(agent)
  const allow = readTelegramAllowlist(dir)
  if (allow.dmPolicy === 'disabled' || !allow.allowFrom.has(chatId)) {
    json(res, { error: 'chat is not allowed for this agent' }, 403)
    return true
  }
  // e. outgoing-copy gate (reply only)
  if (isReply) {
    const refused = d.copyGateVerdict(text)
    if (refused !== null) {
      logger.info({ agent }, 'telegram relay: reply refused by the outgoing-copy gate')
      json(res, { error: refused }, 422)
      return true
    }
  }
  // f. send with the agent's own token
  const token = readChannelToken('telegram', join(channelStateDir('telegram', dir), '.env'))
  if (!token) { json(res, { error: 'no telegram token for this agent' }, 409); return true }
  let result: TelegramSendResult
  try {
    result = isReply
      ? await d.send(token, 'sendMessage', { chat_id: chatId, text })
      : await d.send(token, 'sendChatAction', { chat_id: chatId, action: 'typing' })
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!result.ok) {
    const err = redact(result.error, token)
    logger.warn({ agent, err }, 'telegram relay: send failed')
    json(res, { error: err }, 502)
    return true
  }
  if (!isReply) { json(res, { ok: true }); return true }

  // g. ledger
  const messageId = result.message_id === null || result.message_id === undefined ? null : String(result.message_id)
  try {
    getDb().prepare(
      `INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, ts, created_at, source)
       VALUES (?, ?, 'out', ?, ?, ?, ?, 'telegram-codex')`,
    ).run(agent, chatId, messageId, text, new Date().toISOString(), Math.floor(Date.now() / 1000))
  } catch (e) {
    logger.warn({ agent, err: redact(e instanceof Error ? e.message : String(e), token) }, 'telegram relay: reply sent, ledger row not written')
  }
  logger.info({ agent, chat_id: chatId, length: text.length }, 'telegram relay: reply sent')
  json(res, { ok: true, message_id: result.message_id })
  return true
}
