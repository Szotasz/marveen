import {
  createAgentMessage, getPendingMessages, listAgentMessages, getRecipientQueueState,
  getAgentConversation, getAgentConversationThreads,
  getKanbanSeqByIdPrefix,
  markMessageDone, closeOpenMessage, closeMessageAsRecipient, getAgentMessage,
  getDb, markPendingMessageFailed, countPairMessagesSinceHumanTurn, PAIR_BUDGET_HELD_PREFIX,
  closeOtelSpan,
  getPendingBacklogByAgent,
  countNewerMessagesForRows,
  getHeartbeatKanbanLive,
  COMPLETION_REPORT_PREFIX,
  type AgentMessage, signedRowOverDelivered } from '../../db.js'
import { detectHomoglyphs, formatHomoglyphWarning } from '../../homoglyph.js'
import { logger } from '../../logger.js'
import { COORDINATOR_AGENT_ID, VOICE_CHANNEL_AGENT_ID } from '../../channel-coordinator/ingest.js'
import { rowSigOk } from '../../inbound-sig.js'
import { SYSTEM_DIRECTIVE_SENDER } from '../system-directive.js'
import { COMPANION_SENDER_ID, GROMZO_OWNER_SENDER_ID, GROMZO_SENDER_ID, NOTIFY_SCRIPT_SENDER_ID, OWNER_ALERT_SENDER_ID, TELEGRAM_CODEX_OWNER_SENDER_ID, TELEGRAM_CODEX_SENDER_ID } from '../sanitize.js'
import { sanitizeAgentIdent } from '../../prompt-safety.js'
import { isKnownAgent, readAgentPullDelivery } from '../agent-config.js'
import { MAIN_AGENT_ID, HEARTBEAT_AGENT_ID, OWNER_NAME, VOICE_CHANNEL_ID_INVALID, VOICE_CHANNEL_DISABLED_BY, DEFAULT_VOICE_CHANNEL_ID, SYSTEM_SENDER_IDS, parseSystemSenderIds, MESSAGE_URGENT_DEVICE_IDS, parseDeviceKeyIds } from '../../config.js'
import { isAgentRunning } from '../agent-process.js'
import { MESSAGE_ABANDON_WINDOW_MS } from '../message-abandon.js'
import { readBody, json, jsonMaybeGzip } from '../http-helpers.js'
import { normalizeKanbanRefs } from '../kanban-ref-normalize.js'
import { isHeartbeatTemplateLeak, stampHeartbeatHeader } from '../heartbeat-header-stamp.js'
import { verifyHeartbeatKanban, HEARTBEAT_KANBAN_WINDOW_SEC } from '../heartbeat-kanban-verify.js'
import { buildFreshnessInfo, type MessageFreshness } from '../agent-message-wrap.js'
import { parseQualifiedId, formatQualifiedId, isQualifiedId } from '../federation/address.js'
import { getFederationConfig } from '../federation/config.js'
import { containsPrivateData } from '../federation/capabilities.js'
import { FEDERATION_MAX_CONTENT_BYTES } from '../federation/bridge.js'
import { findSensitiveShape, truncateUtf8, type SensitiveShape } from '../federation/outbound-scrub.js'
import { decidePriority, parsePriorityField, decidePairBudget, pairBudgetLimit, pairBudgetWindowHours } from '../message-priority.js'
import { rankedSenders } from '../../delivery-order.js'
import { validateAffectsCurrentWork } from '../unblocks-interrupt.js'
import { claimedAgentOf } from '../vault-acl.js'
import { localKeyAlone } from './auth.js'
import type { RouteContext } from './types.js'

// A VOICE_CHANNEL_ID that is not a usable agent id was replaced by the default in
// config.ts (which cannot log, VOICECHANNELID1022); say so once, when the message
// routes load -- otherwise a relay writing under the configured name would get
// a silent 403 and the operator would not know why. When the default names
// another sender too, the voice lane is OFF: that is an error, the relay is
// refused until the operator picks a free id.
const VOICE_ID_RULE = 'lowercase a-z, 0-9 and single dashes, at most 50 characters, not a system id, a SYSTEM_SENDER_IDS entry, the main agent, a sub-agent or the owner'
if (VOICE_CHANNEL_DISABLED_BY !== undefined) {
  logger.error(
    { rejected: VOICE_CHANNEL_ID_INVALID, default: DEFAULT_VOICE_CHANNEL_ID, collidesWith: VOICE_CHANNEL_DISABLED_BY },
    `voice channel lane is OFF: ${VOICE_CHANNEL_ID_INVALID === undefined ? 'VOICE_CHANNEL_ID is unset' : `VOICE_CHANNEL_ID=${JSON.stringify(VOICE_CHANNEL_ID_INVALID)} is not usable (${VOICE_ID_RULE})`}, and the default '${DEFAULT_VOICE_CHANNEL_ID}' is ${VOICE_CHANNEL_DISABLED_BY}; set VOICE_CHANNEL_ID in .env to a free id and restart`,
  )
} else if (VOICE_CHANNEL_ID_INVALID !== undefined) {
  logger.warn({ rejected: VOICE_CHANNEL_ID_INVALID, using: VOICE_CHANNEL_AGENT_ID }, `VOICE_CHANNEL_ID=${JSON.stringify(VOICE_CHANNEL_ID_INVALID)} is not a usable voice channel id (${VOICE_ID_RULE}); the default '${VOICE_CHANNEL_AGENT_ID}' is used instead`)
}

// Should closing a message produce a reverse "[Eredmény]" notification to its sender?
//
// Exported and tested directly, rather than inlined in the PUT handler: the previous
// tests re-implemented this condition inside the test file, so they passed no matter
// what the route actually did.
//
// Three senders get no notification:
//   1. self-messages -- the sender already knows;
//   2. senders that are not addressable agents. `system` posts the [session-stuck] and
//      [handoff-failure] notices but owns no tmux session, so a reply to it can never be
//      delivered: it fails, the retry window expires, and the resulting [handoff-failure]
//      wakes the main agent -- which, once closed, produced the next one. Measured on the
//      Acrobot install 2026-08-17: 44 of the last 200 rows were `-> system`, all failed.
//      `isKnownAgent` is the right test here because it accepts MAIN_AGENT_ID as well as
//      the sub-agent directories; a plain registry lookup would have suppressed every
//      notification back to the MAIN agent, which is the case this feature exists for.
//   3. contents that are themselves completion reports -- breaks ping-pong chains.
export function shouldNotifyDelegator(fromAgent: string, toAgent: string, content: string): boolean {
  if (fromAgent === toAgent) return false
  if (!isKnownAgent(fromAgent)) return false
  if (content.startsWith(COMPLETION_REPORT_PREFIX)) return false
  return true
}

/**
 * The completion receipt for a FEDERATED sender ("<system>/<agent>"), or why none is sent.
 *
 * shouldNotifyDelegator refuses such a sender (no local agent directory), so until this
 * existed a peer's task closed here with a result never reached the peer: measured
 * 2026-10-15, a peer answered our status question by closing it, and the answer was lost
 * on both sides while the sender saw only `delivered`. The receipt is an ordinary
 * qualified-recipient row, so the bridge delivers it like any other outbound message.
 *
 * OPT-IN: the receipt publishes the result to ANOTHER system, so closing a task never does
 * that by itself. The closer asks for it with `"federated_receipt": true` (a JSON boolean)
 * in the PUT body; without it the answer says `not-requested` and the result stays here.
 * The local receipt is a different matter (it never leaves the machine) and keeps its default.
 *
 * Even when asked for, it is stricter than the local receipt, because it leaves the machine:
 *   - no result, no receipt: the bridge carries no content-free acknowledgements;
 *   - `notify: false` wins over the opt-in (`notify-false`): the closer said "no receipt";
 *   - the result goes through the deterministic private-data scrub of the manifest (owner
 *     name, chat id, this install's tokens, internal system names) AND the shape scrub
 *     (findSensitiveShape: private keys, vendor/bearer/JWT/long hex/opaque tokens, home
 *     paths, e-mail addresses, phone numbers). A hit WITHHOLDS the receipt -- it is not
 *     redacted, since a half-scrubbed answer reads as a whole one -- and the reason names
 *     the category, never the matched text;
 *   - a receipt is never answered with a receipt (the [Eredmény] prefix), so the two
 *     systems cannot ping-pong -- and an older peer refuses it anyway (qualified sender);
 *   - an oversized result is cut on a code-point boundary (truncateUtf8), never mid-character.
 * The header names the PEER's message id (remote_ref), not ours: ours means nothing there.
 * Skips are returned, not swallowed: the PUT answer reports them, so the closer learns it
 * has to send the answer as a separate message instead.
 */
