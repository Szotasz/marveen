import { CHANNEL_PROVIDER, CHANNEL_TOKEN, CHANNEL_CHAT_ID, ALERT_CHAT_ID, STORE_DIR } from './config.js'
import { normalizeChatId, ownerAlertCcChatIds, resolveAlertDeliveryChat } from './owner-chat.js'
import { getProvider } from './channel-provider.js'
import { logger } from './logger.js'
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mainGromzoGatewayDown, mainGromzoPrimaryReady } from './web/main-gromzo-launch.js'
import { MAIN_AGENT_ID } from './config.js'
import { markIfTestRun } from './test-run-marker.js'
import { GROMZO_LIVE_FILE, GROMZO_PENDING_ALERTS_FILE, GROMZO_PENDING_ALERTS_MAX, GROMZO_PENDING_TEXT_MAX, GROMZO_SCRIPT_PENDING_FILE, formatPendingLine, parsePendingLine, type GromzoPendingLine } from './gromzo-pending-line.js'
import type { sendSlackNotification as SendSlack } from './slack-notify.js'
import { NOTIFY_SCRIPT_SENDER_ID, OWNER_ALERT_SENDER_ID } from './web/sanitize.js'
import { OWNER_ALERT_RULE_EN, OWNER_ALERT_RULE_HU, frameStoredItems, inProcessAlertText, neutralizeStoredText, newOwnerAlertNonce } from './owner-alert-frame.js'

// SLACKATALLAS1006: the Slack side of this funnel. 'owner' = owner-facing
// content, 'alert' = operational alerts (falls back to the owner target).
// Read per send, so a Settings change applies without a restart. Loaded
// lazily: this module is imported almost everywhere, and a load failure of
// the settings layer must degrade to "no Slack target" (the Telegram path),
// never take every notification down with it.
type SettingFn = (key: string) => string
async function loadSetting(): Promise<SettingFn> {
  try {
    const { getEffectiveSettingValue } = await import('./settings-store.js')
    return (key) => { try { return String(getEffectiveSettingValue(key) ?? '').trim() } catch { return '' } }
  } catch {
    return () => ''
  }
}
export async function slackTargetFor(kind: 'owner' | 'alert', setting?: SettingFn): Promise<string> {
  const get = setting ?? await loadSetting()
  const owner = get('NOTIFY_SLACK_TARGET')
  return kind === 'alert' ? (get('NOTIFY_SLACK_ALERT_TARGET') || owner) : owner
}

/**
 * Slack first (when a target is set), then Telegram unless NOTIFY_TELEGRAM=0.
 * A failed Slack send falls back to Telegram, so nothing is lost while the
 * Slack path is new -- unless NOTIFY_TELEGRAM_FALLBACK=0: then Telegram never
 * gets the message, and the miss is an error line instead (an owner who moved
 * to Slack does not want alerts on the channel they left). Exported for tests.
 */
export async function deliverWithSlack(
  kind: 'owner' | 'alert',
  text: string,
  telegram: () => Promise<boolean | void>,
  send?: typeof SendSlack,
  gromzo: GromzoRelay = gromzoOwnerRelay,
  meta?: AlertMeta,
  onSlackSent?: () => void,
): Promise<boolean> {
  // Resolves true when the message reached a channel (Slack, or the Telegram
  // callback when it did not report a failure), false when it was lost.
  const setting = await loadSetting()
  const noFallback = setting('NOTIFY_TELEGRAM_FALLBACK') === '0'
  // SLACKNOTIFYGROMZO1218: NOTIFY_GROMZO 'on' = the main agent's Gromzo channel first, the chain below only when the
  // relay does not take it; 'fallback' = the chain first, the relay only where the chain would lose the message.
  // SLACKNOTIFYON1228: with 'on' a Gromzo channel that is down keeps the message (the owner no longer reads the chain).
  const gromzoMode = setting('NOTIFY_GROMZO')
  if (gromzoMode === 'on') {
    const took = gromzo(markIfTestRun(text), 'first')
    if (took === 'retry') return false
    if (took) { noteDelivered(kind, true); return true }
  }
  const viaGromzo = (why: GromzoMissReason): boolean => {
    if (gromzoMode !== 'fallback') return false
    let lang: 'hu' | 'en' = 'hu'
    try { lang = relayLang() } catch { /* the default */ }
    if (!gromzo(markIfTestRun(`(${GROMZO_MISS_NOTE[why][lang]}) ${text}`), 'last')) return false
    logger.warn({ kind, why }, 'Ertesites a Gromzon at ment ki (NOTIFY_GROMZO=fallback)')
    noteDelivered(kind, true)
    return true
  }
  const viaTelegram = async (): Promise<boolean> => {
    if ((await telegram()) === false) return false
    noteDelivered(kind, CHANNEL_PROVIDER === 'gromzo')
    return true
  }
  const target = await slackTargetFor(kind, setting)
  if (!target) {
    if (noFallback) {
      if (viaGromzo('no_target')) return true
      noteLost(kind, 'no_target', meta, {}, 'Ertesites ELVESZETT: nincs Slack-cel, a Telegram-tartalek ki van kapcsolva (NOTIFY_TELEGRAM_FALLBACK=0)')
      return false
    }
    return (await viaTelegram()) || viaGromzo('no_target_telegram_failed')
  }
  let sendFn: typeof SendSlack
  try {
    sendFn = send ?? (await import('./slack-notify.js')).sendSlackNotification
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // A half-finished build must not cost the notification: Telegram instead,
    // unless the owner switched the Telegram fallback off.
    if (noFallback) {
      if (viaGromzo('slack_module')) return true
      noteLost(kind, 'slack_module', meta, { err: msg }, 'Ertesites ELVESZETT: a Slack modul nem toltheto be, a Telegram-tartalek ki van kapcsolva (NOTIFY_TELEGRAM_FALLBACK=0)')
      return false
    }
    logger.warn({ err: msg }, 'Slack modul nem toltheto be; Telegram tartalek')
    return (await viaTelegram()) || viaGromzo('slack_and_telegram_failed')
  }
  const r = await sendFn(target, markIfTestRun(text), { ownerUserId: setting('SLACK_OWNER_USER_ID') })
  if (!r.ok && noFallback) {
    if (viaGromzo('slack_failed')) return true
    noteLost(kind, 'slack_failed', meta, { target, error: r.error }, 'Ertesites ELVESZETT: a Slack-kuldes bukott, a Telegram-tartalek ki van kapcsolva (NOTIFY_TELEGRAM_FALLBACK=0)')
    return false
  }
  if (r.ok) {
    onSlackSent?.()
    noteDelivered(kind)
  } else logger.warn({ target, error: r.error }, 'Slack ertesites nem ment ki; Telegram tartalek')
  if (!r.ok || setting('NOTIFY_TELEGRAM') !== '0') {
    const tg = await viaTelegram()
    return r.ok ? true : tg || viaGromzo('slack_and_telegram_failed')
  }
  return true
}

// NOTIFYLOSTLINERATE1219: a caller that tries again every minute (the quota notice, the owner-alert outbox) wrote one
// ELVESZETT line per waiting notice per minute. Only the LINE is thinned, never a send or a result: per run of losses
// (the same route, reason, alert kind and agent) the first is written at once and in full, then one summary with the
// count per window. A notification whose caller names no kind is written every time: nothing tells two of those apart,
// and a lost security event must not hide behind an earlier heartbeat. The runs of a route close with one line on its
// next real delivery; what no line has counted yet is written at shutdown (noteOwnPendingAlertsAtShutdown).
const LOST_SUMMARY_MS = 60 * 60 * 1000
interface LostRun { kind: 'owner' | 'alert'; fields: Record<string, unknown>; line: string; total: number; uncounted: number; lineAt: number }
const lostRuns = new Map<string, LostRun>()

function noteLost(kind: 'owner' | 'alert', why: GromzoMissReason, meta: AlertMeta | undefined, detail: Record<string, unknown>, line: string): void {
  const fields = { kind, why, alert: meta?.kind ?? null, agent: meta?.agent ?? null, ...detail }
  const key = JSON.stringify(fields)
  const now = Date.now()
  const run = lostRuns.get(key) ?? { kind, fields, line, total: 0, uncounted: 0, lineAt: now }
  lostRuns.set(key, run)
  run.total++
  if (run.total === 1 || !meta?.kind) {
    logger.error(fields, line)
    return
  }
  run.uncounted++
  if (now - run.lineAt < LOST_SUMMARY_MS) return
  run.lineAt = now
  writeLostSummary(run)
}

/** `lost`: the lost sends since the run's previous line; a retry of the same notification counts again. */
function writeLostSummary(run: LostRun): void {
  logger.error({ ...run.fields, lost: run.uncounted, lostTotal: run.total }, `${run.line} -- osszesites: ennyi kuldes veszett el az elozo sor ota (az ujraprobalas is kuldes)`)
  run.uncounted = 0
}

