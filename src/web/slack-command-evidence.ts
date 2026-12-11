// Write evidence for an owner command typed in the main bot's Slack DM (SLACKCMD1211, the owner's decision of 12-11).
//
// The owner types "!model opus 2h" into the main bot's Slack DM; the main session's command hook hands it to the
// dispatch route as "/model opus 2h" with the message's Slack ts (routes/commands.ts dispatchForSlack). The prompt
// proves nothing: anything typed into the session pane can carry a <channel> block, and every fleet agent holds the
// shared dashboard token (write-evidence.ts). On Telegram the evidence is a log the plugin writes on this box, which a
// same-OS-user agent can append to: a threshold. Here the dashboard asks SLACK, with the main bot token, for the message
// itself -- the APPROVALSLACK1030 B read-back (src/approval-slack.ts): a bot token cannot author a message as the
// owner, so the evidence is Slack's own copy of what the owner wrote. All required, in this order:
//   - the ts is a Slack ts, at most EVIDENCE_WINDOW_MS old (10 minutes, as on Telegram);
//   - the chat is a 1:1 DM (D...) and conversations.info says it is an IM whose user is the owner (so a message the
//     owner wrote in a shared channel or a group DM cannot be reused);
//   - conversations.history gives exactly this message (latest = oldest = ts, inclusive): a top-level DM message. A
//     thread reply is not in the history, so in v1 a write from a thread is refused as not-found;
//   - the author is the owner and it is plain owner text: no subtype, no bot_id, no app_id (byOwner);
//   - it was never edited;
//   - its text, unescaped and with the leading "!" read as "/", is the dispatched text;
//   - users.info: the owner is a human account (not a bot, not an app user, not deleted);
//   - last, the single-use claim (the same table as Telegram, keyed by (chat, ts)), so a refused check never burns it.
// Slack's read methods take form fields (approval-slack.ts slackForm), and the token is only ever in a request header,
// never logged and never on a command line.

import { byOwner, slackCaller, SlackRateLimited, type SlackCall } from '../approval-slack.js'
import { claimCommandWriteEvidence } from '../db.js'
import { mainBotToken } from '../slack-notify.js'
import { EVIDENCE_WINDOW_MS } from './write-evidence.js'

export const SLACK_DM_RX = /^D[A-Z0-9]{6,}$/
export const SLACK_TS_RX = /^[0-9]{9,11}\.[0-9]{6}$/

export type SlackEvidenceRefusal =
  | 'no-message-id' | 'not-dm' | 'too-old' | 'no-token' | 'not-owner-dm' | 'not-found' | 'not-owner' | 'edited'
  | 'text-mismatch' | 'owner-not-human' | 'rate-limited' | 'slack-error' | 'already-used'
export type SlackEvidenceVerdict = { ok: true } | { ok: false; reason: SlackEvidenceRefusal }

export interface SlackEvidenceRequest {
  chatId: string
  /** The Slack message ts the command came in (the block's message_id / ts). */
  ts: string | null
  /** The dispatched text, "/word ...". */
  text: string
  ownerUserId: string
  now: number
}

export type SlackWriteEvidenceCheck = (req: SlackEvidenceRequest) => Promise<SlackEvidenceVerdict>

// Slack stores &, < and > escaped, and Claude Code may escape the <channel> body once more: both sides are unescaped to
// a fixed point (bounded), so the same typed text compares equal however many times it was escaped on the way.
function unescapeEntities(s: string): string {
  let cur = s
  for (let i = 0; i < 4; i++) {
    const next = cur
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    if (next === cur) break
    cur = next
  }
  return cur
}

/** A dispatched text as compared: unescaped and trimmed. */
export function normalizeDispatchedText(text: string): string {
  return unescapeEntities(text).trim()
}

/** The text of a stored Slack message as the hook would dispatch it: unescaped, trimmed, a leading "!" read as "/". */
export function slackStoredCommandText(stored: string): string {
  const t = unescapeEntities(stored).trim()
  return t.startsWith('!') ? `/${t.slice(1)}` : t
}

