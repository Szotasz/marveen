import { GROMZO_KINDS, plainCardRefusal, postAgentCreateToGromzo, postApprovalToGromzo } from '../agent-create-gromzo.js'
import { openPlainCards, plainCapNote, plainCardNote, trackPlainPost } from '../plain-approval-spec.js'
import { PERMISSION_CHANGE_CATEGORY, CALENDAR_INVITE_CATEGORY, SUPERSEDED_GATE_BLOCK, verifyGateFiling, type GateFilingResult, type VerifiedPermissionChange } from '../permission-change-spec.js'
import { DATA_DELETE_CATEGORY } from '../memory-delete-spec.js'
import { SLACK_APP_SCOPES_OP } from '../slack-app-scopes.js'
import { postAgentCreateToTelegramBot, postApprovalToTelegramBot, startTelegramApprovalPoller, telegramBotApi, APPROVAL_TELEGRAM_BOT_VAULT_KEY, type TelegramApprovalDeps } from '../approval-telegram-bot.js'
import { getSecret } from '../vault.js'
import { randomUUID } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { PROJECT_ROOT, MAIN_AGENT_ID, CHANNEL_PROVIDER, CHANNEL_TOKEN, DASHBOARD_PUBLIC_URL, WEB_PORT } from '../../config.js'
import {
  consumeApproval, consumeCategoryApproval,
  CATEGORY_CONSUME_DEFAULT_WINDOW_S, CATEGORY_CONSUME_MAX_WINDOW_S,
  createApproval, getApproval, resolveApproval, listApprovals, expireTimedOutApprovals,
  createAgentMessage, pushApprovalDecision, setApprovalTelegramMessageId, decideApproval, markApprovalNotified,
  getDb, getApprovalGromzoPost, GROMZO_ONLY_APPROVAL_CATEGORIES, isPlainCardCategory,
  type Approval,
} from '../../db.js'
import { logger } from '../../logger.js'
import { readBody, readBodyOrRefuse, json } from '../http-helpers.js'
import { approvalGranteeOf, approvalNotGrantedReason, identityDenialBody } from '../auth-gate.js'
import { ownerAlertChatOverride, resolveOwnerChatId } from '../../owner-chat.js'
import { sendOwnerMessage, sendOwnerSlackDm, slackTargetFor, noticeTargetDrift } from '../../notify.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { mainBotToken, ownerDmVerdict, SLACK_CHUNK } from '../../slack-notify.js'
import { reactionRoute, reactionsOn, repliesOn, dashboardOnlyLine, postReactionPrompt, startApprovalSlackSweeper, type RouteDeps } from '../approval-slack-route.js'
import { OWNER_TEXT, formatExpiry, type ApprovalLang } from '../approval-texts.js'
import { approvalTextLang } from '../agent-text-lang.js'
import { sendTelegramMessage, parseTelegramToken } from '../telegram.js'
import { listAllAgentNames, listAgentNames, isKnownAgent, readAgentGromzo } from '../agent-config.js'
import { readMainGromzoToken } from '../main-gromzo.js'
import { mainTelegramTokens, ownerNoticeTelegramToken } from '../main-telegram-token.js'
import { teamsCardRoute, teamsCardsOn, postApprovalCard, handleTeamsCardAction, type TeamsCardDeps } from '../approval-teams-card.js'
import { sendTeamsMessage } from '../../teams-send.js'
import { readTeamsCreds, channelStateDir } from '../../channel-provider.js'
import { mayActAsOwner, OWNER_SESSION_REQUIRED, refuseOwner } from './auth.js'
import { approverScopeFor, mayApprove } from '../approver-access.js'
import type { RouteContext } from './types.js'
import { fileAgentSpecRequest, AGENT_CREATE_CATEGORY, openCapRefusal } from '../agent-create-approval.js'
import { calledFromMainSession } from '../main-session-caller.js'
import { applyWithoutOwnerButton, fileScheduleChange, scheduleChangeOutcome, SCHEDULE_CHANGE_CATEGORY } from '../schedule-change-approval.js'
import { fileVoiceAction, consumeVoiceAction, voiceActionOutcome, VOICE_ACTION_CATEGORY } from '../voice-action-approval.js'
import { fileSettingChange, SETTING_CHANGE_CATEGORY } from '../setting-change-approval.js'
import { fileDriveFolderAllow, DRIVE_FOLDER_ALLOW_CATEGORY } from '../drive-folder-allow-approval.js'
import { fileSkillApprove, SKILL_APPROVE_CATEGORY } from '../skill-approve-approval.js'
import { filePlanSwitch, planSwitchConsumed, planSwitchOutcome, PLAN_SWITCH_CATEGORY } from '../plan-switch-approval.js'
import { approvePending, getPending, holdReason } from '../skill-quarantine.js'
import { serializeSkillsDir } from '../skills-dir-queue.js'
import { internalApprovalsLogOnly, mainSessionInLogMode } from '../internal-approvals.js'
import { recordAction } from '../../action-log.js'
import { readVaultAcl, isAgentReadableDecodedVaultId, claimedAgentOf } from '../vault-acl.js'

// Kanban 80d0e3c6: APPROVING is the owner's decision, so the two routes that make a row approved
// (the born-approved POST and PATCH status=approved) take an owner credential. Measured before:
// a caller with the shared token (every agent holds it) got an approved row on both routes, and
// the real email-approval-gate then let its letter through; through STANDING_CATEGORY the same
// row made every later letter to an address approval-free. The self-declared agent_id and
// resolved_by checks below stay, but they were never what stopped this.
// Who counts as the owner is the owner gate (mayActAsOwner, #2163): the owner's session, also when
// the browser sends the stored token alongside it; the bare token never, not even before the first
// dashboard login exists (OWNERGATE4-1104: every agent holds it, and could approve its own request).
// With no login yet, refuseOwner answers setup_required and says to create one.
const OWNER_ONLY = {
  ...OWNER_SESSION_REQUIRED,
  error: 'Approving needs the dashboard login (an owner session); the shared dashboard token can file, reject or time out a request, not approve one.',
}

/** The categories POST /api/approvals refuses, each with the path that files it. */
const OWN_FILING_PATH: ReadonlyMap<string, string> = new Map([
  ['second_review', 'POST /api/review-action'],
  [AGENT_CREATE_CATEGORY, 'POST /api/agent-specs'],
  [SCHEDULE_CHANGE_CATEGORY, 'POST /api/schedule-proposals'],
  [VOICE_ACTION_CATEGORY, 'POST /api/voice-actions'],
  [SETTING_CHANGE_CATEGORY, 'POST /api/setting-proposals'],
  [SKILL_APPROVE_CATEGORY, 'POST /api/skills/pending/<id>/request-approval'],
  [DRIVE_FOLDER_ALLOW_CATEGORY, 'POST /api/drive-folder-allow'],
  [PLAN_SWITCH_CATEGORY, 'POST /api/plan-switch-requests'],
])

/** GROMZOPERMCHG1217: what the requester reads when its category has no Gromzo card (Hungarian: the agents read it). */
export const NO_GROMZO_CARD_NOTE = 'A kérés beérkezett, de a gazda Gromzo-appjában NEM jelenik meg: ennek a kategóriának nincs Gromzo-kártyája. Ne várj Gromzo-döntésre; ha sürgős, szólj a fő ügynöknek.'
/** The same for a data_delete filed here (slice 2): only a memory delete, filed by its own route, has a card. */
export const DATA_DELETE_NO_CARD_NOTE = 'A kérés beérkezett, de a gazda Gromzo-appjában NEM jelenik meg: az itt beadott törlési kérésnek nincs Gromzo-kártyája. Ne várj Gromzo-döntésre: a fő ügynök kérdezze meg a gazdát. Emlék törlését ne itt kérd, hanem így: DELETE /api/memories/<id>.'

const AUTONOMY_CONFIG_PATH = join(PROJECT_ROOT, 'store', 'autonomy-config.json')

// APPROVALVAK821: a pending approval with timeout_at NULL can never reach the
// 'timeout' status -- the sweeper's WHERE clause skips it forever, so an
// unanswered request leaves the asking agent polling into eternity. No
// category carried timeout_minutes in any real install, which made the state
// STRUCTURALLY unreachable. Every request therefore gets a timeout: the
// caller's explicit timeout_seconds wins, then the category's
// timeout_minutes, then this default.
export const DEFAULT_TIMEOUT_MINUTES = 1440
// Cap: a timeout past a week is indistinguishable from the old "never".
export const MAX_TIMEOUT_SECONDS = 7 * 24 * 3600

function readCategoryTimeoutMinutes(category: string): number | null {
  try {
    if (!existsSync(AUTONOMY_CONFIG_PATH)) return null
    const config = JSON.parse(readFileSync(AUTONOMY_CONFIG_PATH, 'utf-8')) as {
      categories: { key: string; timeout_minutes?: number | null }[]
    }
    const cat = config.categories.find(c => c.key === category)
    if (!cat || cat.timeout_minutes == null) return null
    return cat.timeout_minutes
  } catch {
    return null
  }
}

/** GDECSTALECORE1218 (the owner's decision): a permission_change request lives 24 hours, whatever the requester sends. */
export const PERMISSION_CHANGE_TIMEOUT_S = 24 * 3600
/** GDECSTALECORE1218 (Samu 45733 5): the open permission_change requests, per requester and in all (agent_create's). */
export const PERMISSION_CHANGE_MAX_OPEN_PER_REQUESTER = 3
export const PERMISSION_CHANGE_MAX_OPEN = 20

/** GSHAREDFOLDERGATE1219 (Samu 105586 S3): the largest POST /api/approvals body of a gate-shaped request (the 32 KiB
 *  payload, \uXXXX-escaped, with its description). Only for those: any other request keeps readBody's limit. */
export const GATE_REQUEST_MAX_BODY = 256 * 1024
export { SUPERSEDED_GATE_BLOCK }

/** GSHAREDFOLDERGATE1219: a request the sharing gate's renderer checks at filing: permission_change or calendar_invite,
 *  with a non-empty payload that is not the Slack app scopes form (slack-app-scopes.ts, also permission_change, its own
 *  anchor). A request without a payload keeps today's path (Marveen 105560 D1(a), GPERMNOPAYLOAD1220). Anything else with
 *  a payload (not JSON, not an object) is gate-shaped too: the gate then refuses it with its own code. */
export function isGateShapedRequest(category: string, payload: unknown): payload is string {
  const c = category.trim()
  if ((c !== PERMISSION_CHANGE_CATEGORY && c !== CALENDAR_INVITE_CATEGORY) || typeof payload !== 'string' || payload === '') return false
  try {
    const p: unknown = JSON.parse(payload)
    return !(c === PERMISSION_CHANGE_CATEGORY && p !== null && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).op === SLACK_APP_SCOPES_OP)
  } catch {
    return true
  }
}

/** GDECSTALECORE1218: the requester's open permission_change request for the same call (reused), or the cap's
 *  refusal. One read; the filing runs it before the gate render (Samu 105586: a capped requester spends no python start)
 *  and again inside its transaction. [except]: a request this filing closes (superseded), not counted. */
function permissionChangeOpen(agent: string, contentHash: unknown, except?: string): { reused?: Approval; capped?: ReturnType<typeof openCapRefusal> } {
  const open = (getDb().prepare(`
    SELECT id, agent_id, content_hash, timeout_at FROM approvals WHERE category = ? AND status = 'pending' AND (timeout_at IS NULL OR timeout_at > ?)
  `).all(PERMISSION_CHANGE_CATEGORY, Math.floor(Date.now() / 1000)) as Array<{ id: string; agent_id: string; content_hash: string | null; timeout_at: number | null }>)
    .filter((o) => o.id !== except)
  const same = except === undefined && typeof contentHash === 'string' ? open.find((o) => o.agent_id === agent && o.content_hash === contentHash) : undefined
  const reused = same ? getApproval(same.id) : undefined
  if (reused) return { reused }
  if (open.length >= PERMISSION_CHANGE_MAX_OPEN || open.filter((o) => o.agent_id === agent).length >= PERMISSION_CHANGE_MAX_OPEN_PER_REQUESTER) {
    return { capped: openCapRefusal(PERMISSION_CHANGE_CATEGORY, open, agent, PERMISSION_CHANGE_MAX_OPEN_PER_REQUESTER) }
  }
  return {}
}