/** A notification of this route went out. `viaRelay`: the Gromzo relay took it, which while its channel is down only
 *  means "kept", not delivered, so the runs stay open. */
function noteDelivered(kind: 'owner' | 'alert', viaRelay = false): void {
  const runs = [...lostRuns].filter(([, run]) => run.kind === kind)
  if (runs.length === 0) return
  if (viaRelay) {
    try { if (pendingCheck()) return } catch { return }
  }
  for (const [key] of runs) lostRuns.delete(key)
  logger.warn({ kind, lost: runs.reduce((n, [, run]) => n + run.total, 0), runs: runs.map(([, run]) => ({ ...run.fields, lost: run.total })) },
    'Ertesites-kuldes HELYREALLT: a kieses alatt ennyi kuldes veszett el (az ujraprobalas is kuldes)')
}

/** SLACKNOTIFYGROMZO1218: hands an owner notification to the main agent's Gromzo channel; false = not taken. `route`:
 *  'first' (NOTIFY_GROMZO=on) or 'last' (fallback: nothing else is left). 'retry' (SLACKNOTIFYON1228, 'first' only):
 *  the channel is down and the caller keeps its own notice, so no other route may report it delivered. */
type GromzoRelay = (text: string, route: 'first' | 'last') => boolean | 'retry'

/** Why the chain did not deliver, said in front of a notification the Gromzo fallback carries (agent-text language). */
type GromzoMissReason = 'no_target' | 'no_target_telegram_failed' | 'slack_module' | 'slack_failed' | 'slack_and_telegram_failed'
const GROMZO_MISS_NOTE: Record<GromzoMissReason, { hu: string; en: string }> = {
  no_target: { hu: 'Nincs Slack-cél, a Telegram-tartalék ki van kapcsolva.', en: 'No Slack target, and the Telegram fallback is off.' },
  no_target_telegram_failed: { hu: 'Nincs Slack-cél, és a Telegram-küldés nem ment ki.', en: 'No Slack target, and the Telegram send failed.' },
  slack_module: { hu: 'A Slack-értesítés nem ment ki: a Slack-modul nem tölthető be.', en: 'The Slack notification failed: the Slack module did not load.' },
  slack_failed: { hu: 'A Slack-értesítés nem ment ki.', en: 'The Slack notification failed.' },
  slack_and_telegram_failed: { hu: 'A Slack-értesítés nem ment ki, és a Telegram-tartalék sem.', en: 'The Slack notification failed, and so did the Telegram fallback.' },
}

/**
 * The real relay: only when the main agent HAS a Gromzo channel (mxd's socket, the main agent enrolled, the plugin
 * registered), so an install without Gromzo never parks alerts in the pending file. While the plugin is not seen alive
 * in the main session (the dashboard sweep's verdict; a process that is not the dashboard never sees one) the relay
 * keeps the alert, with an error line, and the sweep hands it over once the channel lives.
 * SLACKNOTIFYON1228, 'first': the gateway's missing socket is "down" too, not "no Gromzo"; what waits is in the pending
 * file, never only in memory; and a full file takes nothing more (its oldest line is not dropped), the chain gets it.
 */
function gromzoOwnerRelay(text: string, route: 'first' | 'last', stored = false, keep = true, onKept?: () => void): boolean | 'retry' {
  let ready = false
  try { ready = mainGromzoPrimaryReady(MAIN_AGENT_ID) || (route === 'first' && mainGromzoGatewayDown(MAIN_AGENT_ID)) } catch { ready = false }
  if (!ready) return false
  if (route === 'last') return relayOwnerViaMainAgent(text, undefined, stored, keep, false, onKept)
  let down = true
  try { down = pendingCheck() } catch { down = true }
  if (!down && !stored && relayOwnerViaMainAgent(text, undefined, false, true, false, onKept)) return true
  // What is left waits: the channel is down, the text came from a file, or the main agent's inbox did not take it.
  if (!keep && !stored) return relayOwnerViaMainAgent(text, undefined, false, false) || 'retry'
  if (pendingFileFull()) return false
  return relayOwnerViaMainAgent(text, undefined, stored, true, true, onKept)
}

/** NOTIFYGROMZOFOLLOW1218 (PR-B, plan v2 V1): an owner-alert outbox file's text (quota-notice.ts). Any process of this
 *  user can write that file, so wherever it would reach the Gromzo relay (a Gromzo install, or NOTIFY_GROMZO beside
 *  another primary) it never goes out as the dashboard's own alert: it is kept in the node pending file with the
 *  server's "outbox" origin, and the flush sends it labelled and framed with the other stored alerts. Slack and
 *  Telegram as notifyOwner. True = taken (the outbox file may go). */
export async function notifyOwnerFromOutbox(text: string, meta?: AlertMeta): Promise<boolean> {
  return deliverWithSlack('owner', text,
    async () => CHANNEL_PROVIDER === 'gromzo' ? relayOwnerViaMainAgent(text, meta, true) : telegramOwner(text, meta),
    undefined, (t, route) => gromzoOwnerRelay(t, route, true), meta)
}

/**
 * APPROVALSLACK1030: an approval request on an install whose owner moved to Slack (a NOTIFY_SLACK_TARGET is set,
 * SLACKATALLAS1006) goes straight to the owner's Slack DM, and the result is REPORTED, never a Telegram fallback: the
 * owner asked for Slack only, and a miss is the caller's in-band fallback. attempted=false: Slack is not the owner's
 * channel on this install, the caller keeps its provider path. Exported for tests.
 */
export async function sendOwnerSlackDm(
  text: string,
  send?: typeof SendSlack,
  opts: {
    verdict?: (channel: string, owner: string | null) => Promise<'ok' | 'foreign' | 'unknown'>
    drift?: (current: string) => Promise<boolean>
  } = {},
): Promise<{ attempted: boolean; sent: boolean; error?: string }> {
  const setting = await loadSetting()
  const target = await slackTargetFor('owner', setting)
  if (!target) return { attempted: false, sent: false }
  let sn: typeof import('./slack-notify.js')
  try {
    sn = await import('./slack-notify.js')
  } catch {
    return { attempted: true, sent: false, error: 'slack_module_unavailable' }
  }
  const sendFn = send ?? sn.sendSlackNotification
  // Dani 66036: a change made AROUND the settings route (a script writing the overrides, an .env edit) is caught here,
  // before the next owner DM: the OLD target is told first, then the new one is recorded.
  await (opts.drift ?? noticeTargetDrift)(target)
  // APPROVALSLACK1030 (Samu 66026): the bot has no im:write, so conversations.open (the 'dm' path) fails with
  // missing_scope (measured, Marveen 66022) and this DM never arrived. A raw D id in NOTIFY_SLACK_TARGET (the one
  // scripts/notify.sh already writes to) is posted to directly; first the confidentiality check (Dani 66016 (b)).
  const direct = /^D[A-Z0-9]{6,}$/.test(target) ? target : null
  const ownerUserId = setting('SLACK_OWNER_USER_ID')
  if (direct) {
    const owner = sn.resolveOwnerUserId(ownerUserId, (() => {
      try { const f = `${sn.mainSlackStateDir()}/access.json`; return existsSync(f) ? readFileSync(f, 'utf-8') : null } catch { return null }
    })())
    const verdict = await (opts.verdict ?? sn.ownerDmVerdict)(direct, owner)
    if (verdict === 'foreign') {
      logger.error({ channel: direct }, 'owner Slack DM NOT sent: someone other than the owner writes in that channel (NOTIFY_SLACK_TARGET)')
      return { attempted: true, sent: false, error: 'dm_channel_foreign' }
    }
  }
  // raw: the request's text is the requesting agent's, shown as written (Dani 55614 F1).
  const r = await sendFn(direct ?? 'dm', markIfTestRun(text), { ownerUserId, raw: true })
  return r.ok ? { attempted: true, sent: true } : { attempted: true, sent: false, error: r.error }
}

/** What a channel send did, for callers that must react to a miss. */
export interface ChannelSendResult {
  sent: boolean
  /** Why nothing (or not everything) went out. Absent when `sent` is true. */
  reason?: 'no-token' | 'no-owner-chat' | 'send-failed' | 'partial'
}

/**
 * Owner-facing send that REPORTS whether it went out, for the one caller that
 * cannot treat a miss as a delivery -- an approval request nobody sees is not
 * a gate. It resolves the owner chat like telegramOwner() below and sends on
 * the configured channel provider. Unlike notifyOwner() below it does NOT go
 * through deliverWithSlack, so a NOTIFY_SLACK_TARGET is not honoured here:
 * the result has to describe the one send it made.
 */