export type FederatedReceiptSkip =
  | 'not-requested' | 'notify-false'
  | 'empty-result' | 'completion-report' | 'federation-disabled' | 'unknown-peer' | 'private-data'
  | SensitiveShape

export type FederatedReceipt =
  | { send: true; content: string }
  | { send: false; reason: FederatedReceiptSkip }

export function federatedReceipt(
  done: Pick<AgentMessage, 'id' | 'from_agent' | 'content' | 'remote_ref'>,
  status: string,
  result: string | undefined | null,
  opts: { requested: boolean; notify?: boolean | null } = { requested: false },
): FederatedReceipt | null {
  const sender = parseQualifiedId(done.from_agent)
  if (!sender) return null
  if (!opts.requested) return { send: false, reason: 'not-requested' }
  if (opts.notify === false) return { send: false, reason: 'notify-false' }
  if (done.content.startsWith(COMPLETION_REPORT_PREFIX)) return { send: false, reason: 'completion-report' }
  const text = (result ?? '').trim()
  if (!text) return { send: false, reason: 'empty-result' }
  const cfg = getFederationConfig()
  if (!cfg.enabled) return { send: false, reason: 'federation-disabled' }
  if (!cfg.peers.some((p) => p.id === sender.system.toLowerCase())) return { send: false, reason: 'unknown-peer' }
  if (containsPrivateData(text)) return { send: false, reason: 'private-data' }
  const shape = findSensitiveShape(text)
  if (shape) return { send: false, reason: shape.shape }
  // The ref is peer-supplied: keep it to a plain id so it cannot reshape the header line.
  const ref = (done.remote_ref ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
  const header = ref
    ? `${COMPLETION_REPORT_PREFIX} msg_id:${ref} status:${status}`
    : `${COMPLETION_REPORT_PREFIX} msg_id:ismeretlen status:${status} (nálunk msg ${done.id})`
  // The peer cannot follow a local "read the rest" pointer, so the whole result goes, up to
  // what the bridge accepts; only a result larger than that is cut, and the cut says so.
  const cutNote = '\n... [levágva: a teljes eredmény nem fér át a hídon]'
  const budget = FEDERATION_MAX_CONTENT_BYTES - Buffer.byteLength(`${header}\n\n${cutNote}`, 'utf8')
  const body = Buffer.byteLength(text, 'utf8') > budget ? truncateUtf8(text, budget) + cutNote : text
  return { send: true, content: `${header}\n\n${body}` }
}

/** The result a voice-channel answer is closed with: it is read by the relay, never delivered. */
export const VOICE_MAILBOX_RESULT = 'voice-channel mailbox: no session delivery; the voice relay reads it'

// Frozen at module load, like the config constant it derives from.
const SYSTEM_SENDERS = parseSystemSenderIds(SYSTEM_SENDER_IDS, sanitizeAgentIdent)
// Card 795d1f48 (a): the device keys the install lists for urgent rows (config.ts), frozen the same way.
const URGENT_DEVICE_KEY_IDS = parseDeviceKeyIds(MESSAGE_URGENT_DEVICE_IDS)

/**
 * Card 795d1f48 (a): may this request mark a row urgent? Only a FULL device key whose id the install lists. A device
 * key alone is not enough: the shared dashboard token (the agent API) can mint one. A local key needs the owner's
 * session beside it too (localKeyAlone). Exported for the unit test.
 */
export function mayMarkUrgent(auth: RouteContext['auth'], listedDeviceIds: ReadonlySet<number>, req?: RouteContext['req']): boolean {
  return auth?.kind === 'device' && auth.scope === 'full' && auth.deviceId !== undefined && listedDeviceIds.has(auth.deviceId) && !localKeyAlone(auth, req)
}

/**
 * How much of a `result` travels inside the completion notification, and what the recipient
 * is told about the rest.
 *
 * WHY THIS IS NOT COSMETIC (measured twice on 2026-08-12): the notification carried the first
 * 500 characters and then said "the full text is in msg N's result field". Both times the cut
 * landed mid-argument -- once on a review condition, once on the numbers that decided whether a
 * filter was safe -- and both times the recipient could only ask for a resend, because the
 * pointer named a FIELD, not a way to read it. A pointer the consumer cannot follow is the same
 * as no pointer: the sender ends up retyping, which is exactly what the notification was for.
 *
 * TWO CHANGES, AND THE SECOND MATTERS MORE. The cap is 2000, because our results routinely
 * carry a measurement plus its interpretation and 500 truncates that mid-sentence. And the
 * marker now names the EXACT command, so following it is one step, not a research task.
 *
 * ES A MUTATO MEGMONDJA, MIRE MUTAT (2026-08-21). A megnevezett id NEM az olvasott uzenete,
 * hanem azé, amelyiknek a `result` mezőjében a teljes szöveg áll. Ezt korábban nem mondtuk ki,
 * és egy ágens a saját üzenet-id-jével kérdezte le: üres választ kapott, abból adatvesztésre
 * következtetett, és majdnem hibajelentést írt róla. Egy mutató, ami helyes, de nem mondja meg,
 * MIRE mutat, ugyanannyi kört visz el, mint egy hiányzó mutató -- csak nem lehet rá fogni.
 *
 * The cap stays FINITE on purpose: the notification is injected into a live session, and an
 * unbounded paste there costs context that the recipient did not choose to spend.
 */
export const RESULT_NOTIFY_MAX = 2000

export function resultSummary(id: number, result: string | undefined | null): string {
  if (!result) return '(nincs eredmény)'
  if (result.length <= RESULT_NOTIFY_MAX) return result
  const maradt = result.length - RESULT_NOTIFY_MAX
  return (
    result.slice(0, RESULT_NOTIFY_MAX) +
    `\n... [levágva, még ${maradt} karakter. A teljes szöveg a(z) ${id}. üzenet result mezőjében áll` +
    ` -- ez NEM ennek az üzenetnek az id-je. Kérd le: bash scripts/agent-msg-get.sh ${id}]`
  )
}

// Every JSON read of a message body carries the same freshness / supersession
// state the router stamps on the delivered text.
//
// WHY THE READ PATH NEEDS IT AT ALL. Reading the pending mailbox is a SUPPORTED
// move, not a workaround: the pull drain-inbox path exists precisely because it
// hands the main agent its messages in seconds where the router's push can take
// many minutes. So the answer to an early read acting on stale orders is
// emphatically NOT to forbid the read -- that would break a working mechanism
// over a missing annotation. It is to make the two paths say the same thing.
// Until now they did not: a row read from this endpoint arrived bare, and if its
// sender corrected or revoked it in the interval before delivery, the reader had
// nothing to go on. The annotation sat on the path the early read bypasses.
//
// Added as a SEPARATE `freshness` object rather than folded into `content`: the
// row is evidence (the system-directive rule compares `content` byte for byte
// against the quoted directive), so the body must stay untouched.
export type AgentMessageWithFreshness = AgentMessage & { freshness: MessageFreshness }

export function attachFreshness(messages: AgentMessage[]): AgentMessageWithFreshness[] {
  const nowMs = Date.now()
  // One query per distinct (from, to) partition, not one per row.
  const newer = countNewerMessagesForRows(messages)
  return messages.map((m) => ({
    ...m,
    freshness: buildFreshnessInfo(nowMs - m.created_at * 1000, newer.get(m.id) ?? 0),
  }))
}

// HBFABRIC1003 follow-up: a refused heartbeat digest is reported to the main
// agent as an informational system note (no action is requested of it), at
// most once per HEARTBEAT_REFUSAL_NOTE_GAP_MS. Exported for the test.
export const HEARTBEAT_REFUSAL_NOTE_GAP_MS = 10 * 60 * 1000
let lastHeartbeatRefusalNoteMs = 0
export function resetHeartbeatRefusalNoteForTest(): void { lastHeartbeatRefusalNoteMs = 0 }
function noteHeartbeatRefusal(problems: string[], nowMs: number = Date.now()): void {
  if (nowMs - lastHeartbeatRefusalNoteMs < HEARTBEAT_REFUSAL_NOTE_GAP_MS) return
  lastHeartbeatRefusalNoteMs = nowMs
  try {
    createAgentMessage('system', MAIN_AGENT_ID,
      '[HB-KAPU] A heartbeat digestjét a szerver elutasította (422, HBFABRIC1003): a Kanban-sorai nem egyeztek az élő táblával, '
      + 'ezért ebben a körben NEM érkezik digest. Eltérések: ' + problems.join('; ')
      + '. Tájékoztatás, teendőt nem kér; ha a digest kell, a GET /api/kanban/heartbeat-summary adja az élő számokat.')
  } catch (err) {
    logger.warn({ err }, 'HBFABRIC1003: could not queue the heartbeat refusal note')
  }
}

export async function tryHandleMessages(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  if (path === '/api/messages' && method === 'POST') {
    const body = await readBody(req)
    const { from, to, content, origin_note, priority, urgent, affects_current_work } = JSON.parse(body.toString()) as
      { from: string; to: string; content: string; origin_note?: string; priority?: unknown; urgent?: unknown; affects_current_work?: unknown }
    if (!from?.trim() || !to?.trim() || !content?.trim()) {
      json(res, { error: 'from, to, and content are required' }, 400)
      return true
    }
    // Card 795d1f48 (a): an URGENT row is typed into a BUSY pane by the router (e.g. the save signal a key rotation
    // sends before it restarts the agents), so a lost or an injected key could interrupt every agent. Who may ask for
    // one: a FULL device key whose id the install lists in MESSAGE_URGENT_DEVICE_IDS (mayMarkUrgent). Not the shared
    // dashboard token (the agent API, readable by every sub-agent), and not any device key, since that token can mint
    // one. The in-process writers set it directly. Checked before anything is written; a non-boolean is a 400, so a
    // typo does not silently send an ordinary row.
    if (urgent !== undefined && typeof urgent !== 'boolean') {
      json(res, { error: 'urgent must be a JSON boolean' }, 400)
      return true
    }
    if (urgent === true && !mayMarkUrgent(ctx.auth, URGENT_DEVICE_KEY_IDS, req)) {
      logger.warn({ from: from.trim(), to: to.trim(), authKind: ctx.auth?.kind ?? 'none', deviceId: ctx.auth?.deviceId }, 'Rejected /api/messages POST: urgent without a listed device key')
      json(res, { error: 'urgent delivery requires a device key listed in MESSAGE_URGENT_DEVICE_IDS; the shared dashboard token (the agent API) cannot send an urgent row' }, 403)
      return true
    }
    // UNBLOCKS925: the optional, named exception to "wait for an idle pane". One value, set by the main agent
    // alone, never inferred from the text; anything else is a loud 400 so a typo does not send an ordinary row.
    // It reaches a busy pane exactly as an urgent row does, so it sits behind the SAME key: a second route around
    // the urgent gate is what the gate exists to prevent. The sender name in the body is self-declared, so the key,
    // not the name, is what authenticates the request.
    const affects = validateAffectsCurrentWork(affects_current_work, from.trim(), MAIN_AGENT_ID)
    if (!affects.ok) {
      json(res, { error: affects.error }, 400)
      return true
    }
    if (affects.value !== null && !mayMarkUrgent(ctx.auth, URGENT_DEVICE_KEY_IDS, req)) {
      logger.warn({ from: from.trim(), to: to.trim(), authKind: ctx.auth?.kind ?? 'none', deviceId: ctx.auth?.deviceId }, 'Rejected /api/messages POST: affects_current_work without a listed device key')
      json(res, { error: 'affects_current_work requires a device key listed in MESSAGE_URGENT_DEVICE_IDS, the same key as urgent delivery; the shared dashboard token (the agent API) cannot set it' }, 403)
      return true
    }
    // HBTEMPLATELEAK1002: a heartbeat report that still carries its template's
    // placeholder header is the instruction text, not a report; queued, it reads
    // as an order in the recipient's box ("Tedd most", a curl recipe). Refuse it
    // before anything is written, so the sender sees the error and the real
    // report is the only one that lands.
    if (isHeartbeatTemplateLeak(content)) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST: heartbeat template placeholder header')
      json(res, { error: 'heartbeat_template_placeholder: the header still reads "YYYY-MM-DD"; send the report with the real timestamp' }, 422)
      return true
    }
    // HBFABRIC1003: a digest's Kanban lines must match the live board at send
    // time (counts within the drift the board actually had, every listed card
    // real and in the state its line claims). On 2026-10-03 17:00 the agent sent
    // a card id that never existed and counts it had typed before reading its
    // metrics block. Refused before anything is written, so the sender sees the
    // difference and the made-up report never reaches the main agent's box.
    const kanbanVerdict = verifyHeartbeatKanban(content, () => getHeartbeatKanbanLive(HEARTBEAT_KANBAN_WINDOW_SEC))
    if (!kanbanVerdict.ok) {
      logger.warn({ from: from.trim(), to: to.trim(), problems: kanbanVerdict.problems }, 'Rejected /api/messages POST: heartbeat Kanban lines do not match the live board')
      // The heartbeat agent does not read the POST's status (its task ends at
      // "send, stop"), so a refusal would otherwise be an hour with NO digest
      // that only the dashboard log knows about (Geri's #1684 verify). The
      // main agent is told instead -- server-side, not by the sender's
      // discipline -- at most once per window, so a retrying sender cannot
      // flood its box.
      if (sanitizeAgentIdent(from) === HEARTBEAT_AGENT_ID) noteHeartbeatRefusal(kanbanVerdict.problems)
      json(res, {
        error: 'heartbeat_kanban_mismatch: the Kanban lines do not match the live board. Re-read the metrics block (GET /api/kanban/heartbeat-summary) and copy it, do not retype it.',
        problems: kanbanVerdict.problems,
      }, 422)
      return true
    }
    // Security: the channel-coordinator id grants channel-inbound delivery
    // (verbatim <channel> + reply-expected framing) in the message-router. The
    // ONLY legitimate writer of that id is the in-process coordinator, which
    // inserts directly into the DB -- it never POSTs here. The dashboard token
    // is readable by every sub-agent, so without this guard any sub-agent could
    // forge a reply-expected message addressed at the main agent. Reject it.
    //
    // CRITICAL: normalize with the EXACT function the router matches on
    // (sanitizeAgentIdent), NOT from.trim(). The router does
    // CHANNEL_COORDINATOR_AGENTS.has(sanitizeAgentIdent(from)), and
    // sanitizeAgentIdent STRIPS [^a-zA-Z0-9_-] rather than trimming. A bypass
    // like from="@telegram-coordinator" / "telegram-coordinator." survives
    // .trim() (!= the constant) yet sanitizes to "telegram-coordinator" in the
    // router -> channel-inbound with an attacker-controlled body. Matching the
    // router's normalization here closes that asymmetry.
    if (sanitizeAgentIdent(from) === COORDINATOR_AGENT_ID) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST forging channel-coordinator id')
      json(res, { error: 'from is reserved for the in-process channel coordinator' }, 403)
      return true
    }
    // CODEXGROMZOCH1213: the Gromzo bridge writes these in-process; no caller can POST them.
    const gromzoFrom = sanitizeAgentIdent(from)
    if (gromzoFrom === GROMZO_OWNER_SENDER_ID || gromzoFrom === GROMZO_SENDER_ID) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST forging a Gromzo bridge id')
      json(res, { error: `from '${gromzoFrom}' is reserved for the in-process Gromzo bridge` }, 403)
      return true
    }
    // The Telegram Codex bridge writes this id in-process; no caller can POST it.
    if (gromzoFrom === TELEGRAM_CODEX_SENDER_ID || gromzoFrom === TELEGRAM_CODEX_OWNER_SENDER_ID) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST forging the Telegram Codex bridge id')
      json(res, { error: `from '${gromzoFrom}' is reserved for the in-process Telegram Codex bridge` }, 403)
      return true
    }
    // NOTIFYGROMZOFOLLOW1218: the owner-alert relay writes these in-process; no caller can POST them, on any lane.
    if (gromzoFrom === OWNER_ALERT_SENDER_ID || gromzoFrom === NOTIFY_SCRIPT_SENDER_ID) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST forging an owner-alert relay id')
      json(res, { error: `from '${gromzoFrom}' is reserved for the in-process owner-alert relay` }, 403)
      return true
    }
    // System directives (SYSRESERVED918): the same shape, one level up. Every
    // fleet agent authenticates an operational directive
    // ([SYSTEM-DIREKTIVA msg_id:<N>]: stop, prepare to restart, drop work) by
    // reading the referenced row back and requiring from_agent === 'system' --
    // the header text alone is what a prompt injection would also write. That
    // recipe is only sound while 'system' cannot be POSTed here.
    //
    // Before this guard it could not be -- but only by ACCIDENT: 'system' has
    // no agents/<id>/ directory, so the known-agent check below rejected it.
    // Two ordinary, reversible acts would have removed that: adding 'system' to
    // SYSTEM_SENDER_IDS (an .env line whose entire PURPOSE is to exempt ids
    // from that check), or `mkdir agents/system/`. Either one hands the shared
    // dashboard token -- which every sub-agent reads -- the power to forge a
    // stop order, and nothing would have announced it.
    //
    // So the id is RESERVED, ahead of both the SYSTEM_SENDERS exemption and the
    // known-agent check, and on every auth lane including an enrolled device
    // key. No legitimate path is lost: every 'system' message is written
    // in-process via createAgentMessage (system-directive, message-router,
    // schedule-runner, context-guard-runner, agents), never over HTTP.
    // The other SYSTEM_SENDER_IDS entries are untouched -- they name external
    // notifiers, and none of them is the fleet's authentication base.
    if (sanitizeAgentIdent(from) === SYSTEM_DIRECTIVE_SENDER) {
      logger.warn({ from: from.trim(), to: to.trim(), authKind: ctx.auth?.kind ?? 'none' }, 'Rejected /api/messages POST forging the system directive sender')
      json(res, { error: `from '${SYSTEM_DIRECTIVE_SENDER}' is reserved for in-process system directives and can never be POSTed` }, 403)
      return true
    }
    // Voice channel (HANGCSATORNA918): the VOICE_CHANNEL_AGENT_ID also earns
    // channel-inbound
    // framing, but unlike the coordinator it is a legitimate POST writer -- the
    // relay runs out-of-process. So the guard is the AUTH LANE, not a blanket
    // 403: accept it only from an enrolled DEVICE KEY.
    //
    // WHY THE LANE AND NOT THE NAME: channel-inbound tells the receiving agent
    // "this is the owner, a reply is expected". The dashboard token is readable
    // by every sub-agent, so a name-only rule would let any of them forge an
    // owner message. A device key is a per-device secret the sub-agents do not
    // have, so requiring it is what makes the id trustworthy at DELIVERY time,
    // where the auth context is long gone and only from_agent survives.
    //
    // FIGVOICELANE1125: and only a FULL device key, on the scope like the companion lane, not on kind === 'device'
    // alone. The narrow keys (operator, messenger, companion) cannot reach this today -- their own gates stop them
    // first (operator: /api/operator/* only; messenger: from = its own name, never the voice id; companion: its own
    // id only) -- so this is defence in depth, kept in the one place the voice id is accepted. The voice relay sends
    // with a full key (measured on a live install 2026-11-25), so nothing that works today stops.
    // A local key without the owner's session counts as the shared token (localKeyAlone).
    if (sanitizeAgentIdent(from) === VOICE_CHANNEL_AGENT_ID && (!(ctx.auth?.kind === 'device' && ctx.auth.scope === 'full') || localKeyAlone(ctx.auth, req))) {
      logger.warn(
        { from: from.trim(), to: to.trim(), authKind: ctx.auth?.kind ?? 'none', scope: ctx.auth?.scope },
        'Rejected /api/messages POST as voice channel without a full device key',
      )
      json(res, { error: `from '${VOICE_CHANNEL_AGENT_ID}' requires an enrolled full device key, not the shared dashboard token or a narrower key` }, 403)
      return true
    }
    // Desktop companion (FIGURAKULCS1125): the companion id is the owner typing on the desktop companion, framed as
    // such at delivery ('companion-inbound'). Like the voice channel the guard is the auth lane, but narrower: only a
    // 'companion' SCOPED device key, never the shared token and never another device key. The other way round too: a
    // companion key sends as this id only (the gate refuses anything else first; this is the route's own check).
    const isCompanionSender = sanitizeAgentIdent(from) === COMPANION_SENDER_ID
    const isCompanionKey = ctx.auth?.kind === 'device' && ctx.auth.scope === 'companion'
    if (isCompanionSender !== isCompanionKey) {
      logger.warn(
        { from: from.trim(), to: to.trim(), authKind: ctx.auth?.kind ?? 'none', scope: ctx.auth?.scope },
        'Rejected /api/messages POST: the companion sender id and a companion key go together',
      )
      json(res, { error: isCompanionSender
        ? `from '${COMPANION_SENDER_ID}' requires a companion device key, not the shared dashboard token or another key`
        : `a companion device key sends as '${COMPANION_SENDER_ID}' only` }, 403)
      return true
    }
    // Federation spoof guard: a slash-qualified from ("teodor/teodor") is the
    // provenance mark of a REMOTE sender and may only ever be written by the
    // token-authenticated /api/federation/inbox. Accepting it here would let
    // any dashboard-token holder (i.e. every local sub-agent) impersonate a
    // federation peer toward another local agent.
    if (from.includes('/')) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST with qualified from (federation impersonation guard)')
      json(res, { error: 'from must be a local agent id without "/" -- federated senders are only accepted via /api/federation/inbox' }, 403)
      return true
    }
    // From-authentication: accept messages only from registered fleet agents.
    // The shared Bearer token is readable by any sub-agent, so without this
    // check any process with the token could inject messages as an arbitrary
    // sender ("from": "zack" from an external attacker who obtained the token).
    // Server-side validation: the `from` claim must match a known agent on the
    // filesystem (agents/<id>/ directory, or MAIN_AGENT_ID). This is not
    // impersonation-proof between fleet agents (they share the same token) but
    // it closes the "unknown sender" injection path without per-agent secrets.
    //
    // The human OWNER is a legitimate sender too: the dashboard "Messages" page
    // composes with from=OWNER_NAME (resolveOwnerName -> the owner assignee), so
    // without this exemption the operator's own dashboard messages 403 with
    // "unknown agent". The owner is not a fleet agent (no agents/<id>/ dir), so
    // isKnownAgent alone rejects it. Match on the router's normalization to stay
    // symmetric with the other guards above.
    //
    // Neighbouring SYSTEMS are legitimate senders too, on the same reasoning as
    // the owner: they are token-authenticated and only notify an agent, but they
    // have no agents/<id>/ directory. Opt-in via SYSTEM_SENDER_IDS in .env
    // (empty by default). Without this, such a system silently loses its push
    // channel the moment this guard ships -- observed here: an external case
    // manager pushed 4182 messages, then every call 403'd for nine days while
    // its fail-soft caller logged nothing.
    const isOwnerSender = sanitizeAgentIdent(from) === sanitizeAgentIdent(OWNER_NAME)
    // The voice channel is the OWNER speaking, not a fleet agent: it has no
    // agents/<id>/ directory, so isKnownAgent alone would 403 it. It is already
    // device-key gated above, which is a STRONGER check than this one.
    const isVoiceChannelSender = sanitizeAgentIdent(from) === VOICE_CHANNEL_AGENT_ID
    const isSystemSender = SYSTEM_SENDERS.has(sanitizeAgentIdent(from))
    // The companion is the owner too, key-gated above (FIGURAKULCS1125).
    if (!isOwnerSender && !isSystemSender && !isVoiceChannelSender && !isCompanionSender && !isKnownAgent(sanitizeAgentIdent(from))) {
      logger.warn({ from: from.trim(), to: to.trim() }, 'Rejected /api/messages POST from unregistered agent')
      json(res, { error: `unknown agent '${from.trim()}' -- from must be a registered fleet agent id` }, 403)
      return true
    }
    // Qualified to ("peer/agent"): validate at creation time so the sender
    // gets an actionable error NOW instead of a silent 1h abandon. Local
    // (slash-free) recipients are untouched.
    let storedTo = to.trim()
    if (storedTo.includes('/')) {
      const target = parseQualifiedId(storedTo)
      if (!target) {
        json(res, { error: 'Invalid federated address in to (expected "<system>/<agent>")' }, 400)
        return true
      }
      const cfg = getFederationConfig()
      if (!cfg.enabled) {
        json(res, { error: 'Federation is disabled on this system' }, 400)
        return true
      }
      // System ids are case-insensitive (stored lowercase in the config).
      // Normalize the STORED prefix too: the per-peer purge SQL and the
      // bridge's peer lookup key on it, and thread grouping in the UI should
      // not split 'Teodor/x' from 'teodor/x'. The agent segment is the
      // PEER's namespace -- leave its case alone.
      const targetSystem = target.system.toLowerCase()
      if (targetSystem === cfg.systemId) {
        json(res, { error: `'${target.system}' is this system -- address the agent locally as '${target.agent}'` }, 400)
        return true
      }
      if (!cfg.peers.some((p) => p.id === targetSystem)) {
        json(res, { error: `Unknown federation peer '${target.system}'` }, 400)
        return true
      }
      storedTo = formatQualifiedId(targetSystem, target.agent)
    } else if (storedTo.includes(':')) {
      // A colon-form 'to' ("federation:teodor:teodor", copied from an
      // <untrusted source> attribute) is NOT a valid address: it has no '/',
      // so it would be treated as a LOCAL recipient, never match a session,
      // and silently sit pending until the 1h abandon window. Reject it now
      // with the correct form. Safe: sanitizeAgentIdent strips ':', so no
      // legitimate local agent id can contain one, and the channel
      // coordinator inserts directly into the DB, bypassing this endpoint.
      json(res, { error: 'Invalid recipient: use "<system>/<agent>" (slash) for a federated address, not the "federation:x:y" source form' }, 400)
      return true
    }
    // Unknown LOCAL recipient (UNKNOWNTO924): reject at once.
    // Measured: a literal 'PLACEHOLDER' recipient (x3) and an '<agent>_placeholder' one
    // were accepted with 200 and only turned 'failed' after the ~65 min retry
    // window, so the sender believed they had been delivered. In the last 30
    // days these were the ONLY non-agent recipients. A registered agent that is
    // merely not running is a different case and keeps the retry path below.
    // VOICEREPLY1005: the voice channel id is a PULL MAILBOX, not an agent. The
    // voice relay sends the owner's dictation in as VOICE_CHANNEL_AGENT_ID, and
    // an answer goes back to the same id; the relay reads it from the sender's
    // conversation (GET /api/messages?agent=<sender>). No session owns it, so
    // it must be accepted here even though it is not a registered agent -- the
    // UNKNOWNTO924 gate below rejected every voice answer (measured 2026-10-05,
    // 400 "unknown recipient") -- and closed at once below, so the router never
    // tries to deliver it and raises no [handoff-failure].
    // EXACT match on the stored id (review #1697): the row is closed at once, so
    // a near-miss (the voice id plus a stray character, sanitised back to the voice id) would be stored under a
    // name the relay never reads, and lost without a sound. It gets the 400.
    const isVoiceMailbox = storedTo === VOICE_CHANNEL_AGENT_ID
    //
    // A SYSTEM_SENDER_IDS entry is not unknown either (card 9fc6dc3e): those
    // ids name the neighbouring systems that talk to the fleet over this API,
    // and the fleet answers them over the same POST (to=<system id>). Without
    // this, every reply to such a system would get a 400 since this gate
    // shipped. Only an id that is neither a registered agent nor a listed
    // system is rejected.
    // EXACT match on the stored id (review #1827), like the voice mailbox: the
    // SYSTEM_SENDERS entries are already normalized, so a near-miss ('cort ex')
    // that only SANITISES to a listed id would be stored under a name its
    // system never reads. And the reserved directive sender stays closed on the
    // recipient side too, even if an operator lists it in SYSTEM_SENDER_IDS
    // (SYSRESERVED918 reserves it on the sender side above).
    const isSystemRecipient = storedTo !== SYSTEM_DIRECTIVE_SENDER && SYSTEM_SENDERS.has(storedTo)
    if (!storedTo.includes('/') && !isVoiceMailbox && !isSystemRecipient && !isKnownAgent(sanitizeAgentIdent(storedTo))) {
      logger.warn({ from: from.trim(), to: storedTo }, 'Rejected /api/messages POST to an unregistered recipient')
      json(res, { error: `unknown recipient '${storedTo}' -- to must be a registered fleet agent id, a SYSTEM_SENDER_IDS system id, or "<system>/<agent>" for federation` }, 400)
      return true
    }
    // Code-side enforcement of the kanban-ref convention: rewrite any
    // `#<hex8>` token that maps to a real kanban_cards row into its
    // human-facing `#<seq>` form before persistence, so the dashboard and
    // every downstream consumer sees the canonical reference even when a
    // sub-agent forgets the CLAUDE.md rule (#75 Cuzcoo dispatch).
    // HBORACSUSZAS908: the digest header clock is machine-stamped at
    // persistence -- an agent-typed hour drifts forward as its session fills
    // (measured 0,0,0,0,0,+1h,+3h on 2026-09-08) and the digest is the surface
    // the whole fleet reads time from. Same code-side-enforcement pattern as
    // normalizeKanbanRefs below.
    const normalizedContent = normalizeKanbanRefs(stampHeartbeatHeader(content.trim()), getKanbanSeqByIdPrefix)
    // Card 06f062e4: optional attributability tag, self-declared like `from`
    // itself -- capped short so it stays a label, not a second content field.
    // FIGURAKULCS1125: a companion row's note is the server's, naming the key that sent it (audit); the gate refuses a
    // client-sent origin_note on that lane.
    const trimmedOriginNote = isCompanionSender ? `companion:${ctx.auth?.device ?? ''}`.slice(0, 120) : origin_note?.trim().slice(0, 120) || null
    // Card ad771121: the optional priority. Absent = "normal" (today's FIFO); an unknown value is a
    // loud 400. Checked after every guard above, so their answers keep their precedence; the budget
    // decision and the insert run back to back with no await between them.
    const parsedPriority = parsePriorityField(priority)
    if (!parsedPriority.ok) {
      json(res, { error: parsedPriority.error }, 400)
      return true
    }
    // FEATURE 1A: the opt-in inter-agent pair budget (web/message-priority.ts), read fresh per request. It
    // applies only to a pair of two DISTINCT local agents, so what is already known here decides without a
    // history read: OFF, an urgent row, a ranked sender, a federated id, a self-addressed row, or an
    // endpoint that is not a local agent (the voice mailbox, an external system) all take the original
    // path, untouched. The known-agent checks run only while the budget is ON: they are filesystem probes,
    // and OFF must cost nothing. Ranked senders match on the exact stored id, as delivery-order.ts ranks them.
    const pairFrom = from.trim()
    const pairBudget = pairBudgetLimit()
    const pairUrgent = urgent === true
    const pairBudgeted = pairBudget > 0
      && !pairUrgent
      && !rankedSenders().includes(pairFrom)
      && !pairFrom.includes('/') && !storedTo.includes('/')
      && pairFrom !== storedTo
      && isKnownAgent(sanitizeAgentIdent(pairFrom))
      && isKnownAgent(sanitizeAgentIdent(storedTo))
    let decided: { priority: 0 | 1; downgraded: boolean }
    let msg: AgentMessage
    if (pairBudgeted) {
      const rankedSenderIds = rankedSenders()
      const windowHours = pairBudgetWindowHours()
      // One IMMEDIATE transaction from the history read to the insert: the count and the row that depends
      // on it are written under the same write lock, so two senders of the pair cannot read the same count
      // and both slip under the budget. Everything in it is synchronous (createAgentMessage's own
      // transaction nests as a savepoint) and nothing is answered before it returns. A throw rolls the
      // whole thing back: a held row never commits without its notice.
      const outcome = getDb().transaction(():
        | { held: true; row: AgentMessage; notify: boolean }
        | { held: false; decided: { priority: 0 | 1; downgraded: boolean }; msg: AgentMessage } => {
        const nowSec = Math.floor(Date.now() / 1000)
        const history = countPairMessagesSinceHumanTurn(pairFrom, storedTo, nowSec - windowHours * 3600, nowSec)
        const decision = decidePairBudget({
          budget: pairBudget, from: pairFrom, to: storedTo, urgent: pairUrgent,
          rankedSenderIds, localAgentPair: true,
          previousCount: history.count, heldInEpisode: history.heldInEpisode,
        })
        if (decision.hold) {
          // The row is written as asked and failed at once: it is the evidence of the attempt, and the
          // durable marker that keeps the main agent to ONE notice per episode. It never reaches a queue or
          // a pull claim, nothing answers it with a completion notice, and no retry revives it (the
          // abandoned-message requeue matches its own exact result). Priority 0 whatever was asked: a held
          // HIGH spends nothing of the hourly high budget and is never called downgraded.
          const [a, b] = [pairFrom, storedTo].sort()
          const held = createAgentMessage(pairFrom, storedTo, normalizedContent, trimmedOriginNote, null, { urgent: pairUrgent, priority: 0, affectsCurrentWork: affects.value })
          const reason = `${PAIR_BUDGET_HELD_PREFIX}; pair=${a},${b}; count=${decision.count}; limit=${pairBudget}; window_hours=${windowHours}; re-send manually`
          if (!markPendingMessageFailed(held.id, reason)) throw new Error(`pair budget: held row ${held.id} could not be marked failed`)
          const heldRow = getAgentMessage(held.id)
          if (!heldRow || heldRow.status !== 'failed') throw new Error(`pair budget: held row ${held.id} is not stored as failed`)
          if (decision.notify) {
            // Internal only (system -> the main agent): no human channel is asked to carry it.
            createAgentMessage('system', MAIN_AGENT_ID,
              `[pair-budget] ${a} <-> ${b}: message ${decision.count} exceeds limit ${pairBudget} in ${windowHours}h since the last human turn or rolling-window boundary. Held message id ${held.id}. To release, re-send manually as the owner, or wait for a human turn/window expiry and re-send. Held rows are never auto-retried.`)
          }
          return { held: true, row: heldRow, notify: decision.notify }
        }
        // Allowed: for a sender that is neither urgent nor ranked the ordinary decision is decidePriority,
        // and the insert follows it inside the transaction that read the history.
        const allowed = decidePriority(parsedPriority.level, pairFrom, storedTo, nowSec)
        return { held: false, decided: allowed, msg: createAgentMessage(pairFrom, storedTo, normalizedContent, trimmedOriginNote, null, { urgent: pairUrgent, priority: allowed.priority, affectsCurrentWork: affects.value }) }
      }).immediate()
      if (outcome.held) {
        // The queue is read AFTER the commit, like every queue answer: the held row is failed and not in the
        // depth, and the first hold's notice is -- only when this recipient is the main agent.
        logger.warn({ id: outcome.row.id, from: outcome.row.from_agent, to: outcome.row.to_agent, result: outcome.row.result, notified: outcome.notify }, 'Agent message held: the inter-agent pair budget is exceeded')
        json(res, { ...outcome.row, held: true, reason: outcome.row.result, queue: getRecipientQueueState(storedTo) })
        return true
      }
      decided = outcome.decided
      msg = outcome.msg
    } else {
      // Review point 1: the owner's own rows (and the voice channel's) already rank above a peer high by
      // their sender (delivery-order.ts), so the per-pair budget, which exists to bound PEER highs, does not
      // apply to them: an explicit "high" is stored as asked and never downgraded.
      //
      // Precedence (delivery-order.ts): STOP, urgent, system/owner, high, the rest. An urgent row is
      // already above high by its own column, so it does not go through the per-pair budget at all
      // and is stored with priority 0: it never spends that budget.
      decided = urgent === true
        ? { priority: 0 as const, downgraded: false }
        : rankedSenders().includes(from.trim())
          ? { priority: parsedPriority.level === 'high' ? 1 as const : 0 as const, downgraded: false }
          : decidePriority(parsedPriority.level, from.trim(), storedTo, Math.floor(Date.now() / 1000))
      msg = createAgentMessage(from.trim(), storedTo, normalizedContent, trimmedOriginNote, null, { urgent: urgent === true, priority: decided.priority, affectsCurrentWork: affects.value })
    }
    if (isVoiceMailbox) {
      markMessageDone(msg.id, VOICE_MAILBOX_RESULT)
      logger.info({ id: msg.id, from: msg.from_agent, to: msg.to_agent }, 'Voice-channel answer stored in the mailbox (no session delivery)')
      json(res, { ...(getAgentMessage(msg.id) ?? msg), mailbox: true })
      return true
    }
    // Backpressure, returned WITH the id rather than behind a second call:
    // `{"id":N,"status":"pending"}` alone reads as "sent", and on a busy
    // recipient it can be 80 minutes from true. See getRecipientQueueState for
    // the measurement this came from. Federated recipients are skipped -- their
    // queue lives on the peer, so any number we computed here would be a local
    // artefact, and a wrong number is worse than none. Every success response
    // below carries it, the warning ones included.
    const queue = isQualifiedId(storedTo) ? undefined : getRecipientQueueState(storedTo)
    const queueField = queue ? { queue } : {}
    // Card ad771121: the row carries its stored priority (0 normal, 1 high); a high request over the pair's
    // hourly budget was accepted as normal, never dropped, and the answer says so. Every success answer
    // below carries it, like the queue.
    const downgradedField = decided.downgraded ? { downgraded: true } : {}
    logger.info(
      { id: msg.id, from: msg.from_agent, to: msg.to_agent, originNote: msg.origin_note, queueDepth: queue?.queueDepth, priority: msg.priority, downgraded: decided.downgraded },
      'Agent message created',
    )
    // A LOCAL recipient that is not running receives this only if it is
    // started within the abandon window: the router keeps the row pending and
    // retries, then abandons it, and the failure notice goes to the MAIN agent,
    // not to the sender. The caller therefore sees a plain 200 and believes it
    // delegated. Federated addresses already get an actionable
    // error at creation time (see above) -- give the local path the same
    // courtesy, as a non-breaking warning field rather than a status change, so
    // existing callers keep working.
    // The MAIN agent is exempt (MSGWARN908): its session is
    // `${MAIN_AGENT_ID}-channels`, so isAgentRunning() -- which probes
    // `agent-<name>` -- always says stopped, and the router never abandons a
    // main-agent message anyway (pull model: the main agent drains its own
    // inbox each turn). The warning below was therefore always false for it,
    // and on 2026-09-08 the false "not running" state reached the owner as a
    // system-down report. The worst reaction it invites -- starting a second
    // main instance -- is exactly what the pull model must never see.
    // A PULL-delivery agent is exempt for the same reason: it runs on its own
    // machine and claims its rows over the API, so isAgentRunning() (a local
    // `agent-<name>` tmux probe) says stopped forever, and the router never
    // abandons its messages. Telling the sender the row "elveszik" would be
    // false, and the suggested fix (start the agent here) is not even possible.
    // Warn-only homoglyph check -- same contract as memories/daily-log/cases.
    //
    // Added 2026-09-14 after a measured case. The two channels that HAD a
    // check (kanban triggers, memories/daily-log warning field) are the
    // low-traffic ones; this one carried 442 messages in a single day on
    // 2026-09-11. And the damage here is not legibility: our own P1/P2/P3
    // probes are `content LIKE` searches, so one Cyrillic letter inside a
    // client name or an id makes every later search return zero -- the exact
    // false-zero that cost us two wrong conclusions the same day.
    //
    // Warn, never block: the message is already created above, and a delivery
    // that fails on a cosmetic check would be worse than a lookalike letter.
    //
    // Computed BEFORE the stopped-recipient branch below, which returns early:
    // a message queued for a stopped sub-agent is the one that waits longest
    // and is read last, so it is the last place the warning may go missing.
    // The two warnings use separate fields (`warning`, `homoglyph_warning`)
    // and travel together.
    const homoglyphs = detectHomoglyphs(normalizedContent)
    const homoglyphWarning = homoglyphs.length > 0 ? formatHomoglyphWarning(homoglyphs) : null
    if (homoglyphWarning) {
      logger.warn({ id: msg.id, from: msg.from_agent, to: msg.to_agent }, `agent message created with ${homoglyphWarning}`)
    }
    const homoglyphField = homoglyphWarning ? { homoglyph_warning: homoglyphWarning } : {}
    if (!storedTo.includes('/')
        && sanitizeAgentIdent(storedTo) !== sanitizeAgentIdent(MAIN_AGENT_ID)
        && !readAgentPullDelivery(sanitizeAgentIdent(storedTo))
        && !isAgentRunning(sanitizeAgentIdent(storedTo))) {
      logger.warn({ id: msg.id, to: msg.to_agent }, 'Agent message queued for a STOPPED agent -- delivered if it starts within the abandon window')
      // The warning must say what the router actually does: the row stays
      // `pending`, and the router delivers it as soon as the target's session
      // appears, for MESSAGE_ABANDON_WINDOW_MS. Only after that window is it
      // marked failed. The earlier text claimed the message was LOST
      // immediately; measured on a live install, the sender believed it and
      // re-sent a duplicate handoff, while the original was in fact delivered
      // 23 s after the target was started.
      // abandonAt is created_at + the window. It is an estimate, not a promise:
      // the router counts the target's CONTINUOUS absence as it observes it
      // (shouldAbandon in message-router.ts), a clock that starts within one
      // tick of this row for a target that has nothing else pending, earlier if
      // older rows to the same target are already waiting, and anew after a
      // dashboard restart.
      json(res, {
        ...msg,
        ...queueField,
        ...downgradedField,
        ...homoglyphField,
        targetRunning: false,
        queued: true,
        abandonAt: msg.created_at + Math.floor(MESSAGE_ABANDON_WINDOW_MS / 1000),
        warning: `'${msg.to_agent}' most nem fut: az üzenet SORBAN VÁR, és kézbesül, amint elindul (POST /api/agents/${msg.to_agent}/start). Ha nem indul el, az üzenet failed lesz, amint a célpont ${Math.round(MESSAGE_ABANDON_WINDOW_MS / 60000)} perce folyamatosan nem fut (ha már korábban is várt rá üzenet, ez hamarabb jöhet), és NEM kézbesül később -- ne küldd újra, amíg az id státusza pending.`,
      })
      return true
    }
    json(res, { ...msg, ...queueField, ...downgradedField, ...homoglyphField })
    return true
  }

  // Sidebar threads: one row per conversation peer (system agents excluded),
  // each with its count + most-recent message, recency computed per-peer.
  if (path === '/api/messages/threads' && method === 'GET') {
    json(res, getAgentConversationThreads())
    return true
  }

  // Backlog per agent: count + how long the oldest has been waiting. Cheap
  // enough to curl on a schedule; the point is that a growing queue behind a
  // busy agent becomes visible BEFORE someone mistakes it for lost messages.
  if (path === '/api/messages/backlog' && method === 'GET') {
    // Ugyanaz a kikotes, mint a /api/messages-en es a /api/kanban-on: ismeretlen param -> HANGOS
    // 400, szigoru halmaz, alias nelkul. A vegpont eddig NEMAN eldobta az `agent=`-et, tehat a
    // teljes flotta backlogjat adta vissza -- tobbet, mint amit kertek, ami a dragabb irany.
    const KNOWN_PARAMS = new Set(['agent', 'assignee'])
    const unknown = [...url.searchParams.keys()].filter((k) => !KNOWN_PARAMS.has(k))
    if (unknown.length) {
      json(res, {
        error: 'unknown query parameter',
        unknown,
        known: [...KNOWN_PARAMS],
        hint: 'a backlog szurese "agent" (vagy "assignee"); parameter nelkul a TELJES flotta jon',
      }, 400)
      return true
    }
    const agent = url.searchParams.get('agent') ?? url.searchParams.get('assignee') ?? undefined
    json(res, getPendingBacklogByAgent(agent))
    return true
  }

  if (path === '/api/messages' && method === 'GET') {
    // An UNKNOWN filter param used to fall through to the global list: a typo,
    // or the plausible-but-wrong `agent_id`, silently returned the fleet's last
    // N messages instead of one agent's mailbox. Not an error, not an empty
    // list -- MORE than asked for, which is the expensive direction to be wrong
    // in: a caller acting in good faith on that answer reads other agents'
    // traffic as its own. Fail loudly instead.
    const KNOWN_PARAMS = new Set(['agent', 'status', 'limit', 'before'])
    const unknown = [...url.searchParams.keys()].filter((k) => !KNOWN_PARAMS.has(k))
    if (unknown.length) {
      json(res, {
        error: 'unknown query parameter',
        unknown,
        known: [...KNOWN_PARAMS],
        hint: 'the mailbox filter is "agent"; "agent_id" and "to" are not read',
      }, 400)
      return true
    }
    const agent = url.searchParams.get('agent') || ''
    const status = url.searchParams.get('status') || ''
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 200)
    const beforeRaw = url.searchParams.get('before')
    const before = beforeRaw !== null ? parseInt(beforeRaw, 10) : undefined

    let messages: AgentMessage[]
    if (status === 'pending' && agent) {
      messages = getPendingMessages(agent)
    } else if (status === 'pending') {
      messages = getPendingMessages()
    } else if (agent) {
      // SQL-filtered to THIS agent's last N (+ before-cursor pagination), not
      // global-last-N-then-JS-filter which starved rarely-active threads.
      messages = getAgentConversation(agent, limit, Number.isFinite(before as number) ? before : undefined)
    } else {
      messages = listAgentMessages(limit)
    }

    jsonMaybeGzip(req, res, attachFreshness(messages))
    return true
  }

  const msgUpdateMatch = path.match(/^\/api\/messages\/(\d+)$/)
  // EGY uzenet a TELJES tartalmaval -- ezt nevezi meg a levagott ertesites markere.
  // A lista-vegpont csak agens szerint kerdezheto, tehat egy `msg N` hivatkozast eddig
  // nem lehetett egy lepesben kovetni.
  if (msgUpdateMatch && method === 'GET') {
    const one = getAgentMessage(parseInt(msgUpdateMatch[1], 10))
    if (!one) { json(res, { error: 'Message not found' }, 404); return true }
    // HMACINBOUND1125 (Dani 85038, 3): sig_ok says the server wrote and signed this row. The directive-verify recipe
    // accepts a [SYSTEM-DIREKTIVA] only on sig_ok: from_agent='system' alone can be written by a raw INSERT.
    // #3117 review 2: a signed row delivered more often than the server allowed (put back to pending and delivered
    // again) is a replay: sig_ok false, and `replayed` says why, so an old handoff or STOP directive does not verify.
    const replayed = signedRowOverDelivered(one.id)
    json(res, { ...attachFreshness([one])[0], sig_ok: rowSigOk(one) && !replayed, replayed })
    return true
  }
  if (msgUpdateMatch && method === 'PUT') {
    const id = parseInt(msgUpdateMatch[1], 10)
    const body = await readBody(req)
    const { status: newStatus, result, notify, federated_receipt: federatedReceiptFlag } = JSON.parse(body.toString()) as
      { status: string; result?: string; notify?: boolean; federated_receipt?: boolean }

    // `notify` lets the CLOSER decide whether the reverse [Eredmény] message is
    // worth an agent turn at the other end. The two cases share this one code
    // path and cannot be told apart from here:
    //   - closing a DELEGATED task   -> the delegator is waiting, the ack IS the result;
    //   - closing an INCOMING report -> the sender already knows it sent it, and the ack
    //     (typically the 52-char "(nincs eredmény)" form) only lengthens the very queue
    //     whose delay made the report late. Measured on a live install: several such acks
    //     sat queued behind an agent whose delivery was already lagging, so closing the
    //     reports made the queue that the reports arrive in longer still.
    // Absent (or null) keeps today's behavior, so no existing caller changes.
    // Rejected BEFORE the status write, not coerced: a truthy `"false"` string would send
    // exactly the notification the caller asked to skip, and a half-applied close (status
    // written, unwanted ack sent) is worse than an actionable error the caller can retry
    // -- the same reason the GET list handler rejects unknown query params.
    if (notify !== undefined && notify !== null && typeof notify !== 'boolean') {
      json(res, {
        error: 'notify must be a boolean',
        hint: 'omit it for the default (notify the sender), or send JSON true/false -- not a string',
      }, 400)
      return true
    }
    // `federated_receipt` is the closer's explicit consent to send the result to a FEDERATED
    // sender's system (see federatedReceipt). Same rule as `notify`, for the same reason: a
    // string "true"/"false" is rejected before the status write, not coerced -- consent to
    // publish outside the machine must not come from a truthy accident.
    if (federatedReceiptFlag !== undefined && federatedReceiptFlag !== null && typeof federatedReceiptFlag !== 'boolean') {
      json(res, {
        error: 'federated_receipt must be a boolean',
        hint: 'omit it (no result goes to a federated sender), or send JSON true to send it back over the bridge -- not a string',
      }, 400)
      return true
    }

    // Only an OPEN message is closed here (closeOpenMessage checks and writes in one
    // UPDATE). A second close of a done/failed row is refused with 409 and changes
    // nothing: it used to overwrite the stored result and send a second completion
    // report in the recipient's name, also when the second caller was not the
    // recipient. A repeated PUT after a client timeout gets the same 409; the first
    // close already took effect.
    let ok = false
    // A sub-agent's own token (ctx.auth.tokenAgent) may only close a still-open
    // message addressed to itself, and that is enforced in the UPDATE
    // (closeMessageAsRecipient), not by the gate's earlier lookup. 0 rows means
    // no close and no completion report. The shared token is unchanged.
    const agentCaller = ctx.auth?.kind === 'token' ? ctx.auth.tokenAgent : undefined
    if (agentCaller && (newStatus === 'done' || newStatus === 'failed')) {
      if (!closeMessageAsRecipient(id, agentCaller, newStatus, result)) {
        const row = getAgentMessage(id)
        if (row && row.to_agent === agentCaller) {
          json(res, {
            error: 'Message already closed',
            status: row.status,
            hint: 'the first close already took effect; nothing was changed and no completion report was sent',
          }, 409)
        } else {
          json(res, {
            error: `identity binding: message ${id} is not addressed to the calling agent '${agentCaller}'. A sub-agent token closes only its own messages; ask ${MAIN_AGENT_ID} via /api/messages for anything else`,
            rule: 'agent-identity-binding', agent: agentCaller, main_agent: MAIN_AGENT_ID,
          }, 403)
        }
        return true
      }
      ok = true
    } else if (newStatus === 'done' || newStatus === 'failed') {
      ok = closeOpenMessage(id, newStatus, result)
      if (!ok) {
        const current = getAgentMessage(id)
        if (current && (current.status === 'done' || current.status === 'failed')) {
          json(res, {
            error: 'Message already closed',
            status: current.status,
            hint: 'the first close already took effect; nothing was changed and no completion report was sent',
          }, 409)
          return true
        }
      }
    }

    if (ok) {
      const done = getAgentMessage(id)
      // AGENTTOKALLOW1224: on the shared token the caller's name is only a claim, so a close by someone other than the
      // recipient is logged, not refused. An own token closes only its own messages (closeMessageAsRecipient above).
      const claimed = claimedAgentOf(ctx.auth)
      if (done && claimed && claimed !== done.to_agent) {
        logger.warn({ event: 'message-close-mismatch', id, claimed, to_agent: done.to_agent }, 'message closed by a caller that is not its recipient')
      }
      // Close the OTel span now that the message has a terminal status.
      if (done?.trace_id && done?.span_id) {
        closeOtelSpan(done.trace_id, done.span_id, Date.now(), newStatus === 'done' ? 'ok' : 'error')
      }
      // Notify the delegator: create a reverse message from executor → delegator so
      // they learn the result without polling. See shouldNotifyDelegator for which
      // senders are skipped and why.
      // `notify: false` suppresses it; `notify: true` is only the default spelled out --
      // it does NOT override shouldNotifyDelegator, whose guards stop undeliverable and
      // ping-pong acks, not merely expensive ones.
      if (done && notify !== false && shouldNotifyDelegator(done.from_agent, done.to_agent, done.content)) {
        // A vagas NE legyen nema, ES legyen KOVETHETO: lasd resultSummary().
        const summary = resultSummary(id, result)
        createAgentMessage(
          done.to_agent,
          done.from_agent,
          `${COMPLETION_REPORT_PREFIX} msg_id:${id} status:${newStatus}\n\n${summary}`,
        )
      }
      // A federated sender: see federatedReceipt (opt-in). The outcome rides on the answer, so
      // a skipped or withheld receipt is never silent to the closer. A plain notify:false
      // without the opt-in keeps the plain answer, as before.
      const receipt = done && (notify !== false || federatedReceiptFlag === true)
        ? federatedReceipt(done, newStatus, result, { requested: federatedReceiptFlag === true, notify })
        : null
      if (done && receipt?.send === true) {
        createAgentMessage(done.to_agent, done.from_agent, receipt.content)
        logger.info({ id, to: done.from_agent }, 'Federated completion receipt queued')
      } else if (receipt?.send === false) {
        logger.info({ id, to: done?.from_agent, reason: receipt.reason }, 'Federated completion receipt not sent')
      }
      json(res, receipt ? { ok: true, federatedReceipt: receipt.send ? 'queued' : receipt.reason } : { ok: true }); return true
    }
    json(res, { error: 'Message not found or invalid status' }, 404)
    return true
  }

  return false
}