const refuse = (reason: SlackEvidenceRefusal): SlackEvidenceVerdict => ({ ok: false, reason })

export async function checkSlackWriteEvidence(
  req: SlackEvidenceRequest,
  call: SlackCall | null,
  claim: (chatId: string, messageId: string, now: number) => boolean = claimCommandWriteEvidence,
): Promise<SlackEvidenceVerdict> {
  if (!req.ts || !SLACK_TS_RX.test(req.ts)) return refuse('no-message-id')
  if (!SLACK_DM_RX.test(req.chatId)) return refuse('not-dm')
  const atMs = Number(req.ts) * 1000
  if (req.now - atMs > EVIDENCE_WINDOW_MS || atMs - req.now > 60_000) return refuse('too-old')
  if (!call) return refuse('no-token')
  try {
    const info = await call('conversations.info', { channel: req.chatId })
    if (info.ok !== true) return refuse('slack-error')
    const ch = info.channel as { id?: unknown; is_im?: unknown; user?: unknown } | undefined
    if (!ch || ch.id !== req.chatId || ch.is_im !== true || ch.user !== req.ownerUserId) return refuse('not-owner-dm')
    const h = await call('conversations.history', { channel: req.chatId, latest: req.ts, oldest: req.ts, inclusive: true, limit: 1 })
    if (h.ok !== true) return refuse('slack-error')
    const m = (h.messages as Array<Record<string, unknown>> | undefined)?.[0]
    if (!m || m.ts !== req.ts) return refuse('not-found')
    if (!byOwner(m, req.ownerUserId)) return refuse('not-owner')
    if (m.edited !== undefined) return refuse('edited')
    if (typeof m.text !== 'string' || slackStoredCommandText(m.text) !== normalizeDispatchedText(req.text)) return refuse('text-mismatch')
    const u = await call('users.info', { user: req.ownerUserId })
    const user = u.user as { id?: unknown; is_bot?: unknown; is_app_user?: unknown; deleted?: unknown } | undefined
    if (u.ok !== true || !user || user.id !== req.ownerUserId) return refuse('slack-error')
    if (user.is_bot === true || user.is_app_user === true || user.deleted === true) return refuse('owner-not-human')
  } catch (err) {
    return refuse(err instanceof SlackRateLimited ? 'rate-limited' : 'slack-error')
  }
  // Last, so a refused check never burns the message.
  if (!claim(req.chatId, req.ts, req.now)) return refuse('already-used')
  return { ok: true }
}

/** Per Slack call: the read-back runs inside the hook's deferred re-send, which waits 90 s for the whole dispatch. */
export const SLACK_CALL_TIMEOUT_MS = 10_000

/** The live caller with the main bot's xoxb token (the dashboard's own Slack calls use it), or null without one. */
export function liveSlackCommandCaller(token: string | null = mainBotToken()): SlackCall | null {
  if (!token) return null
  return slackCaller(token, (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(SLACK_CALL_TIMEOUT_MS) }))
}

export const liveSlackWriteEvidence: SlackWriteEvidenceCheck = (req) => checkSlackWriteEvidence(req, liveSlackCommandCaller())

export const SLACK_WRITE_EVIDENCE_REPLY = (name: string, reason: SlackEvidenceRefusal): string =>
  reason === 'too-old'
    ? `!${name}: ez az üzenet már túl régi ahhoz, hogy most lefusson. Ha még kell, küldd el újra.`
    : reason === 'already-used'
      ? `!${name}: ez az üzenet egyszer már lefutott, másodszor nem futtatom (already-used). Ha még kell, küldd el újra.`
      : `!${name}: nem futtatom, mert a Slack nem igazolta vissza az üzenetet, amiből jött (${reason}). Ha te küldted, küldd el újra, új üzenetben, a DM fő szálában.`