export async function sendOwnerMessage(text: string): Promise<ChannelSendResult> {
  const owner = resolveAlertDeliveryChat(undefined, CHANNEL_CHAT_ID, CHANNEL_PROVIDER)
  if (!CHANNEL_TOKEN || !owner.chatId) {
    const reason = !CHANNEL_TOKEN ? 'nincs token' : `nincs tulajdonos-chat (${owner.reason})`
    logger.warn(`Channel ertesites kihagyva: ${reason}`)
    if (CHANNEL_TOKEN) signalOwnerChatMissing(text, owner.reason ?? 'ismeretlen ok')
    return { sent: false, reason: !CHANNEL_TOKEN ? 'no-token' : 'no-owner-chat' }
  }
  return sendToChat(owner.chatId, text, 'owner')
}

// Card 68cb6715: what a caller may say about an alert, for its delivery log
// line (see logAlertDelivery). Never the text, never a chat id.
export interface AlertMeta {
  /** The agent the alert is about, when there is one. */
  agent?: string | null
  /** Which case raised it, e.g. 'permission-prompt'. */
  kind: string
}

type AlertRecipient = 'owner' | 'alert-chat'
type AlertOutcome = 'sent' | 'partial' | 'failed' | 'skipped' | 'relayed' | 'queued'

// True when operational alerts go to a chat other than the owner's. Callers
// must then leave owner/partner conversation content (e.g. a preview of a
// parked input line) out of the alert text.
export function alertIsRedirected(): boolean {
  return normalizeChatId(ALERT_CHAT_ID) !== null
}

// Operational alert (watchdogs, restarts, stuck sessions). Goes to
// ALERT_CHAT_ID when it is set, otherwise to the owner chat. Resolves true when
// the message was handed to a channel (Slack or the channel provider: every
// chunk), false when the send was skipped (no token/chat) or failed on every
// route. Never throws; fire-and-forget callers may ignore the result, a caller
// that records "alert sent" (dedupe, retry) should record it only on true.
export async function notifyChannel(text: string, meta?: AlertMeta): Promise<boolean> {
  return deliverWithSlack('alert', text, () => {
    const alertChat = normalizeChatId(ALERT_CHAT_ID)
    // sendToChat reports a ChannelSendResult; deliverWithSlack takes the
    // callback's boolean (false = lost), so map it to `sent`.
    if (alertChat) return sendToChat(alertChat, text, 'alert', { meta, recipient: 'alert-chat' }).then((r) => r.sent)
    return telegramOwner(text, meta)
  }, undefined, undefined, meta)
}

// Card 3ed09d25 (71263d15): a message with no resolvable owner chat is not dropped in
// silence. The log line fires every time; the main agent's inbox hears about it once
// per window, through a sink the dashboard registers at start. notify.ts does not
// reach into the database itself: processes that never open it import this module
// too, and there the log line is the signal. Which chat counts as the owner is the
// alert rule below (resolveAlertOwnerChat); this only makes its refusal heard.
type OwnerChatMissingSink = (text: string) => void
let ownerChatMissingSink: OwnerChatMissingSink | null = null
let lastOwnerChatMissingSignalAt = 0
const OWNER_CHAT_MISSING_SIGNAL_MS = 60 * 60 * 1000

// GROMZONOPROVIDER1108: the owner relay of a gromzo install, registered by the dashboard at start (web.ts), like the
// owner-chat-missing sink above. Every alert goes through; dedup of repeated alerts is the callers' (as for a chat).
// NOTIFYGROMZOFOLLOW1218 (PR-B): the sink writes one row from a reserved relay id (owner-alert-relay.ts); false = not
// written (a script line over the pair budget), and the caller keeps the line.
export type OwnerRelaySender = typeof OWNER_ALERT_SENDER_ID | typeof NOTIFY_SCRIPT_SENDER_ID
type OwnerRelaySink = (from: OwnerRelaySender, content: string) => boolean
let ownerRelaySink: OwnerRelaySink | null = null
// The agent-text language of the install (AGENT_TEXT_LANG, else DASHBOARD_LANG): a test seam; the dashboard sets it.
let relayLang: () => 'hu' | 'en' = () => 'hu'
export function setOwnerRelayLang(fn: () => 'hu' | 'en'): void {
  relayLang = fn
}

export function setOwnerRelaySink(sink: OwnerRelaySink | null): void {
  ownerRelaySink = sink
}

// GROMZONOPROVIDER1108 (Samu 73588): while the install is gromzo-pending the main agent has no Gromzo channel, so it
// could not deliver a relayed alert. The alert is kept, durable, in the store (one JSON line each, 0600, the newest
// GROMZO_PENDING_ALERTS_MAX), and flushGromzoPendingOwnerAlerts() hands them to the main agent once it is live (the
// dashboard sweep calls it). Never dropped in silence. SLACKNOTIFYGROMZO1218: the line format and both file names live
// in gromzo-pending-line.ts; scripts (notify.sh) append to their own file, which only the flush takes.
export { GROMZO_PENDING_ALERTS_FILE, GROMZO_SCRIPT_PENDING_FILE } from './gromzo-pending-line.js'
// Dani 73601: "ready" (mxd's socket + the main agent enrolled) is not yet delivery. channels.sh notices it on its own
// 60 s poll and restarts the unit, and only the NEW session loads the Gromzo plugin; a relay before that lands in the
// old session, which has no Gromzo tool and is then replaced. So an alert goes out only while the dashboard sweep has
// SEEN the Gromzo plugin alive in the main session (setGromzoMainLive); otherwise it is kept. A process that is not
// the dashboard never sees the sweep, so it keeps its alerts too, and the dashboard flushes them.
let gromzoMainLive = false
// SLACKNOTIFYGROMZO1218: the dashboard registers where each verdict is recorded for scripts (web.ts); null elsewhere.
let gromzoLiveSink: ((live: boolean) => void) | null = null
export function setGromzoLiveSink(sink: ((live: boolean) => void) | null): void {
  gromzoLiveSink = sink
}
/** The dashboard's sink: the verdict to store/GROMZO_LIVE_FILE (0600), whole, by a rename; scripts read it. */
export function gromzoLiveFileSink(live: boolean): void {
  const f = join(STORE_DIR, GROMZO_LIVE_FILE)
  writeFileSync(`${f}.tmp`, JSON.stringify({ live, at: new Date().toISOString() }) + '\n', { mode: 0o600 })
  renameSync(`${f}.tmp`, f)
}
export function setGromzoMainLive(live: boolean): void {
  gromzoMainLive = live
  try { gromzoLiveSink?.(live) } catch (err) { logger.warn({ err }, 'gromzo live verdict could not be recorded') }
}
const defaultPendingCheck = (): boolean => !gromzoMainLive || !mainGromzoPrimaryReady(MAIN_AGENT_ID)
let pendingCheck: () => boolean = defaultPendingCheck
/** Test seam for the pending check (the real one reads the sweep's liveness, mxd's socket and the token file); null
 *  restores the real one. */
export function setGromzoPendingCheck(fn: (() => boolean) | null): void {
  pendingCheck = fn ?? defaultPendingCheck
}

function queueGromzoOwnerAlert(text: string, origin?: string): boolean {
  try {
    const p = join(STORE_DIR, GROMZO_PENDING_ALERTS_FILE)
    appendFileSync(p, formatPendingLine({ at: new Date().toISOString(), text, ...(origin ? { origin } : {}) }), { mode: 0o600 })
    const lines = readFileSync(p, 'utf-8').split('\n').filter(Boolean)
    if (lines.length > GROMZO_PENDING_ALERTS_MAX) {
      writeFileSync(p, lines.slice(-GROMZO_PENDING_ALERTS_MAX).join('\n') + '\n', { mode: 0o600 })
      logger.error({ dropped: lines.length - GROMZO_PENDING_ALERTS_MAX, max: GROMZO_PENDING_ALERTS_MAX },
        'Ertesites ELVESZETT: a Gromzo pending-fajl tele, a legregebbi kiesett (a Gromzo-csatorna regota nem el)')
    }
    return true
  } catch (err) {
    logger.warn({ err }, 'gromzo pending owner alert could not be kept')
    return false
  }
}

/** Does the node processes' pending file hold as many lines as queueGromzoOwnerAlert keeps? */
function pendingFileFull(): boolean {
  try {
    if (readFileSync(join(STORE_DIR, GROMZO_PENDING_ALERTS_FILE), 'utf-8').split('\n').filter(Boolean).length < GROMZO_PENDING_ALERTS_MAX) return false
  } catch { return false }
  logger.error({ max: GROMZO_PENDING_ALERTS_MAX }, 'A Gromzo pending-fajl tele (a Gromzo-csatorna regota nem el): az uj ertesites a Slack/Telegram-lancon megy')
  return true
}