// Pure + exported for tests. `timeoutSeconds` is the request-body value as
// received (unknown): the scaffolded agent instructions have always told
// agents to send timeout_seconds, but the old handler never read it.
// GDECSTALECORE1218 (Samu 45733 1): a permission_change request ignores it silently (no 400), so an agent on the old
// recipe keeps working. Trimmed as the stored category is (the route passes the body's value as sent).
export function computeTimeoutAt(category: string, timeoutSeconds: unknown, nowMs: number = Date.now()): number {
  const now = Math.floor(nowMs / 1000)
  if (category.trim() === PERMISSION_CHANGE_CATEGORY) return now + PERMISSION_CHANGE_TIMEOUT_S
  if (typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) {
    return now + Math.min(Math.floor(timeoutSeconds), MAX_TIMEOUT_SECONDS)
  }
  const catMinutes = readCategoryTimeoutMinutes(category)
  if (catMinutes != null && catMinutes > 0) return now + catMinutes * 60
  return now + DEFAULT_TIMEOUT_MINUTES * 60
}

// f2c5edb0: the window inside which an approved letter may still be consumed,
// counted from resolved_at. The SAME fixed value as the gate (APPROVAL_WINDOW_S
// in scripts/hooks/email-approval-gate.py; a test pins the two), so the two
// consume paths agree on when an approval has gone stale. No environment
// override on either side (ENVRELAXGATE1104): the hook cannot see the
// dashboard's launch environment, so an override here would split the two.
export const APPROVAL_WINDOW_S = 1800
export function approvalWindowSeconds(): number {
  return APPROVAL_WINDOW_S
}

// The consumer names the sending tool in the audit trail. Printable only (no
// control characters, checked by code point so the source carries no escape),
// 1-120 characters after trimming.
export function isConsumerName(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const t = v.trim()
  if (t.length < 1 || t.length > 120) return false
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i)
    if (c < 32 || c === 127) return false
  }
  return true
}

// One RFC 5322 msg-id, angle brackets included: the sender generates it BEFORE
// the send and hands the same value to its mailer, so the approval row names the
// letter that used it.
export function isMessageId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 250 && /^<[^<>\s@]+@[^<>\s@]+>$/.test(v)
}

// A category key as the autonomy config spells them (email_send, data_delete,
// external_message): lower-case ASCII letter first, then letters, digits, underscore.
export function isCategoryKey(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(v)
}

// What the acting tool names as the thing that used the approval (a plan id,
// a change-list id). Printable, 1-250 characters after trimming.
export function isConsumeRef(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const t = v.trim()
  if (t.length < 1 || t.length > 250) return false
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i)
    if (c < 32 || c === 127) return false
  }
  return true
}

// for_agent names one fleet agent. Same alphabet as sanitizeAgentIdent
// (prompt-safety.ts) and the 64-char cap of the X-Agent-Id claim, so the stored
// value is exactly what an agent token resolves to.
export function isForAgentName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)
}

// The window the acting tool asks for, in seconds. Absent = the default;
// anything else must be a whole number inside 1..cap, or the call is refused
// (400) rather than silently clamped, so a tool learns its policy is not what
// it thinks.
export function categoryWindowSeconds(v: unknown): number | null {
  if (v === undefined || v === null) return CATEGORY_CONSUME_DEFAULT_WINDOW_S
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > CATEGORY_CONSUME_MAX_WINDOW_S) return null
  return v
}

// The dashboard's Approvals page as the BROWSER reaches it (DASHBOARD_PUBLIC_URL, else this host's port), for the
// owner's message (APPROVALSLACK1030: the decision is one tap away). Exported for tests.
export function approvalsPageUrl(publicUrl: string = DASHBOARD_PUBLIC_URL, port: number = WEB_PORT): string {
  return `${publicUrl.trim().replace(/\/+$/, '') || `http://localhost:${port}`}/#approvals`
}

// Owner-facing text (Slack DM or the channel provider). Pure + exported for
// tests. Plain text (no markdown escaping concerns), proper accents: this is
// outgoing copy.
// APPROVALTAGEN1108: in [lang] (approval-texts.ts), the install's explicit AGENT_TEXT_LANG by default.
// GROMZOPERMCHG1217: with [gromzoPosted] (the request's card went out to the owner's Gromzo app) the decision line
// names the app, and the dashboard is the fallback line below it.
export function buildOwnerApprovalText(approval: Approval, lang: ApprovalLang = approvalTextLang(), gromzoPosted = false): string {
  const t = OWNER_TEXT[lang]
  return [
    `${t.requestTag} ${approval.agent_id} | ${approval.category}`,
    approval.action_description,
    `${t.expires}: ${formatExpiry(approval.timeout_at, lang)}`,
    ...(gromzoPosted
      ? [t.decideOnGromzo, t.orOnDashboard(approvalsPageUrl(), approval.id)]
      : [t.decideOnDashboard(approval.id), approvalsPageUrl()]),
  ].join('\n')
}

// The informative variant, for a row the owner already approved in the chat
// before it was filed. Pure + exported for tests. It must NOT read as a
// question -- the owner answering "mehet" a second time to a done deal is
// exactly the noise this replaces -- but it keeps the action visible in the
// owner's chat.
export function buildOwnerChatApprovedText(approval: Approval, ownerMessageId: number | string, lang: ApprovalLang = approvalTextLang()): string {
  const t = OWNER_TEXT[lang]
  return [
    `${t.chatApprovedTag} ${approval.agent_id} | ${approval.category}`,
    approval.action_description,
    t.chatApprovedBy(String(ownerMessageId)),
    t.nothingToDo,
    t.logOnDashboard(approval.id),
  ].join('\n')
}

// When the owner send is suppressed or fails AND the requester is the main
// agent, there is no in-band signal left at all: the leg-2 short-circuit
// below skips the main-agent message unconditionally. The old self-notify was
// useless but VISIBLE -- losing even that would rebuild the closed loop this
// card documents, one layer deeper (Marveen's review finding on #1026).
// The marker names the reason so the reader knows this is a degraded delivery,
// not the normal path.
// APPRSUBSILENT1229: a sub-agent's request gets the row too. The normal
// main-agent notify does not say that the owner was not reached, so such a
// request expired unseen. unreachedText below says it, in the server's own words.
// APPRREQSYSTXT1217: the fields of a from='system' approval notice. Such a row is signed and passes the agents'
// directive check, so it carries only what the server checked (system-directive.ts): the id, the agent and the
// category when they have the name and key form, the deadline. The requester's own text (action_description, and a
// category or agent of another form) stays in the approval row: the main agent reads it there, as data.
export function approvalNoticeFields(approval: Approval): string[] {
  return [
    `id=${approval.id}`,
    `agent=${isForAgentName(approval.agent_id) ? approval.agent_id : '<not an agent name>'}`,
    `category=${isCategoryKey(approval.category) ? approval.category : '<not a category key>'}`,
    `timeout_at=${approval.timeout_at ?? 'null'}`,
    `details=GET /api/approvals/${approval.id}`,
  ]
}

/** APPRSUBSILENT1229: what the main agent does with a request the owner's channel did not carry. Fixed text, never the
 *  requester's. Null for the main agent's own request (its row stays as it was), except while its Gromzo card may still
 *  go out ('timeout'): then the row says so. On an install with Gromzo the owner is not sent to the dashboard. */
function unreachedText(approval: Approval, gromzo: string | null): string | null {
  const open = gromzo === 'timeout'
  if (approval.agent_id === MAIN_AGENT_ID && !open) return null
  return [
    open
      ? 'A gazda csatornájára nem ment értesítés, a kérés Gromzo-kártyájáról pedig a várakozási időn belül nem jött visszaigazolás; a kártya még kimehet.'
      : 'A gazda NEM kapott értesítést erről a kérésről.',
    gromzoInstallDeps.gromzoSource() !== null
      ? 'Szólj neki a saját csatornádon. A dashboardra ne küldd: a kérő ügynök adja be újra a kérést, amikor a Gromzo elérhető. Ha a kérésnek nincs Gromzo-kártyája, kérdezd meg a gazdát, hogyan tovább.'
      : 'Szólj neki a saját csatornádon, hogy a kérés a dashboard Jóváhagyások oldalán vár a döntésére.',
    'Te csak szólsz neki: jóváhagyni nem tudod.',
  ].join(' ')
}

/** [gromzo]: the outcome of the request's Gromzo card, null when it has none. A card that went out is the owner's
 *  notice, so a channel that failed beside it is no miss. */
function fallbackInBand(approval: Approval, reason: string, gromzo: string | null): void {
  if (gromzo === 'posted') {
    logger.info({ approvalId: approval.id, reason }, 'approval owner notification: the Gromzo card went out, so the failed channel notice is no miss')
    return
  }
  try {
    const what = unreachedText(approval, gromzo)
    const content = [`[APPROVAL_REQUEST][OWNER_UNREACHED ${reason}]`, ...approvalNoticeFields(approval), ...(what ? [what] : [])].join(' ')
    createAgentMessage('system', MAIN_AGENT_ID, content)
  } catch (err) {
    logger.warn({ err, approvalId: approval.id }, 'approval in-band fallback failed too -- the request is only visible on the dashboard')
  }
}

// APPROVALVAK821 (a) -- the request must reach the OWNER, not only the main
// agent's inter-agent queue. Fire-and-forget on purpose: the POST response
// must not wait on the Telegram round-trip, and a failed send must not fail
// the request -- but it must be LOUD in the logs, because a silently
// undelivered approval is exactly the closed loop this fixes.
//
// With `chatApprovedMessageId` set, the row is already approved (the owner said
// yes in that chat message) and the owner gets the informative note instead of
// the question. Two things differ on that path: the note's own message id is
// NOT stamped (telegram_message_id already names the owner's approving
// message), and a failed note does NOT fall back in-band -- the only requester
// allowed on this path is the main agent, which already knows the action is
// approved; an [APPROVAL_REQUEST] marker would mislead it.
// APPROVALSLACK1030 (2): what the reaction path reads, in one place (tests replace it).
export const reactionDeps: RouteDeps = {
  setting: (key) => String(getEffectiveSettingValue(key) ?? ''),
  token: () => mainBotToken(),
  ownerTarget: async () => (await slackTargetFor('owner')) || '',
  verdict: (channel, owner) => ownerDmVerdict(channel, owner),
  drift: (current) => noticeTargetDrift(current),
  chunk: SLACK_CHUNK,
  lang: () => approvalTextLang(),
}

// APPROVALTGBOT1128: what the Telegram approval bot reads, in one place (tests replace it). The token comes from the
// vault; the main bot's tokens are read only to refuse them as the approval bot.
export const telegramApprovalDeps: TelegramApprovalDeps = {
  setting: (key) => String(getEffectiveSettingValue(key) ?? ''),
  token: () => getSecret(APPROVAL_TELEGRAM_BOT_VAULT_KEY),
  mainTokens: mainTelegramTokens,
  // Marveen 6117: every agent's own Telegram bot, the hidden workers too
  agentTokens: () => listAllAgentNames().flatMap((agent) => { const token = parseTelegramToken(agent); return token ? [{ agent, token }] : [] }),
  alert: (text) => { try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'approval bot setup alert failed') } },
  api: telegramBotApi,
}

/** EMAILTGBOT1201: the email_send post to the Telegram approval bot (a seam for the tests). */
let emailSendTelegramPoster = (approval: Approval, lang: ApprovalLang): Promise<unknown> => postApprovalToTelegramBot(approval, lang, telegramApprovalDeps)
export function _setEmailSendTelegramPosterForTest(fn: ((approval: Approval, lang: ApprovalLang) => Promise<unknown>) | null): void {
  emailSendTelegramPoster = fn ?? ((approval, lang) => postApprovalToTelegramBot(approval, lang, telegramApprovalDeps))
}

/** APPROVALTGBOT1128: the owner's clicks on the Telegram approval bot's posts, read by the server (idle while off). */
export function startApprovalTelegramPoller(): void { startTelegramApprovalPoller(telegramApprovalDeps) }

// TEAMSAPPROVECARD1118: what the Teams approval card reads, in one place (tests replace it).
export const teamsCardDeps: TeamsCardDeps = {
  setting: (key) => String(getEffectiveSettingValue(key) ?? ''),
  creds: () => (CHANNEL_PROVIDER === 'teams' && CHANNEL_TOKEN ? readTeamsCreds(CHANNEL_TOKEN) : null),
  stateDir: () => channelStateDir('teams'),
  send: sendTeamsMessage,
  alert: (text) => { void sendOwnerMessage(text) },
}