// NOTIFYOWNMEMQ1219 (Dani 46709, the B way): the dashboard's OWN alert, held while the Gromzo channel is down, waits in
// this process's memory only, never in the pending file. Any process of this user can write that file, so the flush
// labels everything in it as stored; an own alert there would reach the owner labelled and encoded. The memory queue
// is bounded like the file (the oldest dropped, with a count), and a dashboard restart before the channel returns
// drops what waits (noteOwnPendingAlertsAtShutdown says how many).
const ownPendingAlerts: { text: string; at: number }[] = []
function keepOwnAlertInMemory(text: string): boolean {
  ownPendingAlerts.push({ text, at: Date.now() })
  if (ownPendingAlerts.length > GROMZO_PENDING_ALERTS_MAX) {
    const dropped = ownPendingAlerts.splice(0, ownPendingAlerts.length - GROMZO_PENDING_ALERTS_MAX).length
    logger.warn({ dropped, max: GROMZO_PENDING_ALERTS_MAX }, 'gromzo: the in-memory queue of the dashboard\'s own held alerts is full; the oldest were dropped')
  }
  return true
}
/** How many of the dashboard's own alerts wait in memory (tests, the shutdown line). */
export function ownPendingAlertCount(): number {
  return ownPendingAlerts.length
}
/** The dashboard's shutdown: what waits in memory is lost with the process; one error line with the count, no text.
 *  NOTIFYLOSTLINERATE1219: before it, the lost sends no line has counted yet. */
export function noteOwnPendingAlertsAtShutdown(): void {
  for (const run of lostRuns.values()) if (run.uncounted > 0) writeLostSummary(run)
  if (ownPendingAlerts.length === 0) return
  logger.error({ dropped: ownPendingAlerts.length },
    'Ertesites ELVESZETT: a dashboard sajat, a memoriaban varo riasztasai a leallassal elvesztek (a Gromzo-csatorna nem elt)')
}

// SLACKNOTIFYGROMZO1218 (Samu 103584): a kept alert that only waits must not look delivered: an error line, at most
// once per window, while the Gromzo channel is down and something waits.
const GROMZO_WAITING_SIGNAL_MS = 60 * 60 * 1000
let lastGromzoWaitingSignalAt = 0
// NOTIFYOWNMEMQ1219: the same window for the "not kept, the caller retries" line (relayOwnerViaMainAgent).
let lastNotKeptSignalAt = 0

function keptLineCount(): number {
  let n = ownPendingAlerts.length
  for (const name of [GROMZO_PENDING_ALERTS_FILE, GROMZO_SCRIPT_PENDING_FILE]) {
    for (const f of [join(STORE_DIR, name), join(STORE_DIR, `${name}.flushing`)]) {
      try { n += readFileSync(f, 'utf-8').split('\n').filter(Boolean).length } catch { /* absent */ }
    }
  }
  return n
}

/** ALERTVARMAIL1228: since when each kept notification waits (waiting-alert-mail.ts); a line with no readable time is left
 *  out. Null: the Gromzo route is not in use on this install, so nothing kept will go and no file is read. */
export async function waitingOwnerAlertTimes(): Promise<number[] | null> {
  const mode = (await loadSetting())('NOTIFY_GROMZO')
  if (CHANNEL_PROVIDER !== 'gromzo' && mode !== 'on' && mode !== 'fallback') return null
  const times = ownPendingAlerts.map((a) => a.at)
  for (const name of [GROMZO_PENDING_ALERTS_FILE, GROMZO_SCRIPT_PENDING_FILE]) {
    for (const f of [join(STORE_DIR, name), join(STORE_DIR, `${name}.flushing`)]) {
      try {
        if (statSync(f).size > KEPT_FILE_HARD_MAX) continue
        for (const raw of readFileSync(f, 'utf-8').split('\n')) times.push(Date.parse(parsePendingLine(raw)?.at ?? ''))
      } catch { /* absent */ }
    }
  }
  return times.filter(Number.isFinite)
}

/**
 * The dashboard sweep's verdict on the main agent's Gromzo channel when Gromzo is NOT its primary (CHANNEL_PLUGINS_EXTRA):
 * alive = the relay may deliver, and what waits goes now; down = kept alerts wait, said in an error line; unknown (the
 * probe failed) changes nothing. The primary case is the sweep's own branch (channel-monitor).
 * With NOTIFY_GROMZO off (or unreadable) this route does nothing at all (Samu, review 6416514726): no flag, no file read,
 * no flush, so nothing written into the kept files reaches the main agent through a Gromzo channel beside the primary.
 */
export async function noteGromzoColistenLiveness(liveness: 'alive' | 'down' | 'unknown', now: number = Date.now()): Promise<void> {
  if (liveness === 'unknown') return
  const mode = (await loadSetting())('NOTIFY_GROMZO')
  if (mode !== 'on' && mode !== 'fallback') {
    // NOTIFYGROMZOFOLLOW1218 (2): off records no verdict, so a live flag left from before the switch went off would
    // still say "alive" right after it is switched on again, until the next sweep. Clear it once: nothing is read or
    // flushed, and an install that never switched the route on writes nothing.
    if (gromzoMainLive) setGromzoMainLive(false)
    return
  }
  setGromzoMainLive(liveness === 'alive')
  if (liveness === 'alive') {
    lastGromzoWaitingSignalAt = 0
    try { flushGromzoPendingOwnerAlerts() } catch (err) { logger.warn({ err }, 'gromzo pending alerts flush failed') }
    return
  }
  if (now - lastGromzoWaitingSignalAt < GROMZO_WAITING_SIGNAL_MS) return
  const waiting = keptLineCount()
  if (waiting === 0) return
  lastGromzoWaitingSignalAt = now
  logger.error({ waiting }, 'Ertesites NEM ment ki, var: a fo ugynok Gromzo-csatornaja nem el, a pending-fajlban var, es akkor megy ki, amikor a csatorna el')
}

// NOTIFYGROMZOFOLLOW1218 (PR-B, plan v2 V3, Dani 46474/46489): any process of this user can write the kept files, so
// the flush bounds what it reads, not only what the writers append. Per file and flush at most this many lines and
// bytes; a line over the byte cap is dropped (counted), a text is cut like the writer cuts it. The rest stays in the
// `.flushing` file (never written back to the main file, where a writer may be appending) and goes first next sweep.
const FLUSH_READ_LINES = GROMZO_PENDING_ALERTS_MAX
const FLUSH_READ_BYTES = 64 * 1024
/** A kept file larger than this is not read at all: it becomes `.overflow`, and the owner hears it (rarely). */
const KEPT_FILE_HARD_MAX = 1024 * 1024
const OVERFLOW_SIGNAL_MS = 24 * 60 * 60 * 1000
const lastOverflowSignalAt = new Map<string, number>()

/** An oversized kept file (the main one or a `.flushing` one) is set aside unread; the dashboard's own alert says so,
 *  at most once a day per file name, with the constant name only (nothing of the content). True = set aside. */
function setAsideOversized(name: string, file: string): boolean {
  let size = 0
  try { size = statSync(file).size } catch { return false }
  if (size <= KEPT_FILE_HARD_MAX) return false
  try { renameSync(file, `${join(STORE_DIR, name)}.overflow`) } catch { return false }
  logger.warn({ file: name, size }, 'gromzo: a kept owner-alert file is over the hard cap; set aside unread as .overflow')
  const now = Date.now()
  if (now - (lastOverflowSignalAt.get(name) ?? 0) >= OVERFLOW_SIGNAL_MS) {
    lastOverflowSignalAt.set(name, now)
    let lang: 'hu' | 'en' = 'hu'
    try { lang = relayLang() } catch { /* the default */ }
    relayOwnerViaMainAgent(lang === 'en'
      ? `A file of waiting alerts (${name}) grew over 1 MiB, so the alerts in it were not forwarded; the file is set aside as ${name}.overflow.`
      : `Egy várakozó riasztásokat tartalmazó fájl (${name}) 1 MiB-nál nagyobb lett, ezért a benne lévő riasztásokat nem továbbítottam; a fájlt ${name}.overflow néven félretettem.`)
  }
  return true
}

/** Takes one kept file for the flush: a `.flushing` file left by a crash (or holding the rest of a capped read) goes
 *  first and is never overwritten. An oversized file is set aside instead (setAsideOversized). */
function takeKept(name: string): string | null {
  const p = join(STORE_DIR, name)
  const taken = `${p}.flushing`
  if (existsSync(taken)) return setAsideOversized(name, taken) ? null : taken
  if (!existsSync(p)) return null
  if (setAsideOversized(name, p)) return null
  try { renameSync(p, taken); return taken } catch { return null }
}

interface KeptRead { items: { raw: string; line: GromzoPendingLine }[]; rest: string[] }
function readKeptBounded(file: string): KeptRead | null {
  let all: string[]
  try { all = readFileSync(file, 'utf-8').split('\n').filter(Boolean) } catch (err) {
    // Samu 46706 (1): an unreadable taken file is never overwritten, so its alerts stop for good: say so, by name.
    logger.warn({ err, file: file.split('/').pop() }, 'gromzo: a kept alert file could not be read; its alerts stay in it and are not relayed')
    return null
  }
  const items: KeptRead['items'] = []
  let bytes = 0
  let skipped = 0
  let i = 0
  for (; i < all.length && items.length < FLUSH_READ_LINES; i++) {
    const size = Buffer.byteLength(all[i]) + 1
    if (size > FLUSH_READ_BYTES) { skipped++; continue }
    if (bytes + size > FLUSH_READ_BYTES) break
    bytes += size
    const line = parsePendingLine(all[i])
    if (!line) { skipped++; continue }
    items.push({ raw: all[i], line: { ...line, text: line.text.slice(0, GROMZO_PENDING_TEXT_MAX) } })
  }
  if (skipped > 0) logger.warn({ file: file.split('/').pop(), skipped }, 'gromzo: kept lines dropped on read (not a line, or over the byte cap)')
  return { items, rest: all.slice(i) }
}

/** Done with a taken file: renamed `.done` when nothing is left, otherwise the rest stays in it for the next sweep. */
function finishKept(file: string, rest: string[]): void {
  try {
    if (rest.length === 0) renameSync(file, `${file}.done`)
    else writeFileSync(file, rest.join('\n') + '\n', { mode: 0o600 })
  } catch { /* best-effort: the file stays as it was and goes again */ }
}

/** Hands the kept alerts to the main agent once it is live; returns how many it carried. NOTIFYGROMZOFOLLOW1218 (PR-B):
 *  - the node file (the dashboard's and other node processes' kept alerts, and the outbox's): ONE owner-alert message,
 *    every item labelled as stored and closed by marks with this flush's nonce (frameStoredItems);
 *  - the scripts' file (notify.sh with no agent): one notify-script message per line, neutralized; a line the sink
 *    refuses (the pair budget) stops the run, and it and the rest stay for the next sweep.
 *  A `.flushing` file left by a crash goes first and is never overwritten; a relay that fails keeps it (Dani 73601). */
export function flushGromzoPendingOwnerAlerts(): number {
  const sink = ownerRelaySink
  if (!sink || pendingCheck()) return 0
  let lang: 'hu' | 'en' = 'hu'
  try { lang = relayLang() } catch { /* the default */ }
  let carried = 0
  // NOTIFYOWNMEMQ1219 (Dani 46709 2): the dashboard's own held alerts first, each on the in-process path (no label, no
  // encoding) as its own row; one leaves the queue only after its row is written, and a refusal keeps it and the rest.
  while (ownPendingAlerts.length > 0) {
    let ok = false
    try { ok = sink(OWNER_ALERT_SENDER_ID, inProcessAlertText(ownPendingAlerts[0].text)) } catch (err) {
      logger.warn({ err }, 'gromzo owner relay could not be queued')
    }
    if (!ok) {
      logger.warn({ waiting: ownPendingAlerts.length }, 'gromzo: the dashboard\'s own held alerts could not be relayed; they stay in memory for the next sweep')
      break
    }
    ownPendingAlerts.shift()
    carried++
  }
  const nodeFile = takeKept(GROMZO_PENDING_ALERTS_FILE)
  const node = nodeFile ? readKeptBounded(nodeFile) : null
  if (nodeFile && node) {
    let ok = true
    if (node.items.length > 0) {
      try {
        ok = sink(OWNER_ALERT_SENDER_ID, frameStoredItems(node.items.map((it) => it.line.text), newOwnerAlertNonce(), lang))
      } catch (err) {
        logger.warn({ err }, 'gromzo owner relay could not be queued')
        ok = false
      }
    }
    if (ok) { carried += node.items.length; finishKept(nodeFile, node.rest) }
    else logger.warn({ kept: node.items.length }, 'gromzo: the kept alerts could not be relayed; they stay for the next sweep')
  }
  const scriptFile = takeKept(GROMZO_SCRIPT_PENDING_FILE)
  const script = scriptFile ? readKeptBounded(scriptFile) : null
  if (scriptFile && script) {
    let sent = 0
    for (const it of script.items) {
      let ok = false
      try { ok = sink(NOTIFY_SCRIPT_SENDER_ID, neutralizeStoredText(it.line.text)) } catch (err) {
        logger.warn({ err }, 'gromzo script line could not be queued')
      }
      if (!ok) break
      sent++
    }
    if (sent < script.items.length) logger.warn({ waiting: script.items.length - sent }, 'gromzo: script lines held (pair budget or a failed write); they stay for the next sweep')
    carried += sent
    finishKept(scriptFile, [...script.items.slice(sent).map((it) => it.raw), ...script.rest])
  }
  if (carried > 0) logger.info({ delivered: carried }, 'gromzo: the alerts kept while pending went to the main agent')
  return carried
}

// OWNERALERTRULE1218 (Marveen 103764): a relayed alert never asks the owner for a code, a password or a sign-in through
// a link; the main agent flags such a line instead of forwarding it. The same rule stands in the main persona templates.
// NOTIFYGROMZOFOLLOW1218 (PR-B): the sentences live in owner-alert-frame.ts and stand OUTSIDE the untrusted block now
// (the delivery prefix of an 'owner-alert' row); re-exported here for the callers that read them from this module.
export { OWNER_ALERT_RULE_EN, OWNER_ALERT_RULE_HU }

/** `stored`: the text came from a file (the outbox): it is kept for the flush, never relayed as the dashboard's own.
 *  `keep` false (OwnerSendOptions): while the channel is down the own alert is not kept at all; the caller tries again.
 *  `toFile` (SLACKNOTIFYON1228): keep it in the pending file now, whatever the channel says.
 *  `onKept`: called when the text was kept to go out later; the return value does not tell that from sent. */
function relayOwnerViaMainAgent(text: string, meta?: AlertMeta, stored = false, keep = true, toFile = false, onKept?: () => void): boolean {
  let pending = false
  try { pending = pendingCheck() } catch { pending = false }
  if (pending && !stored && !keep) {
    logAlertDelivery(meta, 'owner', 'skipped')
    // Dani 46748: a caller that retries every tick must not raise this line every tick; once per window.
    const now = Date.now()
    if (now - lastNotKeptSignalAt >= GROMZO_WAITING_SIGNAL_MS) {
      lastNotKeptSignalAt = now
      logger.error({ kind: meta?.kind ?? null }, 'Ertesites NEM ment ki: a fo ugynok Gromzo-csatornaja nem el; nem tartottam meg, a hivo a kovetkezo probalkozasaval kuldi, amikor a csatorna el')
    }
    return false
  }
  if (pending || stored || toFile) {
    // NOTIFYOWNMEMQ1219: the dashboard's own alert (this process holds the relay sink) waits in memory; a stored text
    // (the outbox), and any alert of a process that is not the dashboard (no sink: only the dashboard flushes), go to
    // the pending file as before.
    const inMemory = !stored && !toFile && ownerRelaySink !== null
    const kept = inMemory ? keepOwnAlertInMemory(text) : queueGromzoOwnerAlert(text, stored ? 'outbox' : undefined)
    logAlertDelivery(meta, 'owner', kept ? 'queued' : 'failed')
    if (kept) onKept?.()
    // SLACKNOTIFYGROMZO1218 (Samu 103584): kept is not delivered, so an error line that says so, not a warning.
    if (kept && pending) {
      logger.error(inMemory
        ? 'Ertesites NEM ment ki, var: a fo ugynok Gromzo-csatornaja nem el (gromzo-pending, vagy a plugin nem latszik elonek); a dashboard memoriajaban var (ujrainditaskor elvesz), es akkor megy ki, amikor a csatorna el'
        : 'Ertesites NEM ment ki, var: a fo ugynok Gromzo-csatornaja nem el (gromzo-pending, vagy a plugin nem latszik elonek); a pending-fajlban var, es akkor megy ki, amikor a csatorna el')
    }
    return kept
  }
  if (!ownerRelaySink) {
    logAlertDelivery(meta, 'owner', 'skipped')
    logger.warn('Channel ertesites kihagyva: gromzo telepites, es ebben a folyamatban nincs fo-ugynok tovabbito')
    return false
  }
  try {
    // NOTIFYGROMZOFOLLOW1218 (PR-B): the row holds only the alert; the instruction and the rule are the delivery
    // prefix's, outside the block (agent-message-wrap.ts, 'owner-alert').
    const ok = ownerRelaySink(OWNER_ALERT_SENDER_ID, inProcessAlertText(text))
    logAlertDelivery(meta, 'owner', ok ? 'relayed' : 'failed')
    return ok
  } catch (err) {
    logger.warn({ err }, 'gromzo owner relay could not be queued')
    logAlertDelivery(meta, 'owner', 'failed')
    return false
  }
}

export function setOwnerChatMissingSink(sink: OwnerChatMissingSink | null): void {
  ownerChatMissingSink = sink
  lastOwnerChatMissingSignalAt = 0
}