/** AGENTCREATEPR3-1119: the owner's channel ask of a filed agent_create request (a server-filed request: the text is the
 *  server's). A seam for the test that a failing delivery leaves the request pending. */
const notifyAgentCreateDefault = (approval: Approval, lang: ApprovalLang): void => {
  // AGENTCREATEPR3-1119: also on the owner's Gromzo app when mxd can take decisions (never blocks; logged when not).
  // GROMZOPERMCHG1217: the owner's notice waits for its outcome (bounded) to say where to decide.
  notifyOwner(approval, null, true, lang, startGromzoPost((a, l) => postAgentCreateToGromzo(a, l), approval, lang))
  // APPROVALTGBOT1128: also with the separate Telegram approval bot when it is switched on (never blocks; logged when not)
  void postAgentCreateToTelegramBot(approval, lang, telegramApprovalDeps)
}
let agentCreateNotifier = notifyAgentCreateDefault
/** GROMZOPERMCHG1217: the Gromzo post of an agent-filed permission_change request (a seam for the tests). The post is its
 *  own filter: only a stored call the sharing gate would accept goes out (permission-change-spec.ts). */
type GateRequestPoster = (approval: Approval, lang: ApprovalLang, filed?: VerifiedPermissionChange) => Promise<unknown>
let permissionChangeGromzoPoster: GateRequestPoster = (approval, lang, filed) => postApprovalToGromzo(approval, lang, undefined, filed)
export function _setPermissionChangeGromzoPosterForTest(fn: GateRequestPoster | null): void {
  permissionChangeGromzoPoster = fn ?? ((approval, lang, filed) => postApprovalToGromzo(approval, lang, undefined, filed))
}

/** GROMZOPERMCHG1217 (Samu 102413): the longest the owner's channel notice waits for the Gromzo post's outcome. One post
 *  is two mxd calls of MXD_DASH_TIMEOUT_MS (5 s) per exchange, and a call can retry its exchange once (a re-issued
 *  token), so the calls alone do not bound it tightly; past this the notice goes with today's text. */
export const GROMZO_NOTICE_WAIT_MS = 10_000
let gromzoNoticeWaitMs = GROMZO_NOTICE_WAIT_MS
export function _setGromzoNoticeWaitMsForTest(ms: number | null): void { gromzoNoticeWaitMs = ms ?? GROMZO_NOTICE_WAIT_MS }

/** Starts a Gromzo post; a poster that throws (at once or later) only means "not posted", never a lost notice. */
function startGromzoPost(post: GateRequestPoster, approval: Approval, lang: ApprovalLang, filed?: VerifiedPermissionChange): Promise<unknown> {
  try { return post(approval, lang, filed).catch(() => 'error') } catch { return Promise.resolve('error') }
}

/** GROMZOPERMCHG1217 (slice 3): the plain card of a request just filed: its post, or why it gets none. The cap's count
 *  and the new card's own place are taken with nothing awaited in between, so parallel filings cannot pass it together. */
function startPlainCard(approval: Approval, lang: ApprovalLang): { post: Promise<unknown> } | { note: string } {
  const refusal = plainCardRefusal(approval, lang)
  const note = refusal ? plainCardNote(refusal) : plainCapNote(openPlainCards(approval.agent_id))
  return note !== null ? { note } : { post: trackPlainPost(approval, startGromzoPost(permissionChangeGromzoPoster, approval, lang)) }
}

/** GDECSTALECORE1218 (Samu PRR_kwDOR8_v088AAAABfsgYOA): an open request handed back to its requester again whose Gromzo
 *  row never landed (the post at filing said unavailable, refused or old_mxd) is posted again, the post only: no second
 *  owner or main-agent notice. A request that has its row is returned as it is. Dani 6422180728: at most one repost per
 *  request in REPOST_WINDOW_MS, so a requester re-filing in a loop neither wakes the main agent with the post's own
 *  alert (old_mxd, refused, not verifiable) nor probes mxd once per call. */
export const REPOST_WINDOW_MS = 10 * 60_000
const lastRepostAt = new Map<string, number>()
function repostIfNeverPosted(post: (approval: Approval, lang: ApprovalLang) => Promise<unknown>, approval: Approval, lang: ApprovalLang): void {
  if (getApprovalGromzoPost(approval.id)) return
  const now = Date.now()
  for (const [id, at] of lastRepostAt) if (now - at >= REPOST_WINDOW_MS) lastRepostAt.delete(id)
  if (lastRepostAt.has(approval.id)) return
  lastRepostAt.set(approval.id, now)
  void startGromzoPost(post, approval, lang)
}

/** The post's outcome within the wait: 'posted' only when the post said so; 'timeout' when the wait ran out; 'error'
 *  for a post that failed; any other answer as a plain outcome word, else 'unknown'. */