function signalOwnerChatMissing(text: string, reason: string): void {
  const now = Date.now()
  if (!ownerChatMissingSink || now - lastOwnerChatMissingSignalAt < OWNER_CHAT_MISSING_SIGNAL_MS) return
  lastOwnerChatMissingSignalAt = now
  const preview = text.length > 200 ? `${text.slice(0, 200)} [... +${text.length - 200} karakter]` : text
  try {
    ownerChatMissingSink(
      `[notify-undelivered] Egy riasztás nem ment ki: a tulajdonosi chat nem oldható fel (${reason}). ` +
      'Óránként legfeljebb egy ilyen jelzés jön, a többi csak a naplóba kerül. ' +
      `A kihagyott riasztás eleje: ${preview}`,
    )
  } catch (err) {
    logger.warn({ err }, 'owner-chat-missing signal could not be delivered')
  }
}

// Owner-facing content (heartbeat digest, security events): always the owner
// chat, never rerouted by ALERT_CHAT_ID.
export async function notifyOwner(text: string, meta?: AlertMeta, opts?: OwnerSendOptions): Promise<boolean> {
  const keep = opts?.keepWhenDown !== false
  return deliverWithSlack('owner', text, () => telegramOwner(text, meta, keep), undefined,
    keep ? undefined : (t, route) => gromzoOwnerRelay(t, route, false, false), meta)
}

/** `sent`: a channel took it. `queued`: it is kept and goes out when the Gromzo channel lives. `none`: neither. */
export type OwnerNoticeOutcome = 'sent' | 'queued' | 'none'

/** notifyOwner on the same routes, for a caller that must not call a kept notice sent (notifyOwner's true is both). */
export async function notifyOwnerOutcome(text: string): Promise<OwnerNoticeOutcome> {
  let kept = false
  let slack = false
  const onKept = () => { kept = true }
  const taken = await deliverWithSlack('owner', text, () => telegramOwner(text, undefined, true, onKept), undefined,
    (t, route) => gromzoOwnerRelay(t, route, false, true, onKept), undefined, () => { slack = true })
  if (!taken) return 'none'
  return kept && !slack ? 'queued' : 'sent'
}

/** NOTIFYOWNMEMQ1219 (Dani 46748, the 4th way): `keepWhenDown: false` = a caller that tries again by itself (the quota
 *  notice, every tick, recording a window only when delivered) asks that nothing be kept while the main agent's Gromzo
 *  channel is down: the send reports false, and the next try goes out on the in-process path once the channel lives. */
export interface OwnerSendOptions {
  keepWhenDown?: boolean
}

async function telegramOwner(text: string, meta?: AlertMeta, keep = true, onKept?: () => void): Promise<boolean> {
  // GROMZONOPROVIDER1108: a gromzo install has no bot token and no owner chat id: the owner lives in the Gromzo app,
  // reached through the MAIN agent (its Gromzo channel has the owner DM). The alert goes to the main agent's inbox
  // with a relay instruction; without a registered sink (a process that never opens the database) the log line is it.
  if (CHANNEL_PROVIDER === 'gromzo') return relayOwnerViaMainAgent(text, meta, false, keep, false, onKept)
  // CHATID0 -- resolveAlertDeliveryChat (resolveAlertOwnerChat with the owner's OWNER_ALERT_CHAT_ID in front,
  // ISSUE2556X), not a truthiness test on the raw .env
  // value. The installer writes ALLOWED_CHAT_ID=0 as its placeholder, and "0"
  // is neither empty nor falsy, so a plain truthiness/normalizeChatId-only
  // guard used to PASS on exactly the installs that had no owner chat: the
  // send went out with chat_id=0, the Bot API answered 400, and the two
  // nested catches below discarded it. Result on such an install: every alert
  // in the fleet is silently dropped, and the "kihagyva" warning that exists
  // to say so never fired.
  //
  // The access.json fallback here is the ALERT rule, not the digest one: only
  // a single paired DM entry counts as the owner, never a group or channel,
  // and with several entries the alert is not sent (a guess would reach a
  // stranger). The reason is logged, so a skipped alert is visible.
  const owner = resolveAlertDeliveryChat(undefined, CHANNEL_CHAT_ID, CHANNEL_PROVIDER)
  // The skipped send gets its delivery line here, ahead of the branch below,
  // which stays as it is (card 3ed09d25 extends that branch).
  if (!CHANNEL_TOKEN || !owner.chatId) logAlertDelivery(meta, 'owner', 'skipped')
  if (!CHANNEL_TOKEN || !owner.chatId) {
    const reason = !CHANNEL_TOKEN ? 'nincs token' : `nincs tulajdonos-chat (${owner.reason})`
    logger.warn(`Channel ertesites kihagyva: ${reason}`)
    // No token means no channel on this install: the log line is enough. A token
    // with no owner chat is the 2026-09-16 shape, and that one must reach someone.
    if (CHANNEL_TOKEN) signalOwnerChatMissing(text, owner.reason ?? 'ismeretlen ok')
    return false
  }
  const sent = (await sendToChat(owner.chatId, text, 'owner', { meta, recipient: 'owner' })).sent
  await copyAlertToCc(owner.chatId, text, meta)
  return sent
}

/**
 * OWNERCC1204: the same alert to the owner's named second readers, after the primary send.
 *
 * Order and independence are the whole point. The primary send happens FIRST and its result is what
 * telegramOwner returns, so a copy that fails -- a blocked bot, a deleted chat, an id that passed the
 * shape check but names nothing -- can never turn a delivered alert into a failed one, and can never
 * stop the next copy either. The primary chat is filtered out, so naming it in both settings sends
 * one message, not two.
 *
 * ONLY this path copies. sendOwnerPrivate is deliberately not touched (it is private by name and by
 * purpose), and neither are the approval request, the daily log or the welcome messages.
 */
async function copyAlertToCc(primaryChatId: string, text: string, meta?: AlertMeta): Promise<void> {
  for (const chatId of ownerAlertCcChatIds(CHANNEL_PROVIDER)) {
    if (chatId === primaryChatId) continue
    try {
      await sendToChat(chatId, text, 'owner', { meta, recipient: 'owner' })
    } catch (err) {
      logger.warn({ err, chatId }, 'owner alert copy could not be delivered; the primary send is unaffected')
    }
  }
}

// PR1655 review, ask 2: this used to return void and swallow every provider
// exception, so a caller could not tell a delivered notification from a dead
// one. It reports now; every existing caller ignores the value, so nothing
// else changes shape.
// NOTIFYSENDLOG930 -- every send leaves one line in the channel log: the
// outcome, the HTTP status of the answer and the id the Bot API gave the new
// message. Before this, the catches below swallowed every outcome, so neither
// a delivered nor a lost alert could be told from store/dashboard.log. The
// line names the target by its role, never the raw chat id, and carries no
// token and no text: a Bot API error description can quote the text it
// rejected, so on failure only the status is kept.
type SendTarget = 'owner' | 'alert'

/** The HTTP status in a provider send error ("Telegram API 403: ...",
 *  "Discord API 404: ...", "Slack API HTTP 500"), or null when the send never
 *  got an HTTP answer (timeout, network) or the answer carried no code. */
function sendErrorStatus(err: unknown): number | null {
  const m = /(?:Telegram API|Discord API|Slack API HTTP) (\d{3})\b/.exec(err instanceof Error ? err.message : String(err))
  return m ? Number(m[1]) : null
}