async function gromzoOutcomeWithin(post: Promise<unknown>, ms: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const word = (o: unknown): string => (typeof o === 'string' && /^[a-z_]{1,32}$/.test(o) ? o : 'unknown')
  try {
    return await Promise.race([
      post.then(word, () => 'error'),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms) }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

/** GCALGROMZOKIND1219 (Samu 104778, measured 47153): whether this install HAS Gromzo, from durable state only, never
 *  from the post's outcome (mxd removes dash.sock on a clean stop, so a stopped mxd looks like none at all). An agent's
 *  Gromzo switch (the main agent's .env gromzo-channel id, a sub-agent's agent-config "gromzo": true: the readFlag of
 *  routes/gromzo.ts) is written only after mxd says "added", i.e. the owner approved it in the app; or the channel
 *  provider is Gromzo itself. Unreadable: no Gromzo (today's notice). A seam for the tests. */
export const gromzoInstallDeps = {
  /** Which switch says the install has Gromzo (Dani 104859: named in the main agent's row, so a stale switch shows),
   *  or null for none. */
  gromzoSource: (): string | null => {
    try {
      if (CHANNEL_PROVIDER === 'gromzo') return 'provider'
      const main = readMainGromzoToken(PROJECT_ROOT)
      if (main.ok && main.on) return 'main_env'
      const agent = listAgentNames().find((n) => n !== MAIN_AGENT_ID && readAgentGromzo(n))
      return agent === undefined ? null : `agent:${isForAgentName(agent) ? agent : '<not an agent name>'}`
    } catch { return null }
  },
}

/** GCALGROMZOKIND1219 (the owner's rule, 2026-12-17 and 12-19: an owner approval goes to the Gromzo app only, never to
 *  Slack): a request whose Gromzo card did not go out is not sent to the owner's Slack either; the main agent gets it,
 *  to have the requester file it again once Gromzo is back (a request filed again gets its card; the owner approves in
 *  Gromzo only, never on the dashboard, Iris 47198). A decision card of the agent's own does not approve the request
 *  (no path ties one to an approval row). Every requester, the main agent too: no other notice reaches
 *  the owner. Only plain values go into the row (approvalNoticeFields, the outcome word). */
function gromzoMissedToMain(approval: Approval, outcome: string, source: string): void {
  try {
    // Samu 104872: on 'timeout' the card may still go out, so that row does not say it did not.
    const what = outcome === 'timeout'
      ? 'A kérés Gromzo-kártyájáról a várakozási időn belül nem jött visszaigazolás, ezért Slackre sem megy; a kártya még kimehet. A gazdát ne küldd a dashboardra: ha a gazda nem látja a kártyát, szólj a kérő ügynöknek, hogy adja be újra a kérést, mert az újra beadott kérés Gromzo-kártyát kap.'
      : 'A kérés Gromzo-kártyája nem ment ki, és Slackre sem megy. A gazdát ne küldd a dashboardra: szólj a kérő ügynöknek, hogy amikor a Gromzo újra elérhető, adja be újra a kérést, mert az újra beadott kérés Gromzo-kártyát kap.'
    const content = [`[APPROVAL_REQUEST][OWNER_UNREACHED gromzo_${outcome}]`, ...approvalNoticeFields(approval), `gromzo_by=${source}`,
      what, 'Egy saját Gromzo-döntéskártya nem hagyja jóvá a kérést.'].join(' ')
    createAgentMessage('system', MAIN_AGENT_ID, content)
  } catch (err) {
    logger.warn({ err, approvalId: approval.id }, 'approval Gromzo-miss notice to the main agent failed -- the request is only visible on the dashboard')
  }
}
function notifyAgentCreateOwner(approval: Approval, lang: ApprovalLang): void { agentCreateNotifier(approval, lang) }
/** Test seam: the owner's channel ask of one request, as a server-filed one. */
export function _notifyOwnerForTest(approval: Approval, lang: ApprovalLang): void { notifyOwner(approval, null, true, lang) }
/** Test seam: the agent_create notifier in force (the default asks the channels and the Gromzo app). */
export function _runAgentCreateNotifierForTest(approval: Approval, lang: ApprovalLang): void { agentCreateNotifier(approval, lang) }
export function _setAgentCreateNotifierForTest(fn: ((approval: Approval, lang: ApprovalLang) => void) | null): void {
  agentCreateNotifier = fn ?? notifyAgentCreateDefault
}

function notifyOwner(approval: Approval, chatApprovedMessageId: number | string | null = null, serverFiled = false, filedLang?: ApprovalLang, gromzoPost?: Promise<unknown>): void {
  const informative = chatApprovedMessageId != null
  // the delivery leaves a mark ON THE ROW, not only in the log. A log
  // line is not queryable state -- the row is what every later reader
  // (dashboard, sub-agent, audit) actually sees. Only the request itself counts:
  // an informative after-the-fact notice is not the request reaching the owner.
  const delivered = (): void => {
    if (informative) return
    try { markApprovalNotified(approval.id) } catch (err) { logger.warn({ err, approvalId: approval.id }, 'approval notified_at stamp failed') }
  }
  // APPROVALTAGEN1108: the language is read ONCE per request: the text, the Slack DM, its expiry and the language
  // stored with the post (the words its replies are checked with) are the same one. A server-filed request passes the
  // language its description was worded in (Samu 73350), so the description and the post never differ.
  const lang = filedLang ?? (reactionDeps.lang ?? approvalTextLang)()
  // EMAILTGBOT1201: an email_send request whose letter the server can verify also goes to the separate Telegram
  // approval bot when it is switched on (never blocks; the normal notice below still goes, a decision is made once).
  // SCHEDBOT1220: a schedule_change request goes the same way (the post is its own filter: the stored spec must hash to it).
  if (!informative && (approval.category === 'email_send' || approval.category === SCHEDULE_CHANGE_CATEGORY)) void emailSendTelegramPoster(approval, lang)
  let text = informative
    ? buildOwnerChatApprovedText(approval, chatApprovedMessageId, lang)
    : buildOwnerApprovalText(approval, lang)
  void (async () => {
    // GROMZOPERMCHG1217 (Samu 102413): when the request's card went out to the owner's Gromzo app (bounded wait), the
    // decision line names the app; any other outcome, an error or the wait running out: today's text, letter for letter.
    const gromzo = !informative && gromzoPost ? await gromzoOutcomeWithin(gromzoPost, gromzoNoticeWaitMs) : null
    if (gromzo === 'posted') {
      text = buildOwnerApprovalText(approval, lang, true)
      // APPRSUBSILENT1229: the card is the owner's notice, whatever the channel below does.
      delivered()
    }
    // GSETTINGGROMZO1220 (D2): a Gromzo-only request is never sent on any other channel: posted, the card is the
    // owner's notice; otherwise the main agent gets it (no reaction prompt, no DM, no in-band fallback).
    if (!informative && GROMZO_ONLY_APPROVAL_CATEGORIES.has(approval.category)) {
      if (gromzo === 'posted') {
        delivered()
        logger.info({ approvalId: approval.id, provider: 'gromzo' }, 'approval owner notification: the Gromzo card went out (a Gromzo-only request)')
        return
      }
      logger.warn({ approvalId: approval.id, outcome: gromzo }, 'approval owner notification: the Gromzo card of a Gromzo-only request did not go out; the main agent is told')
      gromzoMissedToMain(approval, gromzo ?? 'none', gromzoInstallDeps.gromzoSource() ?? 'none')
      return
    }
    // APPROVALSLACK1030 (2): the owner decides with a Slack reaction the server itself checks, when this request may
    // (approval-slack-route.ts); otherwise the normal DM below, saying the decision is on the dashboard.
    // APPROVALSLACK1030 B: with APPROVAL_SLACK_REPLIES on, the same one-message path, and the owner's typed reply decides.
    // TEAMSAPPROVECARD1118: on a Teams install with the card switch on, an email_send request whose envelope the server
    // can verify goes out as the server-rendered card; anything else gets the normal message saying where to decide.
    if (!informative && CHANNEL_PROVIDER === 'teams' && teamsCardsOn(teamsCardDeps.setting)) {
      const route = teamsCardRoute(approval, teamsCardDeps)
      if (route.ok && await postApprovalCard(approval, route, formatExpiry(approval.timeout_at, lang), lang, teamsCardDeps)) { delivered(); return }
      text += '\n' + OWNER_TEXT[lang].teamsCardOnly(route.ok ? 'teams_post_failed' : route.reason)
    }
    // GCALGROMZOKIND1219 (Samu 47141, 104778): a request with a Gromzo kind never goes to the owner's Slack (neither
    // the reaction prompt nor the DM) on an install that has Gromzo. Posted: the card is the owner's notice. Any other
    // outcome (unavailable and the wait running out included): the main agent gets it instead. An install without
    // Gromzo keeps today's notice; a Telegram, Teams or other provider notice is not Slack: unchanged.
    const gromzoBy = gromzo === null || gromzo === 'posted' ? null : gromzoInstallDeps.gromzoSource()
    if (gromzo !== null && (gromzo === 'posted' || gromzoBy !== null) && await reactionDeps.ownerTarget()) {
      if (gromzo === 'posted') {
        delivered()
        logger.info({ approvalId: approval.id, provider: 'gromzo' }, 'approval owner notification: the Gromzo card went out; no Slack notice')
        return
      }
      logger.warn({ approvalId: approval.id, outcome: gromzo }, 'approval owner notification: the Gromzo card did not go out; not sent to Slack, the main agent is told')
      gromzoMissedToMain(approval, gromzo, gromzoBy as string)
      return
    }
    if (!informative && (reactionsOn(reactionDeps.setting) || repliesOn(reactionDeps.setting))) {
      const expires = formatExpiry(approval.timeout_at, lang)
      const route = await reactionRoute(approval, serverFiled, reactionDeps, expires, approvalsPageUrl(), lang)
      if (route.ok && await postReactionPrompt(approval, route)) { delivered(); return }
      text += '\n' + dashboardOnlyLine(route.ok ? 'slack_post_failed' : route.reason, lang)
    }
    // APPROVALSLACK1030: an owner who moved to Slack (NOTIFY_SLACK_TARGET set) while the channel provider stays
    // Telegram got the request on Telegram (measured 2026-10-30: both of the day's requests logged this function's
    // Telegram branch, its messageId and no provider). The owner asked for Slack only: the request goes to the owner's
    // Slack DM, and a miss falls back in-band, never to Telegram.
    // AGENTCREATEPR3-1119 (Samu 81756, 2): an agent_create text longer than one Slack message is never split; the DM is a
    // short pointer to the dashboard (no post row: no reply to it approves anything).
    if (approval.category === 'agent_create' && text.length > reactionDeps.chunk) text = OWNER_TEXT[lang].agentCreateTooLong(approval.id, approvalsPageUrl())
    if (approval.category === SCHEDULE_CHANGE_CATEGORY && text.length > reactionDeps.chunk) text = OWNER_TEXT[lang].scheduleChangeTooLong(approval.id, approvalsPageUrl())
    if (approval.category === PLAN_SWITCH_CATEGORY && text.length > reactionDeps.chunk) text = OWNER_TEXT[lang].planSwitchTooLong(approval.id, approvalsPageUrl())
    const slack = await sendOwnerSlackDm(text)
    if (slack.attempted) {
      if (slack.sent) {
        delivered()
        logger.info({ approvalId: approval.id, provider: 'slack', informative }, 'approval owner notification sent')
        return
      }
      if (slack.error === 'no_slack_token') {
        logger.warn({ approvalId: approval.id, provider: 'slack', informative }, 'approval owner notification suppressed: no channel token')
        if (!informative) fallbackInBand(approval, 'no-token', gromzo)
        return
      }
      if (slack.error?.startsWith('unresolved_target')) {
        logger.warn({ approvalId: approval.id, provider: 'slack', informative }, 'approval owner notification suppressed: no owner chat')
        if (!informative) fallbackInBand(approval, 'no-owner-chat', gromzo)
        return
      }
      logger.warn({ approvalId: approval.id, provider: 'slack', error: slack.error, informative },
        'approval owner notification FAILED -- the request is only visible on the dashboard')
      if (!informative) fallbackInBand(approval, 'send-failed', gromzo)
      return
    }

    // APPROVALVAK821 fixed this path so the request reaches the OWNER and not
    // only the main agent's queue -- but the fix went out Telegram-only, so on
    // any install that speaks another provider the old silence came straight
    // back. Measured on a Discord install 2026-09-26: every approval request
    // logged `owner notification suppressed: no TELEGRAM_BOT_TOKEN`, the owner
    // was told nothing, and the only notification went to the main agent, i.e.
    // to the very agent whose request it was. An approval gate whose owner
    // never hears about it is not a gate.
    //
    // The Telegram branch is kept for Telegram installs ONLY because it also
    // records the message id (setApprovalTelegramMessageId); every other
    // provider goes through sendOwnerMessage, which resolves provider, token
    // and owner chat the same way every other owner message does.
    const telegramToken = ownerNoticeTelegramToken()
    if (telegramToken) {
      const ownerChat = ownerAlertChatOverride('telegram') ?? resolveOwnerChatId()
      if (!ownerChat) {
        logger.warn({ approvalId: approval.id, informative }, 'approval owner notification suppressed: no owner chat')
        if (!informative) fallbackInBand(approval, 'no-owner-chat', gromzo)
        return
      }
      try {
        const messageId = await sendTelegramMessage(telegramToken, ownerChat, text)
        if (!informative && messageId != null) setApprovalTelegramMessageId(approval.id, messageId)
        delivered()
        logger.info({ approvalId: approval.id, messageId, informative }, 'approval owner notification sent')
      } catch (err) {
        logger.warn({ err, approvalId: approval.id, informative }, 'approval owner notification FAILED -- the request is only visible on the dashboard')
        if (!informative) fallbackInBand(approval, 'send-failed', gromzo)
      }
      return
    }

    // sendOwnerMessage REPORTS whether it went out (PR1655 review, ask 2). The
    // funnel it wraps swallows every provider exception, so a `catch` here
    // would be unreachable and a failed Discord send would be recorded as a
    // delivered notification. The result is read instead.
    // The literals below are deliberate, not a computed reason string: the
    // delivery contract test (approvals-delivery.test.ts) reads this function's
    // SOURCE and requires every failure path to name its fallback explicitly.
    // That test exists so a refactor cannot quietly drop a fallback -- and it
    // caught exactly that when this branch first used a template string.
    const r = await sendOwnerMessage(text)
    if (r.sent) {
      delivered()
      logger.info({ approvalId: approval.id, provider: CHANNEL_PROVIDER, informative }, 'approval owner notification sent')
      return
    }
    if (r.reason === 'no-token') {
      logger.warn({ approvalId: approval.id, provider: CHANNEL_PROVIDER, informative },
        'approval owner notification suppressed: no channel token')
      if (!informative) fallbackInBand(approval, 'no-token', gromzo)
      return
    }
    if (r.reason === 'no-owner-chat') {
      logger.warn({ approvalId: approval.id, provider: CHANNEL_PROVIDER, informative },
        'approval owner notification suppressed: no owner chat')
      if (!informative) fallbackInBand(approval, 'no-owner-chat', gromzo)
      return
    }
    logger.warn({ approvalId: approval.id, provider: CHANNEL_PROVIDER, reason: r.reason, informative },
      'approval owner notification FAILED -- the request is only visible on the dashboard')
    if (!informative) fallbackInBand(approval, 'send-failed', gromzo)
  })()
}

function notifyMainAgent(approval: Approval): void {
  // APPROVALVAK821 (b): when the requester IS the main agent, this used to
  // deliver the notification back to the requester itself -- which counted as
  // "notified" while no human ever saw it. The owner Telegram above is the
  // real notification; a self-addressed message is noise that hides the gap.
  if (approval.agent_id === MAIN_AGENT_ID) {
    logger.info({ approvalId: approval.id }, 'approval main-agent notify skipped: requester is the main agent (owner is notified on Telegram)')
    return
  }
  try {
    const content = [`[APPROVAL_REQUEST]`, ...approvalNoticeFields(approval)].join(' ')
    createAgentMessage('system', MAIN_AGENT_ID, content)
  } catch (err) {
    // Non-fatal: the approval is created regardless; main-agent notification is best-effort
    logger.warn({ err, approvalId: approval.id }, 'Failed to notify main agent of approval request')
  }
}

// MARVEENGAPS1020 (a): a route that needs an approval files it itself, with a
// description it built from the real object, on the same path as POST
// /api/approvals: same row, same timeout rule, same owner and main-agent
// notification. The requester cannot word the request the owner reads.
export function fileServerApproval(params: {
  agent_id: string
  category: string
  /** APPROVALTAGEN1108 (Samu 73350): a function words it in the language the owner's post goes out in, read once here. */
  action_description: string | ((lang: ApprovalLang) => string)
  action_payload?: string | null
  content_hash: string
}): Approval {
  const lang = (reactionDeps.lang ?? approvalTextLang)()
  const description = typeof params.action_description === 'function' ? params.action_description(lang) : params.action_description
  const approval = createApproval({
    id: randomUUID(),
    agent_id: params.agent_id,
    category: params.category,
    action_description: description,
    action_payload: params.action_payload ?? null,
    timeout_at: computeTimeoutAt(params.category, undefined),
    content_hash: params.content_hash,
  })
  // GROMZOPERMCHG1217 (slice 2): a kind with a Gromzo card also goes to the owner's app, as an agent-filed one does.
  const gromzoPost = Object.hasOwn(GROMZO_KINDS, approval.category) ? startGromzoPost(permissionChangeGromzoPoster, approval, lang) : undefined
  // serverFiled: the description is the server's own words, so the reaction path may show it (APPROVALSLACK1030 (2)).
  notifyOwner(approval, null, true, lang, gromzoPost)
  notifyMainAgent(approval)
  logger.info({ id: approval.id, agent_id: approval.agent_id, category: approval.category }, 'Approval request filed by the server')
  return approval
}

/** An open server-filed request handed back to its requester: its Gromzo card is posted again when it never went out. */
export function repostServerApproval(approval: Approval): void {
  if (approval.status !== 'pending' || !Object.hasOwn(GROMZO_KINDS, approval.category)) return
  repostIfNeverPosted(permissionChangeGromzoPoster, approval, (reactionDeps.lang ?? approvalTextLang)())
}

/** APPROVALSLACK1030 (2) and B: the owner's Slack reactions and typed replies, read by the server (idle while both switches are off). */
export function startApprovalReactionSweeper(): NodeJS.Timeout {
  return startApprovalSlackSweeper({
    setting: reactionDeps.setting,
    token: reactionDeps.token,
    pageUrl: approvalsPageUrl(),
    alert: (t) => { void sendOwnerSlackDm(t).catch(() => {}) },
  })
}

export function startApprovalTimeoutSweeper(): NodeJS.Timeout {
  return setInterval(() => {
    try {
      const expired = expireTimedOutApprovals()
      if (expired > 0) logger.info({ expired }, 'Approval timeout sweep: expired pending approvals')
    } catch (err) {
      logger.warn({ err }, 'Approval timeout sweep failed')
    }
  }, 60_000)
}

// POST /api/approvals/:id/consume with a category other than email_send. The
// acting tool calls it right BEFORE its first irreversible write and acts only
// on 200; 409 means do NOT act (used, unapproved, another plan, another
// category, stale). Same answer shapes as the letter path. email_send and
// data_delete rows are refused here (wrong_category): the server consumes
// those on their own paths.
function handleCategoryConsume(ctx: RouteContext, id: string, body: Record<string, unknown>): void {
  const { res } = ctx
  const { category, content_hash, consumer, ref, max_age_seconds } = body
  if (!isCategoryKey(category)) {
    json(res, { error: 'category must be a category key (lower-case letters, digits, underscore; max 64)' }, 400)
    return
  }
  if (content_hash !== undefined && content_hash !== null && (typeof content_hash !== 'string' || !/^[0-9a-f]{64}$/.test(content_hash))) {
    json(res, { error: 'content_hash, if given, must be the 64-char lowercase sha256 hex anchor the approval was requested with' }, 400)
    return
  }
  if (!isConsumerName(consumer)) {
    json(res, { error: 'consumer is required: 1-120 printable characters naming the acting tool' }, 400)
    return
  }
  if (ref !== undefined && ref !== null && !isConsumeRef(ref)) {
    json(res, { error: 'ref, if given, must be 1-250 printable characters' }, 400)
    return
  }
  const windowSeconds = categoryWindowSeconds(max_age_seconds)
  if (windowSeconds === null) {
    json(res, { error: `max_age_seconds, if given, must be a whole number of seconds between 1 and ${CATEGORY_CONSUME_MAX_WINDOW_S}` }, 400)
    return
  }
  const result = consumeCategoryApproval({
    id,
    category,
    contentHash: typeof content_hash === 'string' ? content_hash : null,
    consumer: consumer.trim(),
    ref: typeof ref === 'string' ? ref.trim() : null,
    windowSeconds,
  })
  if (result.ok) {
    logger.info({ id, category, consumer: consumer.trim(), ref: ref ?? null }, 'Approval consumed by the acting tool')
    json(res, { ok: true, approval: result.approval })
    return
  }
  if (result.reason === 'not_found') {
    json(res, { ok: false, reason: 'not_found' }, 404)
    return
  }
  const a = result.approval
  logger.warn({ id, category, consumer: consumer.trim(), reason: result.reason }, 'Approval consume refused')
  json(res, {
    ok: false,
    reason: result.reason,
    approval: a ? { id: a.id, status: a.status, consumed_at: a.consumed_at, consumed_by: a.consumed_by, consumed_ref: a.consumed_ref } : null,
  }, 409)
}

export async function tryHandleApprovals(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  // POST /api/approvals/teams-card-action -- TEAMSAPPROVECARD1118: an approval-card click forwarded by the Teams
  // plugin. No dashboard token is taken here (auth-gate requiresAuth): the handler checks the Bot Framework channel
  // token itself, and only a click on the server-posted card by the owner decides (web/approval-teams-card.ts).
  if (path === '/api/approvals/teams-card-action' && method === 'POST') {
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 64 * 1024 })
    if (!raw) return true
    let activity: unknown
    try { activity = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const auth = req.headers.authorization
    const answer = await handleTeamsCardAction(typeof auth === 'string' ? auth : undefined, activity, teamsCardDeps)
    json(res, answer.body, answer.status)
    return true
  }

  // POST /api/agent-specs -- AGENTCREATEPR2-1119: an agent files an agent_create REQUEST (the shared token too: nothing
  // is created here). The server validates and stores the spec, and opens an approval bound to its hash. Off unless
  // AGENT_CREATE_VIA_APPROVAL=on. Who asked is informational (a per-agent token's name, else the self-declared header).
  if (path === '/api/agent-specs' && method === 'POST') {
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 64 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const header = req.headers['x-agent-id']
    const declared = typeof header === 'string' && /^[a-z0-9_-]{1,64}$/i.test(header) ? header : 'unknown'
    const requestedBy = ctx.auth?.kind === 'token' ? (ctx.auth.tokenAgent ?? claimedAgentOf(ctx.auth) ?? declared) : declared
    // Dani #2922 B1: the requester may name only a vault entry it may read (the floor and the allowlist, strictly)
    const auth = ctx.auth
    const reader = auth?.kind === 'token' ? (auth.tokenAgent ?? claimedAgentOf(auth)) : null
    const acl = readVaultAcl()
    const vaultReadable = (id: string): boolean => {
      // the floor holds for the owner's session too: SSH material or a vault sub-resource is never a bot token (Dani 81221)
      if (!isAgentReadableDecodedVaultId(id)) return false
      if (auth?.kind === 'session') return true
      if (!reader) return false
      const listed = Object.prototype.hasOwnProperty.call(acl, id) && Array.isArray(acl[id]) ? acl[id] : []
      return listed.includes(reader)
    }
    const lang = approvalTextLang()
    const r = await fileAgentSpecRequest(body, requestedBy, { setting: (k) => String(getEffectiveSettingValue(k) ?? ''), lang, vaultReadable })
    // AGENTCREATEPR3-1119 (Samu 81756, 1): the owner is asked on the channels, as for any server-filed request (the text
    // is the server's rendering of the stored spec). A delivery that fails does not undo the filing: the request stays
    // pending and can be decided on the dashboard; the failure is logged loudly.
    if (r.status === 201 && typeof r.body.approvalId === 'string') {
      try {
        const approval = getApproval(r.body.approvalId)
        if (approval) notifyAgentCreateOwner(approval, lang)
      } catch (err) {
        logger.error({ approvalId: r.body.approvalId, err: err instanceof Error ? err.message : String(err) }, 'agent_create request filed, but the owner could NOT be notified on a channel: it is on the dashboard only')
      }
    } else if (r.status === 200 && typeof r.body.approvalId === 'string') {
      const approval = getApproval(r.body.approvalId)
      if (approval) repostIfNeverPosted(postAgentCreateToGromzo, approval, lang)
    }
    json(res, r.body, r.status)
    return true
  }

  // POST /api/schedule-proposals -- SCHEDPROPOSAL1126: an agent (a sub-agent's own token too: nothing is written to the
  // task here) proposes a change to an existing scheduled task, owner fields included. The server validates and stores
  // it and opens a schedule_change approval bound to its hash; the owner's approval applies it, or his INTERNAL_APPROVALS=log
  // setting for the fields that covers.
  if (path === '/api/schedule-proposals' && method === 'POST') {
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 256 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const header = req.headers['x-agent-id']
    const declared = typeof header === 'string' && /^[a-z0-9_-]{1,64}$/i.test(header) ? header : 'unknown'
    const requestedBy = ctx.auth?.kind === 'token' ? (ctx.auth.tokenAgent ?? claimedAgentOf(ctx.auth) ?? declared) : declared
    const lang = approvalTextLang()
    // INTERNALAPPROVALS1222: on 'log' the main agent's request may apply without a button, and the name above is
    // self-declared on the shared token: the process decides.
    const mainSession = requestedBy === MAIN_AGENT_ID && internalApprovalsLogOnly() && calledFromMainSession(req)
    const r = fileScheduleChange(body, requestedBy, lang, gromzoInstallDeps.gromzoSource(), undefined, mainSession)
    if (r.status === 201 && typeof r.body.approvalId === 'string') {
      try {
        const approval = getApproval(r.body.approvalId)
        // Applied now, on the owner's standing setting, or his button as before
        let outcome: string | null = null
        try {
          if (approval) outcome = applyWithoutOwnerButton(approval, mainSession)
        } catch (err) {
          logger.error({ err, approvalId: r.body.approvalId }, 'INTERNAL_APPROVALS could not apply the change: the owner is asked')
        }
        if (approval && outcome === null) {
          // GSCHEDCHGKIND1223: the notice waits for the card's outcome, as voice_action's does
          if (getApproval(approval.id)?.status === 'pending') notifyOwner(approval, null, true, lang, r.gromzoPost)
          else outcome = scheduleChangeOutcome(approval.id) ?? 'unknown' // decided, then the path threw
        }
        if (outcome === 'applied') r.body.outcome = outcome
        else if (outcome !== null) {
          // Nobody is asked any more and nothing changed: no success, the same codes as the owner's PATCH below
          json(res, { error: `Approved by INTERNAL_APPROVALS, but the change was NOT applied: ${outcome}`, outcome, approvalId: r.body.approvalId }, outcome.startsWith('refused:') ? 409 : 500)
          return true
        }
      } catch (err) {
        logger.error({ approvalId: r.body.approvalId, err: err instanceof Error ? err.message : String(err) }, 'schedule_change proposal filed, but the owner could NOT be notified on a channel: it is on the dashboard only')
      }
    }
    json(res, r.body, r.status)
    return true
  }

  // POST /api/plan-switch-requests -- PLANSWITCHAPPR1229: the main agent asks the owner to move sub-agents to other Claude
  // plans. Nothing is switched here: the server validates and stores the list and opens a plan_switch approval bound to its
  // hash; only the owner's approval switches exactly these agents. Off unless PLAN_SWITCH_VIA_APPROVAL=on. A sub-agent's
  // own token is refused; on the shared token the name is self-declared, and the card says it is not verified. This is not
  // a security boundary: the owner's decision is.
  if (path === '/api/plan-switch-requests' && method === 'POST') {
    if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) {
      json(res, { error: 'A plan_switch is requested by the main agent only; a sub-agent token cannot file one' }, 403)
      return true
    }
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 16 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const requestedBy = req.headers['x-agent-id']
    if (typeof requestedBy !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(requestedBy) || !isKnownAgent(requestedBy)) {
      json(res, { error: 'X-Agent-Id must be a registered agent name' }, 400)
      return true
    }
    const lang = approvalTextLang()
    const r = filePlanSwitch(body, requestedBy, lang)
    const approval = typeof r.body.approvalId === 'string' ? getApproval(r.body.approvalId) : undefined
    const post = (a: Approval, l: ApprovalLang): Promise<unknown> => postApprovalToGromzo(a, l)
    if (approval && r.status === 201) {
      try {
        notifyOwner(approval, null, true, lang, startGromzoPost(post, approval, lang))
      } catch (err) {
        logger.error({ approvalId: approval.id, err: err instanceof Error ? err.message : String(err) }, 'plan_switch request filed, but the owner could NOT be notified on a channel: it is on the dashboard only')
      }
    } else if (approval?.status === 'pending') repostIfNeverPosted(post, approval, lang)
    json(res, r.body, r.status)
    return true
  }

  // POST /api/voice-actions -- VOICEACTION1204: an agent (a sub-agent's own token too: nothing is executed here) files a
  // short text from a conversation for the owner to approve word for word. The server validates and stores it and opens
  // a voice_action approval bound to its hash; only the owner's approval delivers it, once, to the main agent as data.
  // requested_by is self-declared on the shared token (a sub-agent's own token names it instead): the card says so.
  if (path === '/api/voice-actions' && method === 'POST') {
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 16 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const field = body !== null && typeof body === 'object' ? (body as Record<string, unknown>).requested_by : undefined
    // Only a registered agent's name is shown as the requester (Dani 37767): any other self-declared name, the owner's
    // included, is shown as unknown.
    const declared = typeof field === 'string' && /^[a-z0-9_-]{1,64}$/i.test(field) && isKnownAgent(field) ? field : 'unknown'
    const requestedBy = ctx.auth?.kind === 'token' ? (ctx.auth.tokenAgent ?? declared) : declared
    const lang = approvalTextLang()
    const r = fileVoiceAction(requestedBy, body, lang)
    if (r.status === 201 && typeof r.body.approvalId === 'string') {
      try {
        const approval = getApproval(r.body.approvalId)
        // GCALGROMZOKIND1219 (Samu 47141 ii): the notice waits for the card's outcome, as agent_create's does
        if (approval) notifyOwner(approval, null, true, lang, r.gromzoPost)
      } catch (err) {
        logger.error({ approvalId: r.body.approvalId, err: err instanceof Error ? err.message : String(err) }, 'voice_action proposal filed, but the owner could NOT be notified on a channel: it is on the dashboard only')
      }
    }
    json(res, r.body, r.status)
    return true
  }

  // POST /api/setting-proposals -- GSETTINGGROMZO1220: the main agent proposes the owner's work folder
  // (OWNER_DRIVE_FOLDER) set or cleared, or one agent put on AGENT_TOKENS_FOR or taken off it (AGENTTOKENS1104), or NOTIFY_GROMZO
  // moved between off, fallback and on (NOTIFYGROMZOPROPOSE1224, SLACKNOTIFYON1228), or SCHEDULED_DELIVERY_CHANNEL moved to the owner's Gromzo
  // DM or back (SCHEDGROMZO1224), or DRIVE_WORK_WITHOUT_ASKING turned on or off (DRIVEALTALANOS1229), or one web login's program or lock (web-login-change.ts), or the secrets one agent
  // may read (vault-readers-change.ts), or named agents' own note memory (memory-isolation-change.ts). The server validates and stores it and opens a setting_change approval bound
  // to its hash, approved only on the owner's Gromzo app; only that approval writes the setting.
  // D4: a sub-agent's own token is refused; on the shared token requested_by is self-declared (a registered agent's
  // name), and the card says it is not verified. This is not a security boundary: the owner's decision is.
  if (path === '/api/setting-proposals' && method === 'POST') {
    if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) {
      json(res, { error: 'A setting_change is proposed by the main agent only; a sub-agent token cannot file one' }, 403)
      return true
    }
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 4 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const field = body !== null && typeof body === 'object' ? (body as Record<string, unknown>).requested_by : undefined
    if (typeof field !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(field) || !isKnownAgent(field)) {
      json(res, { error: 'requested_by must be a registered agent name' }, 400)
      return true
    }
    const lang = approvalTextLang()
    const r = fileSettingChange(field, body, gromzoInstallDeps.gromzoSource(), lang)
    if (r.status === 201 && typeof r.body.approvalId === 'string') {
      try {
        const approval = getApproval(r.body.approvalId)
        if (approval) notifyOwner(approval, null, true, lang, r.gromzoPost)
      } catch (err) {
        logger.error({ approvalId: r.body.approvalId, err: err instanceof Error ? err.message : String(err) }, 'setting_change proposal filed, but the owner could NOT be notified')
      }
    } else if (r.status === 409 && r.body.error === 'open_proposal_exists' && typeof r.body.approvalId === 'string') {
      // Samu 6430191578 (2): the open request is the only one that can be approved; a card that never went out is
      // posted again, as for agent_create and permission_change (a Gromzo-only request has no other place to be decided)
      const open = getApproval(r.body.approvalId)
      if (open?.status === 'pending') repostIfNeverPosted((a, l) => postApprovalToGromzo(a, l), open, lang)
    }
    json(res, r.body, r.status)
    return true
  }

  // POST /api/drive-folder-allow -- DRIVELISTGZ1221: the main agent asks the owner to add Drive folders (target, 1..12
  // IDs) or one local source folder to the Drive gate's lists, or secret folders (1..12) to the upload gate's
  // (GSECRETLOCALLIST1220), or to take target or source rows off ("op": "remove", DRIVELISTLEVETEL1224). The server validates and stores it and opens a drive_folder_allow approval bound to its
  // hash, approved only on the owner's Gromzo app; only that approval writes the list
  // (drive-folder-allow-approval.ts). As setting_change: a sub-agent's own token is refused (that token exists
  // only with AGENT_TOKENS); on the shared token requested_by is self-declared (a registered agent's name) and the card
  // says it is not verified. Not a security boundary: the owner's decision is.
  if (path === '/api/drive-folder-allow' && method === 'POST') {
    if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) {
      json(res, { error: 'A drive_folder_allow request is filed by the main agent only; a sub-agent token cannot file one' }, 403)
      return true
    }
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 8 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const field = body !== null && typeof body === 'object' ? (body as Record<string, unknown>).requested_by : undefined
    if (typeof field !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(field) || !isKnownAgent(field)) {
      json(res, { error: 'requested_by must be a registered agent name' }, 400)
      return true
    }
    const lang = approvalTextLang()
    const r = fileDriveFolderAllow(field, body, gromzoInstallDeps.gromzoSource(), lang)
    if (r.status === 201 && typeof r.body.approvalId === 'string') {
      try {
        const approval = getApproval(r.body.approvalId)
        if (approval) notifyOwner(approval, null, true, lang, r.gromzoPost)
      } catch (err) {
        logger.error({ approvalId: r.body.approvalId, err: err instanceof Error ? err.message : String(err) }, 'drive_folder_allow request filed, but the owner could NOT be notified')
      }
    } else if (r.status === 409 && r.body.error === 'open_request_exists' && typeof r.body.approvalId === 'string') {
      const open = getApproval(r.body.approvalId)
      if (open?.status === 'pending') repostIfNeverPosted((a, l) => postApprovalToGromzo(a, l), open, lang)
    }
    json(res, r.body, r.status)
    return true
  }

  // POST /api/skills/pending/<id>/request-approval -- SKILLAPPROVEGZ1221: the main agent asks the owner to approve a
  // quarantined skill on a Gromzo card (the owner's rule: approvals only in Gromzo). The request approves nothing: the
  // server reads the quarantined skill itself (the body names only the requester) and opens a skill_approve approval
  // bound to its hash, approved only on the owner's Gromzo app; only that approval puts the skill live
  // (skill-approve-approval.ts). One skill, one card, one hash; an open request for the same id and hash is handed back.
  // A sub-agent's own token is refused, and that exists only with AGENT_TOKENS: on the fleet's shared token this is not
  // a boundary (any agent can file, requested_by is self-declared and the card says it is not verified); the boundary
  // is the owner's decision (Dani 48956, Samu 48960).
  const skillApproveMatch = path.match(/^\/api\/skills\/pending\/([^/]+)\/request-approval$/)
  if (skillApproveMatch && method === 'POST') {
    if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) {
      json(res, { error: 'A skill_approve request is filed by the main agent only; a sub-agent token cannot file one' }, 403)
      return true
    }
    let pendingId: string
    try { pendingId = decodeURIComponent(skillApproveMatch[1]) } catch { json(res, { error: 'Pending skill not found' }, 404); return true }
    const raw = await readBodyOrRefuse(req, res, { maxBytes: 4 * 1024 })
    if (!raw) return true
    let body: unknown
    try { body = JSON.parse(raw.toString()) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const requestedBy = body !== null && typeof body === 'object' ? (body as Record<string, unknown>).requested_by : undefined
    if (typeof requestedBy !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(requestedBy) || !isKnownAgent(requestedBy)) {
      json(res, { error: 'requested_by must be a registered agent name' }, 400)
      return true
    }
    // INTERNALAPPROVALS1222: the main agent's own session puts it live itself on 'log'; what holdReason names, and what
    // cannot be shown in full, still goes to the owner's card below.
    if (mainSessionInLogMode(ctx.auth, req)) {
      let p: ReturnType<typeof getPending>
      try { p = getPending(pendingId) } catch { p = null }
      if (p?.approvable && !holdReason(p.report)) {
        const { hash } = p
        if (!recordAction('skill_approve', `quarantined skill ${pendingId}: approve without the owner's button (INTERNAL_APPROVALS)`, { pending_id: pendingId }, MAIN_AGENT_ID)) {
          json(res, { error: 'action_log_not_written' }, 500)
          return true
        }
        const live = await serializeSkillsDir(() => approvePending(pendingId, hash, { holdStrong: true }))
        if (!live.ok) { json(res, { error: live.error }, live.status); return true }
        json(res, { ok: true, live: true, name: live.name })
        return true
      }
    }
    const lang = approvalTextLang()
    const r = fileSkillApprove(pendingId, requestedBy, gromzoInstallDeps.gromzoSource(), lang)
    if (r.status === 201 && typeof r.body.approvalId === 'string') {
      try {
        const approval = getApproval(r.body.approvalId)
        if (approval) notifyOwner(approval, null, true, lang, r.gromzoPost)
      } catch (err) {
        logger.error({ approvalId: r.body.approvalId, err: err instanceof Error ? err.message : String(err) }, 'skill_approve request filed, but the owner could NOT be notified')
      }
    } else if (r.status === 200 && r.body.existing === true && typeof r.body.approvalId === 'string') {
      // the open request is the one to approve; a card that never went out is posted again, as for setting_change
      const open = getApproval(r.body.approvalId)
      if (open?.status === 'pending') repostIfNeverPosted((a, l) => postApprovalToGromzo(a, l), open, lang)
    }
    json(res, r.body, r.status)
    return true
  }

  // POST /api/approvals -- create new approval request
  if (path === '/api/approvals' && method === 'POST') {
    let body: { agent_id?: unknown; category?: unknown; action_description?: unknown; action_payload?: unknown; timeout_seconds?: unknown; content_hash?: unknown; owner_approved_message_id?: unknown; for_agent?: unknown }
    let rawLength = 0
    try {
      const raw = await readBody(req)
      rawLength = raw.length
      body = JSON.parse(raw.toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }

    const { agent_id, category, action_description, action_payload, timeout_seconds, content_hash, owner_approved_message_id, for_agent } = body
    if (typeof agent_id !== 'string' || !agent_id.trim()) {
      json(res, { error: 'agent_id is required' }, 400)
      return true
    }
    // APPROVALAGENTID1218: the requester goes out as-is on the owner's channels (the Telegram title, the Slack header,
    // the Teams facts), so it must be an agent name, the for_agent alphabet. Checked trimmed, as it is stored trimmed.
    if (!isForAgentName(agent_id.trim())) {
      json(res, { error: 'agent_id must be an agent name (letters, digits, _ and -, at most 64)' }, 400)
      return true
    }
    if (typeof category !== 'string' || !category.trim()) {
      json(res, { error: 'category is required' }, 400)
      return true
    }
    // D3(b): second_review rows are filed by the server only (routes/review-action.ts), with the
    // exact call as payload. A caller-filed row could carry a call's hash under a harmless text.
    // SCHEDPROPOSAL1126: likewise schedule_change (filed by POST /api/schedule-proposals with its stored spec).
    // VOICEACTION1204: likewise voice_action (filed by POST /api/voice-actions with its stored text).
    // GSETTINGGROMZO1220: likewise setting_change (filed by POST /api/setting-proposals with its stored spec).
    // SKILLAPPROVEGZ1221: likewise skill_approve (filed by POST /api/skills/pending/<id>/request-approval).
    // DRIVELISTGZ1221: likewise drive_folder_allow (filed by POST /api/drive-folder-allow).
    // GROMZOPERMCHG1217 (marveen#3575): likewise agent_create: a row filed here has no stored spec, so it never got a
    // Gromzo card and approving it created nothing. The refusal names the category's own path.
    const ownPath = OWN_FILING_PATH.get(category.trim())
    if (ownPath) {
      json(res, { error: `category ${category.trim()} is reserved for the server; it is filed by ${ownPath}` }, 403)
      return true
    }
    // Slice 2 (Samu 54965): a data_delete with a hash can delete a memory, so the server files it and words it. One
    // without a hash deletes nothing by itself (another kind of data, the owner's answer kept as a row): filed as before.
    if (category.trim() === DATA_DELETE_CATEGORY && typeof content_hash === 'string') {
      json(res, { error: 'category data_delete with a content_hash is reserved for the server; it is filed by DELETE /api/memories/<id>' }, 403)
      return true
    }
    if (typeof action_description !== 'string' || !action_description.trim()) {
      json(res, { error: 'action_description is required' }, 400)
      return true
    }
    if (action_payload !== undefined && typeof action_payload !== 'string') {
      json(res, { error: 'action_payload must be a string (JSON) if provided' }, 400)
      return true
    }
    // EMAILKAPU901 PR2: the email-approval-gate hook hands the requesting
    // agent this exact sha256 anchor (to+cc+subject+body); a malformed value
    // could never match the gate's recomputation, so reject it loudly here
    // instead of storing a row that silently authorizes nothing.
    if (content_hash !== undefined && (typeof content_hash !== 'string' || !/^[0-9a-f]{64}$/.test(content_hash))) {
      json(res, { error: 'content_hash must be a 64-char lowercase sha256 hex string if provided' }, 400)
      return true
    }

    // for_agent grants the row to ONE sub-agent, whose own token (AGENT_TOKENS)
    // may then consume it (auth-gate.ts binding on POST /api/approvals/:id/consume).
    // Granting is the main agent's lane: the gate already refuses the field from
    // a sub-agent token (owner-lane field, 403); this repeats it at the route so
    // the grant never rests on the gate table alone.
    let forAgent: string | null = null
    if (for_agent !== undefined && for_agent !== null) {
      if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) {
        json(res, { error: 'for_agent is set only by the main agent; a sub-agent token cannot grant an approval' }, 403)
        return true
      }
      if (!isForAgentName(for_agent)) {
        json(res, { error: 'for_agent, if given, must be one agent name (1-64 chars: letters, digits, _ or -)' }, 400)
        return true
      }
      forAgent = for_agent
    }

    // The main agent may file an approval for an action the
    // owner ALREADY approved in the chat, naming the owner's approving
    // message. Such a row is born approved and the owner is told, not asked.
    // Only the main agent: it is the one reading the owner's chat. Any other
    // requester sending the field is refused outright (not silently ignored),
    // so a caller relying on the field learns at once that it does not apply.
    // A sub-agent that declares its own name is refused; the check rests on
    // the self-declared agent_id, and any holder of the shared dashboard token
    // can send the main agent's name and get a row born approved.
    //
    // The server does not verify the id: it does not check that the message
    // exists, came from the owner, is recent, or refers to this action. Any
    // value of the right shape passes. Whether the owner approved this action
    // in the chat is the main agent's judgement, not a server check.
    //
    // The id is the owner's approving chat message: a positive integer
    // (Telegram), or a short id string for providers whose message ids are not
    // safe integers (a Slack ts, a Discord snowflake). Only an integer id is
    // stored in the row's telegram_message_id column (INTEGER, the same column
    // PATCH writes); a string id is kept in the owner note and the log line.
    let chatApprovedMessageId: number | string | null = null
    if (owner_approved_message_id !== undefined && owner_approved_message_id !== null) {
      if (!mayActAsOwner(ctx.auth, req)) {
        logger.warn({ agent_id, category, auth: ctx.auth?.kind, agent: ctx.auth?.agent }, 'born-approved approval refused: no owner session')
        refuseOwner(res, OWNER_ONLY.error)
        return true
      }
      if (agent_id.trim() !== MAIN_AGENT_ID) {
        json(res, { error: 'owner_approved_message_id is only accepted from the main agent; a requesting agent cannot pre-approve its own request' }, 400)
        return true
      }
      const okInt = typeof owner_approved_message_id === 'number' && Number.isSafeInteger(owner_approved_message_id) && owner_approved_message_id > 0
      const okStr = typeof owner_approved_message_id === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(owner_approved_message_id)
      if (!okInt && !okStr) {
        json(res, { error: 'owner_approved_message_id must be the owner\'s approving chat message id (a positive integer, or an id string of 1-64 [A-Za-z0-9._:-] characters) if provided' }, 400)
        return true
      }
      chatApprovedMessageId = owner_approved_message_id as number | string
    }

    const id = randomUUID()
    const timeout_at = computeTimeoutAt(category, timeout_seconds)
    // GDECSTALECORE1218 (Samu 45733 4-5): a permission_change request lives 24 hours, so a retrying agent must not fill
    // the owner's Decisions tab. The same requester asking for the same call (content_hash) while it is open gets the
    // open request back (200, no second card, no second notice); the open ones are capped per requester and in all. The
    // count and the insert in ONE synchronous transaction (as agent_create's), nothing awaited in between.
    const capped = chatApprovedMessageId == null && category.trim() === PERMISSION_CHANGE_CATEGORY

    // GSHAREDFOLDERGATE1219 (F2): on an install that has Gromzo (Marveen 105560 D3: the owner's notice's own signal), a
    // gate-shaped request that is not chat-approved is checked against the gate's own render BEFORE anything is stored.
    // A refusal answers the agent with the failed check, the fix and the gate's recipe, and files no row: a request that
    // could not reach the owner's Gromzo app is never left for a dashboard decision. Without Gromzo: today's path.
    let gate: Extract<GateFilingResult, { ok: true }> | null = null
    if (chatApprovedMessageId == null && isGateShapedRequest(category, action_payload) && gromzoInstallDeps.gromzoSource() !== null) {
      if (rawLength > GATE_REQUEST_MAX_BODY) {
        json(res, { error: `Request body too large for a gate-shaped request (max ${GATE_REQUEST_MAX_BODY} bytes)`, code: 'too_large', message: 'A kérés túl nagy: a kapu-alakú kérés törzse legfeljebb 256 KiB. Egy hívás, egy kérés.', retry: false }, 422)
        return true
      }
      // a requester at its cap gets today's 429 without a python start (read-only; the transaction repeats it)
      if (capped) {
        const pre = permissionChangeOpen(agent_id.trim(), content_hash)
        if (pre.capped) { json(res, pre.capped, 429); return true }
      }
      const v = await verifyGateFiling({
        category, agentId: agent_id.trim(), description: action_description.trim(), payload: action_payload,
        contentHash: typeof content_hash === 'string' ? content_hash : null, checkMimics: true,
      })
      if (!v.ok) {
        logger.warn({ agent_id, category, code: v.code }, 'gate-shaped approval request refused: it does not verify against the gate\'s own block; nothing filed')
        json(res, { error: `The request does not verify against the sharing gate (${v.code}); nothing was filed`, code: v.code, message: v.message, retry: v.retry, ...(v.recipe ? { recipe: v.recipe } : {}) }, v.status)
        return true
      }
      gate = v
    }
    let superseded: string | null = null
    const filed = getDb().transaction((): Approval | { capped: ReturnType<typeof openCapRefusal> } | { reused: Approval } => {
      superseded = null
      if (capped) {
        const found = permissionChangeOpen(agent_id.trim(), content_hash)
        const reused = found.reused
        // GSHAREDFOLDERGATE1219 (the B1 BLOCKER, Dani 47607 K4, Samu 105586 S6): an open request of the same call is
        // returned only when it is the one this verified filing would make: the same stored payload and the gate's
        // current block in its description, decided on the very render whose recipe a refusal would carry. Otherwise
        // (an older block, a row filed before this check, without its payload) it is closed here, in this synchronous
        // transaction, as the system's close (resolveApproval: no owner decision, no notice, no decision push), and the
        // new request replaces it. Only after a verified filing: a refused one returned above and closed nothing.
        if (reused && gate && !(reused.action_payload === action_payload && reused.action_description.includes(gate.render.block))) {
          // the cap without the row it replaces (one for one, so it does not bind): checked first, so a capped filing
          // never closes the old row
          const after = permissionChangeOpen(agent_id.trim(), content_hash, reused.id)
          if (after.capped) return { capped: after.capped }
          resolveApproval(reused.id, 'timeout', SUPERSEDED_GATE_BLOCK)
          superseded = reused.id
        } else {
          if (reused) return { reused }
          if (found.capped) return { capped: found.capped }
        }
      }
      return createApproval({
        id,
        agent_id: agent_id.trim(),
        category: category.trim(),
        action_description: action_description.trim(),
        action_payload: typeof action_payload === 'string' ? action_payload : null,
        timeout_at,
        content_hash: typeof content_hash === 'string' ? content_hash : null,
        for_agent: forAgent,
      })
    })()
    if ('capped' in filed) {
      json(res, filed.capped, 429)
      return true
    }
    if ('reused' in filed) {
      logger.info({ id: filed.reused.id, agent_id }, 'permission_change request already open for this call; the open one is returned')
      repostIfNeverPosted(permissionChangeGromzoPoster, filed.reused, (reactionDeps.lang ?? approvalTextLang)())
      json(res, filed.reused, 200)
      return true
    }
    if (superseded !== null) {
      // GROMZOWITHDRAW1220: a card of the closed request already on the owner's Gromzo app is not withdrawn yet, so the
      // owner sees two cards until then; the watcher reads the closed one as expired (agent-create-gromzo.ts
      // gromzoDecisionTick): an approval on it is not spent, nothing runs, the main agent is told once
      logger.info({ superseded, id: filed.id, agent_id }, 'permission_change request filed again with the gate\'s current block; the open one is closed as superseded')
    }
    let approval = filed
    if (chatApprovedMessageId != null) {
      // Same resolve path as PATCH, so the row is indistinguishable from a
      // PATCH-approved one for every reader (e.g. the email-approval-gate).
      resolveApproval(id, 'approved', `${CHANNEL_PROVIDER}_text`,
        typeof chatApprovedMessageId === 'number' ? chatApprovedMessageId : null)
      approval = getApproval(id) ?? approval
    }

    // GROMZOPERMCHG1217 (Samu 45420): a permission_change request also goes to the owner's Gromzo app (never blocks the
    // notice: it waits for the outcome, bounded; a row born approved in the chat is not asked again). Narrow on purpose:
    // no other category is posted from here. MCPSENDGRANT3581: email_send too (issue #3581); the post is its own filter
    // (only an envelope that re-hashes to content_hash, from an agent-name requester, goes out).
    // GCALGROMZOKIND1219: calendar_invite too, on permission_change's filter (verifyGateRow).
    // Slice 3: a category without a card or a path of its own goes out as the plain card, on an install that has Gromzo.
    const lang = (reactionDeps.lang ?? approvalTextLang)()
    const plain = chatApprovedMessageId == null && isPlainCardCategory(approval.category) && gromzoInstallDeps.gromzoSource() !== null ? startPlainCard(approval, lang) : null
    if (plain && 'post' in plain) {
      notifyOwner(approval, null, false, lang, plain.post)
    } else if (chatApprovedMessageId == null && (approval.category === PERMISSION_CHANGE_CATEGORY || approval.category === CALENDAR_INVITE_CATEGORY || approval.category === 'email_send')) {
      // GGATEPOSTRETRY1220 (Samu 105620): the post builds on this filing's own check (no second render, so a renderer
      // that is busy a moment later cannot keep the verified request's card off Gromzo)
      notifyOwner(approval, null, false, lang, startGromzoPost(permissionChangeGromzoPoster, approval, lang, gate?.verified))
    } else {
      notifyOwner(approval, chatApprovedMessageId, false, lang)
    }
    notifyMainAgent(approval)
    logger.info({ id, agent_id, category, chatApprovedMessageId, forAgent }, chatApprovedMessageId != null ? 'Approval created as already approved in chat' : 'Approval request created')
    // GROMZOPERMCHG1217: an open request of a category without a Gromzo card says so to its requester, on an install
    // that has Gromzo. Only added fields: the status and the row's own fields stay as they were. A plain card that did
    // not go out names its reason.
    const dataDelete = approval.category === DATA_DELETE_CATEGORY
    const noCard = chatApprovedMessageId == null && (dataDelete || !Object.hasOwn(GROMZO_KINDS, approval.category)) && !(plain && 'post' in plain) && gromzoInstallDeps.gromzoSource() !== null
    json(res, noCard ? { ...approval, gromzo_card: 'not_supported', gromzo_note: dataDelete ? DATA_DELETE_NO_CARD_NOTE : plain && 'note' in plain ? plain.note : NO_GROMZO_CARD_NOTE } : approval, 201)
    return true
  }

  // GET /api/approvals -- list with filters
  if (path === '/api/approvals' && method === 'GET') {
    const agent_id = url.searchParams.get('agent') ?? undefined
    const category = url.searchParams.get('category') ?? undefined
    const status = url.searchParams.get('status') ?? undefined
    const limitRaw = url.searchParams.get('limit')
    const limit = limitRaw ? Math.min(parseInt(limitRaw, 10) || 100, 500) : 100

    // A sub-agent's own token (AGENT_TOKENS) lists only the rows it filed or was
    // granted (for_agent); ?agent= naming another agent narrows that set, it never
    // widens it. The shared token, the owner session and the approver are unchanged.
    const caller = ctx.auth?.kind === 'token' ? ctx.auth.tokenAgent : undefined
    const items = listApprovals({ agent_id, category, status, limit, visible_to: caller })
    // GSETTINGFOLLOW1220: the dashboard offers no Approve on a request only the Gromzo app can approve
    json(res, items.map((a) => (GROMZO_ONLY_APPROVAL_CATEGORIES.has(a.category) ? { ...a, gromzo_only: true } : a)))
    return true
  }

  // POST /api/approvals/:id/consume -- f2c5edb0: one-shot consumption on the
  // SEND path. A sender the gate cannot see (a script that mails from another
  // host) calls this right BEFORE the letter goes out and sends only on 200.
  // 409 means do NOT send: the approval is used, unapproved, for another letter,
  // or stale -- and a second attempt on a used approval is the double send this
  // exists to stop.
  // With "category": "<key>" (anything but email_send) the same route consumes
  // an approval of that category once, for the tool about to act on it
  // (handleCategoryConsume above).
  const consumeMatch = path.match(/^\/api\/approvals\/([^/]+)\/consume$/)
  if (consumeMatch && method === 'POST') {
    // A sub-agent's own token (AGENT_TOKENS) reaches this route only for its
    // own request or a row the main agent granted to it with for_agent (the
    // gate's identity binding). The route repeats the check so the rule never
    // rests on the gate table alone; agent_id and for_agent are written once at
    // creation and never updated. Same uniform 403 as the gate: no consume,
    // and nothing said about whether the id exists.
    const caller = ctx.auth?.kind === 'token' ? ctx.auth.tokenAgent : undefined
    if (caller && approvalGranteeOf(getApproval(consumeMatch[1])) !== caller) {
      json(res, identityDenialBody(caller, MAIN_AGENT_ID, approvalNotGrantedReason(caller)), 403)
      return true
    }
    let body: { content_hash?: unknown; consumer?: unknown; message_id?: unknown; category?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      json(res, { error: 'body must be a JSON object' }, 400)
      return true
    }
    // A body naming any category other than email_send is the generic one-shot
    // path. No category (or email_send, or null) is the letter path below,
    // exactly as before.
    if (body.category !== undefined && body.category !== null && body.category !== 'email_send') {
      handleCategoryConsume(ctx, consumeMatch[1], body as Record<string, unknown>)
      return true
    }
    const { content_hash, consumer, message_id } = body
    if (typeof content_hash !== 'string' || !/^[0-9a-f]{64}$/.test(content_hash)) {
      json(res, { error: 'content_hash must be the 64-char lowercase sha256 hex anchor of the letter being sent' }, 400)
      return true
    }
    if (!isConsumerName(consumer)) {
      json(res, { error: 'consumer is required: 1-120 printable characters naming the sending tool' }, 400)
      return true
    }
    if (message_id !== undefined && message_id !== null && !isMessageId(message_id)) {
      json(res, { error: 'message_id, if given, must be one RFC 5322 id like <local@domain> (max 250 chars)' }, 400)
      return true
    }
    const result = consumeApproval({
      id: consumeMatch[1],
      contentHash: content_hash,
      consumer: consumer.trim(),
      messageId: typeof message_id === 'string' ? message_id : null,
      windowSeconds: approvalWindowSeconds(),
    })
    if (result.ok) {
      logger.info({ id: consumeMatch[1], consumer: consumer.trim(), ref: message_id ?? null }, 'Approval consumed by the send path')
      json(res, { ok: true, approval: result.approval })
      return true
    }
    if (result.reason === 'not_found') {
      json(res, { ok: false, reason: 'not_found' }, 404)
      return true
    }
    const a = result.approval
    logger.warn({ id: consumeMatch[1], consumer: consumer.trim(), reason: result.reason }, 'Approval consume refused')
    json(res, {
      ok: false,
      reason: result.reason,
      approval: a ? { id: a.id, status: a.status, consumed_at: a.consumed_at, consumed_by: a.consumed_by, consumed_ref: a.consumed_ref } : null,
    }, 409)
    return true
  }

  // GET /api/approvals/:id -- status poll
  const idMatch = path.match(/^\/api\/approvals\/([^/]+)$/)
  if (idMatch && method === 'GET') {
    const approval = getApproval(idMatch[1])
    // A sub-agent's own token reads only a row it filed or was granted; a foreign
    // and an unknown id get the same 403 as consume, so nothing says the row exists.
    const caller = ctx.auth?.kind === 'token' ? ctx.auth.tokenAgent : undefined
    if (caller && approval?.agent_id !== caller && approval?.for_agent !== caller) {
      json(res, identityDenialBody(caller, MAIN_AGENT_ID, approvalNotGrantedReason(caller)), 403)
      return true
    }
    // DELEGAPPROVER1123: an approver reads only a request it may decide; anything else is not found for it.
    if (ctx.auth?.kind === 'approver' && !mayApprove(ctx.auth, approval, req)) {
      json(res, { error: 'Not found' }, 404)
      return true
    }
    if (!approval) {
      json(res, { error: 'Not found' }, 404)
      return true
    }
    json(res, approval)
    return true
  }

  // PATCH /api/approvals/:id -- resolve (approve/reject/timeout)
  if (idMatch && method === 'PATCH') {
    let body: { status?: unknown; resolved_by?: unknown; telegram_message_id?: unknown; content_hash?: unknown }
    try {
      body = JSON.parse((await readBody(req)).toString())
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }

    const { status, resolved_by, telegram_message_id } = body
    if (status !== 'approved' && status !== 'rejected' && status !== 'timeout') {
      json(res, { error: 'status must be approved, rejected, or timeout' }, 400)
      return true
    }
    if (typeof resolved_by !== 'string' || !resolved_by.trim()) {
      json(res, { error: 'resolved_by is required' }, 400)
      return true
    }
    const msgId = typeof telegram_message_id === 'number' ? telegram_message_id : null
    // GSETTINGGROMZO1220 (D1): a Gromzo-only request is approved in the Gromzo app only, never here (the decision core
    // and resolveApproval refuse it too; this is the clear answer). Rejecting it here stays possible.
    if (status === 'approved' && GROMZO_ONLY_APPROVAL_CATEGORIES.has(getApproval(idMatch[1])?.category ?? '')) {
      json(res, { error: 'gromzo_only', message: 'This request can only be approved in the Gromzo app.' }, 409)
      return true
    }

    // DELEGAPPROVER1123: a delegated approver decides (approve or reject) through the decision core only, within a
    // live, non-owner-only scope (mayApprove), never as the owner: the evidence names the mode 'approver' and the login,
    // and the same transaction writes an approval_events 'decided' row (who, which scope, which content hash).
    if (ctx.auth?.kind === 'approver') {
      const approverName = ctx.auth.user ?? ''
      const target = getApproval(idMatch[1])
      if (status === 'timeout') {
        json(res, { error: 'An approver approves or rejects; it does not time a request out' }, 400)
        return true
      }
      if (!mayApprove(ctx.auth, target, req)) {
        logger.warn({ id: idMatch[1], approver: approverName, category: target?.category, agent: target?.agent_id }, 'approval decision refused: outside the approver scope')
        json(res, { error: 'This request is outside your approver scope', code: 'approver_scope' }, 403)
        return true
      }
      const scope = approverScopeFor(ctx.auth, target)
      if (!target || !scope) {
        json(res, { error: 'This request is outside your approver scope', code: 'approver_scope' }, 403)
        return true
      }
      // A request bound to content is decided on the hash the approver was shown, never without it.
      const shown = body.content_hash
      if (target.content_hash && (typeof shown !== 'string' || !/^[0-9a-f]{64}$/.test(shown))) {
        json(res, { error: 'content_hash (the hash you were shown) is required to decide this request' }, 400)
        return true
      }
      const d = decideApproval({
        approvalId: target.id,
        status,
        evidence: { channel: 'dashboard', mode: 'approver', trail: [approverName] },
        expectedContentHash: target.content_hash ? (shown as string) : undefined,
        decidedEvent: { actor: approverName, reason: `${status} scope=${scope.category}:${scope.agent}`, ref: target.content_hash ? (shown as string) : null },
      })
      if (d.outcome !== 'decided') { json(res, { error: `Not decided: ${d.outcome}` }, 409); return true }
      logger.info({ id: target.id, status, approver: approverName, scope: `${scope.category}:${scope.agent}` }, 'approval decided by a delegated approver')
      json(res, d.approval)
      return true
    }

    // Approving takes the owner (see OWNER_ONLY); rejecting or timing out does not, since
    // an agent that cancels a request gains nothing by it.
    if (status === 'approved' && !mayActAsOwner(ctx.auth, req)) {
      logger.warn({ id: idMatch[1], resolved_by, auth: ctx.auth?.kind, agent: ctx.auth?.agent }, 'approval approve refused: no owner session')
      refuseOwner(res, OWNER_ONLY.error)
      return true
    }

    // Self-approval guard: the requesting agent cannot approve its own request.
    // This is a best-effort check on the self-declared resolved_by value (all fleet
    // agents share the same bearer token, so server-side identity is not enforceable).
    // It catches naive/accidental self-approvals; the real control lives on the
    // main-agent side (approval-request-handling skill).
    const target = getApproval(idMatch[1])
    // AGENTCREATEPR2-1119 (Samu 81167): an agent_create request is approved here only by the owner's session (the owner
    // gate above), and only through the decision core with the hash the dashboard showed the owner: never by a plain
    // status write. Rejecting it stays a status write.
    // SCHEDPROPOSAL1126: a schedule_change proposal the same way. VOICEACTION1204: a voice_action proposal too.
    // PLANSWITCHAPPR1229: and a plan_switch request.
    if ((target?.category === AGENT_CREATE_CATEGORY || target?.category === SCHEDULE_CHANGE_CATEGORY || target?.category === VOICE_ACTION_CATEGORY || target?.category === PLAN_SWITCH_CATEGORY) && status === 'approved') {
      const shown = body.content_hash
      if (typeof shown !== 'string' || !/^[0-9a-f]{64}$/.test(shown)) {
        json(res, { error: `content_hash (the hash the owner was shown) is required to approve this ${target.category} request` }, 400)
        return true
      }
      const d = decideApproval({ approvalId: target.id, status: 'approved', evidence: { channel: 'dashboard', mode: 'owner' }, expectedContentHash: shown })
      if (d.outcome !== 'decided') { json(res, { error: `Not approved: ${d.outcome}` }, 409); return true }
      logger.info({ id: target.id }, `${target.category} approved by the owner on the dashboard`)
      // The consumer ran inside decideApproval: an approved change that was not applied is no success (Marveen 19025).
      if (target.category === SCHEDULE_CHANGE_CATEGORY) {
        const outcome = scheduleChangeOutcome(target.id)
        if (outcome !== 'applied') {
          json(res, { error: `Approved, but the change was NOT applied: ${outcome ?? 'no outcome'}`, outcome, approval: d.approval }, outcome?.startsWith('refused:') ? 409 : 500)
          return true
        }
      }
      // VOICEACTION1204 (Geri's review of #3322): likewise an approved text the main agent was not told about. The
      // approval is spent once and nothing delivers it again, so a 200 here would be a false success.
      if (target.category === VOICE_ACTION_CATEGORY) {
        const outcome = voiceActionOutcome(target.id)
        if (outcome !== 'delivered') {
          json(res, { error: `Approved, but the main agent was NOT told: ${outcome ?? 'no outcome'}`, outcome, approval: d.approval }, outcome?.startsWith('refused:') ? 409 : 500)
          return true
        }
      }
      // PLANSWITCHAPPR1229: the re-check ran inside decideApproval; the switches themselves go on in the background.
      if (target.category === PLAN_SWITCH_CATEGORY) {
        const outcome = planSwitchOutcome(target.id)
        if (outcome?.startsWith('refused:')) {
          json(res, { error: `Approved, but no agent was switched: ${outcome}`, outcome, approval: d.approval }, 409)
          return true
        }
        // Neither refused nor consumed: the re-check itself failed and nothing runs, so a 200 would be a false success.
        if (!planSwitchConsumed(target.id)) {
          json(res, { error: `Approved, but no agent was switched: ${outcome ?? 'no outcome'}`, outcome, approval: d.approval }, 500)
          return true
        }
      }
      json(res, d.approval)
      return true
    }
    if (target && resolved_by.trim() === target.agent_id) {
      json(res, { error: 'The requesting agent cannot approve its own request' }, 403)
      return true
    }

    const updated = resolveApproval(idMatch[1], status, resolved_by.trim(), msgId)
    if (!updated) {
      // Either not found or already resolved
      const existing = getApproval(idMatch[1])
      if (!existing) {
        json(res, { error: 'Not found' }, 404)
      } else {
        json(res, { error: `Already resolved as ${existing.status}` }, 409)
      }
      return true
    }

    const approval = getApproval(idMatch[1])
    pushApprovalDecision(approval)
    // VOICEACTION1204: a rejection here is a plain status write (no decision core), so the main agent's short notice
    // is sent from here; it is sent once (the spec row's outcome).
    if (approval?.category === VOICE_ACTION_CATEGORY && approval.status === 'rejected') {
      try { consumeVoiceAction(approval) } catch (err) { logger.error({ id: approval.id, err: err instanceof Error ? err.message : String(err) }, 'voice_action rejection notice failed') }
    }
    logger.info({ id: idMatch[1], status, resolved_by }, 'Approval resolved')
    json(res, approval)
    return true
  }

  return false
}