// `alert` is set by the alert paths only (notifyChannel, notifyOwner): they get
// the delivery line. sendOwnerMessage leaves it out, since its caller logs the
// result itself and an approval message is no alert to count.
async function sendToChat(chatId: string, text: string, target: SendTarget, alert?: { meta?: AlertMeta; recipient: AlertRecipient }): Promise<ChannelSendResult> {
  if (!CHANNEL_TOKEN) {
    logger.warn('Channel ertesites kihagyva: nincs token')
    if (alert) logAlertDelivery(alert.meta, alert.recipient, 'skipped')
    return { sent: false, reason: 'no-token' }
  }

  // Marked here at the funnel, NOT at call sites -- a new caller must not be
  // able to leak an unmarked message from a test run.
  const outbound = markIfTestRun(text)
  const provider = getProvider(CHANNEL_PROVIDER)
  const formatted = provider.formatMessage(outbound)
  const chunks = provider.splitMessage(formatted)

  let delivered = 0
  let lastError: unknown
  const parseMode = CHANNEL_PROVIDER === 'telegram' ? 'HTML' : undefined
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    const where = { provider: CHANNEL_PROVIDER, target, chunk: i + 1, chunks: chunks.length }
    try {
      const receipt = await provider.sendMessage(CHANNEL_TOKEN, chatId, chunk, parseMode)
      delivered++
      logger.info({ ...where, status: receipt?.status ?? null, messageId: receipt?.messageId ?? null }, 'Channel ertesites elkuldve')
    } catch (err) {
      lastError = err
      const firstStatus = sendErrorStatus(err)
      // #1878 (9): the fallback is THIS chunk without formatting. It used to be
      // outbound.slice(0, 4096), so a failure on chunk N sent the start of the
      // whole message again and chunk N was never delivered.
      try {
        const receipt = await provider.sendMessage(CHANNEL_TOKEN, chatId, parseMode === 'HTML' ? telegramHtmlToPlain(chunk) : chunk)
        delivered++
        logger.info(
          { ...where, status: receipt?.status ?? null, messageId: receipt?.messageId ?? null, plainTextRetry: true, firstStatus },
          'Channel ertesites elkuldve',
        )
      } catch (err2) {
        lastError = err2
        // Last resort failed too: say so -- the role, the chunk index and the
        // statuses only, never the text or the Bot API's error words.
        logger.warn({ ...where, firstStatus, retryStatus: sendErrorStatus(err2) }, 'Channel ertesites SIKERTELEN')
      }
    }
  }
  const failedChunks = chunks.length - delivered
  const outcome: AlertOutcome = failedChunks === 0 ? 'sent' : delivered > 0 ? 'partial' : 'failed'
  if (alert) logAlertDelivery(alert.meta, alert.recipient, outcome, chunks.length, failedChunks)
  if (delivered === 0) {
    // With one chunk the SIKERTELEN line above already says everything; the
    // summary is for a multi-chunk send. Status only, like the chunk line.
    if (chunks.length > 1) {
      logger.warn({ provider: CHANNEL_PROVIDER, target, chunks: chunks.length, status: sendErrorStatus(lastError) }, 'channel send failed on every chunk')
    }
    return { sent: false, reason: 'send-failed' }
  }
  if (delivered < chunks.length) {
    logger.warn({ provider: CHANNEL_PROVIDER, target, delivered, chunks: chunks.length, status: sendErrorStatus(lastError) },
      'channel send only partially delivered')
    return { sent: false, reason: 'partial' }
  }
  return { sent: true }
}

// Card 68cb6715: every alert send leaves one line -- sent, partly sent, failed
// or skipped -- so "which alerts did the owner get last night" is measurable
// afterwards (2026-09-26: about 30 evening alerts reported, none of them in the
// log). Who and which case come from the caller's meta when it gives one; the
// recipient is a role, never a chat id, and the text never enters the line.
// It is a record, so it is info whatever the outcome: every outcome other than
// 'sent' already has its own warn line on its path (skipped, failed, partial),
// and a second warn for the same send would only double the noise.
function logAlertDelivery(
  meta: AlertMeta | undefined,
  recipient: AlertRecipient,
  outcome: AlertOutcome,
  chunks = 0,
  failedChunks = 0,
): void {
  logger.info({ agent: meta?.agent ?? null, kind: meta?.kind ?? null, recipient, outcome, chunks, failedChunks }, 'alert delivery')
}

// The plain-text form of a chunk formatForTelegram produced: its own tags
// dropped (only those, so a literal "<5 perc>" in the text survives) and the
// three entities its escapeHtml writes turned back into characters.
export function telegramHtmlToPlain(html: string): string {
  return html
    .replace(/<\/?(?:b|i|s|code|pre)>|<code class="language-[^"]*">|<a href="[^"]*">|<\/a>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

// Backward-compatible alias
export const notifyTelegram = notifyChannel

// Security-event notification (break-glass password reset, security:reset, 2FA off, extra hooks, bridge ports).
// NOTIFYNOTARGETSILENT1218 (Marveen 103972): it takes notifyOwner's route on every install. It used to return
// early, without a log line, when there was neither a Telegram owner chat nor a Slack target: a Gromzo install
// (no token, the owner reached through the main agent) lost every security event in silence. notifyOwner relays
// it there, and where no route exists its own skip line is the trace (the line names no text). The recovery
// action never waits on the result: a failure is swallowed below.
export async function notifySecurityEvent(text: string): Promise<void> {
  try {
    await notifyOwner(text)
  } catch {
    /* never let a notification failure break the recovery action itself */
  }
}

/** The targets sendOwnerPrivate tries, and ownerPrivateRoute reads without sending: one computation for both. */
async function privateTargets(setting: SettingFn) {
  const configured = (await slackTargetFor('owner', setting)).trim().replace(/^#/, '')
  const slackFirst = !!configured
  // A D... id is a one-to-one DM channel (the owner's notification DM on most installs): posted to directly. Opening
  // the DM by user id instead needs conversations.open (im:write), which a bot may lack (measured on this host:
  // missing_scope). Any other target (a channel name or C/G id) is never used: the DM by user id is.
  const slackTarget = /^D[A-Z0-9]{6,}$/.test(configured) ? configured : 'dm'
  const noTelegramAfterSlack = slackFirst && setting('NOTIFY_TELEGRAM_FALLBACK') === '0'
  const telegramOn = CHANNEL_PROVIDER === 'telegram' && !!CHANNEL_TOKEN
  const owner = resolveAlertDeliveryChat(undefined, CHANNEL_CHAT_ID, CHANNEL_PROVIDER)
  const telegramChat = telegramOn && owner.chatId && /^[1-9]\d*$/.test(owner.chatId) ? owner.chatId : ''
  return { slackFirst, slackTarget, noTelegramAfterSlack, telegramOn, owner, telegramChat }
}

/** Why there is no private chat for the reset code (PWRESETPATH1205); never a chat id. */
export type ResetPathReason = 'several_private_chats' | 'no_private_chat' | 'group_chat' | 'no_channel'
export type OwnerPrivateRoute = { ok: true; via: 'slack' | 'telegram' } | { ok: false; reason: ResetPathReason }

/**
 * PWRESETPATH1205 (customer case JUDITBRIDGEPW1205): where sendOwnerPrivate would send the password reset code, or why
 * it has nowhere to, computed WITHOUT sending anything: the same targets in the same order. It cannot see what only a
 * send shows (a Slack API error, a D... channel someone else writes in), so `ok` means "a private chat is set up", not
 * "the code will arrive". The reason comes from the owner-chat resolver: the installer's "0" placeholder with two or
 * more people paired in a private chat (it refuses to guess), no private pairing at all (groups only, or nobody), a
 * group named as the owner's chat (a negative id), or no channel the code may use.
 */
export async function ownerPrivateRoute(deps: { slackReady?: (target: string, ownerUserId: string) => boolean } = {}): Promise<OwnerPrivateRoute> {
  let setting: SettingFn
  try { setting = await loadSetting() } catch { return { ok: false, reason: 'no_channel' } }
  const { slackFirst, slackTarget, noTelegramAfterSlack, telegramOn, owner, telegramChat } = await privateTargets(setting)
  let slackReady = false
  try {
    const ready = deps.slackReady ?? (await import('./slack-notify.js')).slackSendReady
    slackReady = ready(slackTarget, setting('SLACK_OWNER_USER_ID'))
  } catch { /* no Slack module: no Slack route */ }
  const telegramUsable = !!telegramChat && !noTelegramAfterSlack
  if (slackFirst && slackReady) return { ok: true, via: 'slack' }
  if (telegramUsable) return { ok: true, via: 'telegram' }
  if (slackReady) return { ok: true, via: 'slack' }
  if (!telegramOn || noTelegramAfterSlack) return { ok: false, reason: 'no_channel' }
  if (owner.chatId?.startsWith('-')) return { ok: false, reason: 'group_chat' }
  const why = owner.chatId === null ? owner.reason : ''
  // The resolver's own wording (owner-chat.ts soleDmOwner); owner-reset-path.test.ts runs its real output through here.
  if (/ \d+ DM entries, refusing to guess/.test(why)) return { ok: false, reason: 'several_private_chats' }
  if (/no DM entry|no readable access\.json/.test(why)) return { ok: false, reason: 'no_private_chat' }
  return { ok: false, reason: 'no_channel' }
}

/**
 * DASHUSERGATE1123: a message that carries a secret meant for the owner alone (the password reset code). Unlike
 * notifyOwner it goes ONLY to a private one-to-one chat with the owner and has no other way out:
 *   - Slack: the owner's DM only: NOTIFY_SLACK_TARGET when it is a DM channel id (D...), else the DM opened by the
 *     owner's user id ('dm'); a channel target is never used;
 *   - Telegram: only the resolved owner chat, and only a private one (a positive chat id; groups are negative);
 *   - never the Gromzo relay (it hands the text to the main agent's inbox) and never the "undelivered" signal (it
 *     quotes the text to an agent sink).
 * The order follows the owner's choice: Slack first when NOTIFY_SLACK_TARGET is set, else Telegram; the other is the
 * fallback, unless NOTIFY_TELEGRAM_FALLBACK=0 keeps Telegram out after Slack. Never throws, never logs the text.
 */
export async function sendOwnerPrivate(
  text: string,
  deps: {
    send?: typeof SendSlack
    telegram?: (chatId: string, text: string) => Promise<boolean>
    verdict?: (channel: string, owner: string | null) => Promise<'ok' | 'foreign' | 'unknown'>
    drift?: (current: string) => Promise<boolean>
  } = {},
): Promise<{ sent: true; via: 'slack' | 'telegram' } | { sent: false; reason: 'no_private_channel' | 'failed' }> {
  let setting: SettingFn
  try { setting = await loadSetting() } catch { return { sent: false, reason: 'failed' } }
  const { slackFirst, slackTarget, noTelegramAfterSlack, telegramChat } = await privateTargets(setting)
  let tried = false
  const viaSlack = async (): Promise<boolean> => {
    try {
      const sn = await import('./slack-notify.js')
      const send = deps.send ?? sn.sendSlackNotification
      if (slackTarget !== 'dm') {
        // The same two checks as the owner's approval DM (sendOwnerSlack): a target changed around the settings route
        // is announced first, and a D... channel someone other than the owner writes in is never used for the code.
        await (deps.drift ?? noticeTargetDrift)(slackTarget)
        const owner = sn.resolveOwnerUserId(setting('SLACK_OWNER_USER_ID'), (() => {
          try { const f = `${sn.mainSlackStateDir()}/access.json`; return existsSync(f) ? readFileSync(f, 'utf-8') : null } catch { return null }
        })())
        if ((await (deps.verdict ?? sn.ownerDmVerdict)(slackTarget, owner)) === 'foreign') {
          tried = true
          logger.error({ channel: slackTarget }, 'owner private message NOT sent: someone other than the owner writes in that Slack DM (NOTIFY_SLACK_TARGET)')
          return false
        }
      }
      const r = await send(slackTarget, markIfTestRun(text), { ownerUserId: setting('SLACK_OWNER_USER_ID'), raw: true })
      if (r.ok) return true
      // no_slack_token / unresolved_target: Slack is not set up for a DM here, which is not a failed try.
      if (!/^(no_slack_token|unresolved_target)/.test(r.error ?? '')) tried = true
      logger.warn({ error: r.error }, 'owner private message: Slack DM not sent')
      return false
    } catch (err) {
      tried = true
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'owner private message: Slack DM threw')
      return false
    }
  }
  const viaTelegram = async (): Promise<boolean> => {
    if (!telegramChat) return false
    tried = true
    try {
      if (deps.telegram) return await deps.telegram(telegramChat, text)
      return (await sendToChat(telegramChat, text, 'owner', { recipient: 'owner' })).sent
    } catch {
      return false
    }
  }
  if (slackFirst) {
    if (await viaSlack()) return { sent: true, via: 'slack' }
    if (!noTelegramAfterSlack && (await viaTelegram())) return { sent: true, via: 'telegram' }
  } else {
    if (await viaTelegram()) return { sent: true, via: 'telegram' }
    if (await viaSlack()) return { sent: true, via: 'slack' }
  }
  return { sent: false, reason: tried ? 'failed' : 'no_private_channel' }
}

/**
 * APPROVALSLACK1030 (Samu 66026): NOTIFY_SLACK_TARGET names where the owner's approval requests go (a raw D id is
 * posted to directly). When it changes, the OLD target is told, so a change made around the gate (a text brake) is
 * still seen where the owner was reading. Never throws; logged either way. Exported for tests.
 */
export async function announceSlackTargetChange(oldTarget: string, newTarget: string, opts: { send?: typeof SendSlack; now?: Date; lang?: 'hu' | 'en' } = {}): Promise<{ sent: boolean; reason?: string }> {
  const before = oldTarget.trim()
  const after = newTarget.trim()
  if (!before) return { sent: false, reason: 'no_old_target' }
  if (before === after) return { sent: false, reason: 'unchanged' }
  try {
    // APPROVALTAGEN1108: in the install's approval-text language (the explicit AGENT_TEXT_LANG).
    const { OWNER_TEXT, formatMoment } = await import('./web/approval-texts.js')
    const lang = opts.lang ?? (await import('./web/agent-text-lang.js')).approvalTextLang()
    const text = OWNER_TEXT[lang].targetChanged(before, after, formatMoment(opts.now ?? new Date(), lang))
    const send = opts.send ?? (await import('./slack-notify.js')).sendSlackNotification
    const r = await send(before, text, { raw: true })
    if (r.ok) {
      logger.warn({ before, after }, 'owner Slack target changed: the old target was told')
      return { sent: true }
    }
    logger.warn({ before, after, error: r.error }, 'owner Slack target changed: telling the OLD target FAILED')
    return { sent: false, reason: r.error ?? 'send_failed' }
  } catch (err) {
    logger.warn({ err }, 'owner Slack target changed: telling the old target threw')
    return { sent: false, reason: 'error' }
  }
}

/** The owner Slack target last announced (Dani 66036): a store file behind the db-write-gate. */
export function announcedTargetPath(storeDir: string = STORE_DIR): string {
  return `${storeDir}/.owner-slack-target`
}

/**
 * Dani 66036: compares the owner Slack target in effect with the one last announced. On a difference the OLD target is
 * told (announceSlackTargetChange) and the new one recorded, so a change that went around the settings route is seen
 * at the next owner DM. The first sight (no record, no old value given) only records. Never throws.
 */
export async function noticeTargetDrift(
  current: string,
  opts: { fallbackOld?: string; read?: () => string | null; write?: (v: string) => void; announce?: (oldT: string, newT: string) => Promise<unknown> } = {},
): Promise<boolean> {
  const read = opts.read ?? (() => { try { const f = announcedTargetPath(); return existsSync(f) ? readFileSync(f, 'utf-8') : null } catch { return null } })
  const write = opts.write ?? ((v: string) => { try { writeFileSync(announcedTargetPath(), v, { mode: 0o600 }) } catch (err) { logger.warn({ err }, 'owner Slack target record could not be written') } })
  const announce = opts.announce ?? ((o: string, n: string) => announceSlackTargetChange(o, n))
  try {
    const stored = read()
    const now = current.trim()
    const old = (stored ?? opts.fallbackOld ?? '').trim()
    if (stored === null && !opts.fallbackOld) { write(now); return false }
    if (old === now) { if (stored === null || stored.trim() !== now) write(now); return false }
    await announce(old, now)
    write(now)
    return true
  } catch (err) {
    logger.warn({ err }, 'owner Slack target drift check failed')
    return false
  }
}

/**
 * APPROVALSLACK1030 (2), Dani 65925 / Samu 65935: the Slack id whose reaction approves changed. The OLD owner gets a DM
 * about it, so a change made around the gate (a text brake, not an OS boundary) is still seen by the person it
 * replaced. The effective ids resolve as the DM target does (the setting, else the single allowFrom entry). Never
 * throws; the result is logged either way. Exported for tests (send and readAccess are injectable).
 */
export async function announceSlackOwnerChange(
  oldSetting: string,
  newSetting: string,
  opts: { send?: typeof SendSlack; readAccess?: () => string | null; now?: Date; lang?: 'hu' | 'en' } = {},
): Promise<{ sent: boolean; reason?: string }> {
  try {
    const sn = await import('./slack-notify.js')
    const access = opts.readAccess ? opts.readAccess() : (() => {
      try {
        const f = `${sn.mainSlackStateDir()}/access.json`
        return existsSync(f) ? readFileSync(f, 'utf-8') : null
      } catch { return null }
    })()
    const before = sn.resolveOwnerUserId(oldSetting, access)
    const after = sn.resolveOwnerUserId(newSetting, access)
    if (!before) return { sent: false, reason: 'no_old_owner' }
    if (before === after) return { sent: false, reason: 'unchanged' }
    // APPROVALTAGEN1108: in the install's approval-text language (the explicit AGENT_TEXT_LANG).
    const { OWNER_TEXT, formatMoment } = await import('./web/approval-texts.js')
    const lang = opts.lang ?? (await import('./web/agent-text-lang.js')).approvalTextLang()
    const text = OWNER_TEXT[lang].ownerChanged(before, after, formatMoment(opts.now ?? new Date(), lang))
    const send = opts.send ?? sn.sendSlackNotification
    const r = await send('dm', text, { ownerUserId: before, raw: true })
    if (r.ok) {
      logger.warn({ before, after }, 'approval Slack owner changed: the old owner was told')
      return { sent: true }
    }
    logger.warn({ before, after, error: r.error }, 'approval Slack owner changed: telling the OLD owner FAILED')
    return { sent: false, reason: r.error ?? 'send_failed' }
  } catch (err) {
    logger.warn({ err }, 'approval Slack owner changed: telling the old owner threw')
    return { sent: false, reason: 'error' }
  }
}
