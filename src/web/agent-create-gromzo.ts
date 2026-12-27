// AGENTCREATEPR3-1119: an agent_create approval on the owner's Gromzo app, through mxd's decisions verbs
// (GROMZODONTES1030). The server posts the stored spec's own text as an approval row; the owner answers it from a signed
// Gromzo device; a watcher here reads the answer from mxd's store and decides the approval through the core, bound to
// the content hash the posted row showed.
//
// The double spend (Samu's card): mxd spends an approval once (decision_consume), and the core decides once. The order:
//   1. our row pending -> consuming (compare-and-set: one watcher round owns it);
//   2. mxd decision_consume (the category's kind, mxd's hash, the category's gate);
//      a refusal or an error: back to pending, nothing decided, nothing created;
//   3. the core decides (approved, bound to the approval's content hash); decided -> done.
//      mxd spent it but the core did not decide: failed, the main agent is alerted, nothing created.
// A rejection decides through the core directly (mxd has nothing to spend for a rejection).
// Before every post, a capability probe (Samu 81756, 3): an mxd older than the decisions verbs leaves the adapter off,
// loudly; an mxd that cannot be reached now is "not available", never "old".
// VOICEACTION1204: the same post and watcher serve every category in GROMZO_KINDS (agent_create, voice_action); the
// mxd kind/gate and the alert label come from the approval's category, the row text from the category's renderer.
// AGCREATEKIND1204: mxd reserves every kind starting with "agent_" for the agent path and refuses it on the dashboard's
// decision_post (bad_kind), so agent_create is posted as create_agent; our own approval category stays agent_create.
// GROMZOPERMCHG1217: every kind posts title, body and spec_hash (the apps drop a row without a title); permission_change
// joins, rendered only from a stored call the sharing gate would accept (permission-change-spec.ts).
// MCPSENDGRANT3581: email_send joins (issue #3581, the owner's rule: a sub-agent's letter is decided on the Gromzo
// Decisions tab). The row is rendered only from an envelope the server re-hashes to the request's content_hash
// (verifiedEnvelope); the py gate consumes the approval when the agent sends the letter again.
// GCALGROMZOKIND1219: calendar_invite joins, on permission_change's filter (the calendar gate is the same gate, its
// calendar ops) and with its card; the gate consumes the approval on the call sent again.
// GSHAREDFOLDERGATE1219: both are verified by the gate's own render (verifyGateRow), once per post (Samu 105586 S1).
// GSCHEDCHGKIND1223: schedule_change joins, with the text its filing stored (verifiedScheduleChangeText); it is not
// Gromzo-only, and its consumer applies the change.
// GROMZOPERMCHG1217 (slice 3): a category without a kind of its own goes out as the plain card (plain-approval-spec.ts),
// bound to the server's own hash of the request (db.ts plainCardHash), not to the requester's content_hash.
import { decideApproval, getApproval, createAgentMessage, recordApprovalGromzoPost, pendingApprovalGromzoPosts, markApprovalGromzoPostChecked, consumingApprovalGromzoPosts, moveApprovalGromzoPost, resolveApproval, GROMZO_ONLY_APPROVAL_CATEGORIES, OWN_CARD_CATEGORIES, isPlainCardCategory, plainCardHash, STANDING_DECISION_CATEGORIES, GROMZO_DECISION_RESOLVER, unwatchedStandingGromzoPosts, standingApprovalSince, type Approval } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { renderAgentSpec } from './agent-create-spec.js'
import { verifiedAgentSpec } from './approval-teams-card.js'
import { renderVoiceAction, verifiedVoiceAction } from './voice-action-spec.js'
import { SETTING_CHANGE_CATEGORY, renderSettingChange, settingChangeTitle, verifiedSettingChange } from './setting-change-spec.js'
import { SKILL_APPROVE_CATEGORY, skillApproveCardText } from './skill-approve-spec.js'
import { DRIVE_FOLDER_ALLOW_CATEGORY, driveFolderAllowCardText, driveFolderRemoveTitle, verifiedDriveFolderAllow } from './drive-folder-allow-spec.js'
import { ROLE_EXCEPTION_CATEGORY, roleExceptionCardText } from './role-exception-spec.js'
import { DATA_DELETE_CATEGORY, memoryDeleteCardText, memoryDeleteOutdated } from './memory-delete-spec.js'
import { SCHEDULE_CHANGE_CATEGORY, scheduleChangeCardBody, verifiedScheduleChangeText } from './schedule-change-spec.js'
import { storedScheduleChangeDetail } from './schedule-change-detail.js'
import { PERMISSION_CHANGE_CATEGORY, CALENDAR_INVITE_CATEGORY, SUPERSEDED_GATE_BLOCK, permissionChangeTitle, calendarInviteTitle, renderPermissionChange, checkGateRow, isRequesterName, cardAgentChars, type VerifiedPermissionChange } from './permission-change-spec.js'
import { PLAIN_REQUEST_KIND, plainCard, plainCardTitle, type PlainCardRefusal } from './plain-approval-spec.js'
import { verifiedEnvelope, envelopeText } from '../approval-envelope.js'
import { probeDecisions, probeDecisionsAccepts, postDecision, getDecision, consumeDecision, mxdDashCall, DECISION_EXPIRES_IN_MIN_S, DECISION_EXPIRES_IN_MAX_S, type MxdDashCall } from './mxd-dash.js'
import { decisionDeadline, type ApprovalLang } from './approval-texts.js'

/** One category's mxd row: kind and gate (never starting with MXD_RESERVED_KIND_PREFIX), the alert label, what an
 *  alert says did not happen when the request was not approved, and the row's fixed title. */
export interface GromzoKind { kind: string; gate: string; label: string; notDone: string; title: Record<ApprovalLang, string> }
export const GROMZO_KINDS: Readonly<Record<string, GromzoKind>> = {
  agent_create: { kind: 'create_agent', gate: 'create_agent', label: 'agent_create', notDone: 'ügynök NEM jött létre', title: { hu: 'Új ügynök létrehozása', en: 'New agent' } },
  voice_action: { kind: 'voice_action', gate: 'voice_action', label: 'voice_action', notDone: 'a fő ügynök NEM kapta meg a szöveget', title: { hu: 'Javaslat egy beszélgetésből', en: 'A proposal from a conversation' } },
  // the gate consumes the approval when the agent sends the call again; the watcher only spends mxd's row (Samu 45412 e)
  email_send: { kind: 'email_send', gate: 'email_send', label: 'email_send', notDone: 'a levél NEM kapott jóváhagyást', title: { hu: 'Levélküldés', en: 'Send an email' } },
  permission_change: { kind: PERMISSION_CHANGE_CATEGORY, gate: PERMISSION_CHANGE_CATEGORY, label: PERMISSION_CHANGE_CATEGORY, notDone: 'a jogosultság-változás NEM kapott jóváhagyást', title: { hu: permissionChangeTitle('hu'), en: permissionChangeTitle('en') } },
  calendar_invite: { kind: CALENDAR_INVITE_CATEGORY, gate: CALENDAR_INVITE_CATEGORY, label: CALENDAR_INVITE_CATEGORY, notDone: 'a naptár-művelet NEM kapott jóváhagyást', title: { hu: calendarInviteTitle('hu'), en: calendarInviteTitle('en') } },
  // GSETTINGGROMZO1220: approved only here (db.ts GROMZO_ONLY_APPROVAL_CATEGORIES); the consumer writes the setting
  setting_change: { kind: SETTING_CHANGE_CATEGORY, gate: SETTING_CHANGE_CATEGORY, label: SETTING_CHANGE_CATEGORY, notDone: 'a beállítás NEM változott', title: { hu: 'Beállítás módosítása', en: 'Change a setting' } },
  // SKILLAPPROVEGZ1221: approved only here, as setting_change; the consumer puts the quarantined skill live
  skill_approve: { kind: SKILL_APPROVE_CATEGORY, gate: SKILL_APPROVE_CATEGORY, label: SKILL_APPROVE_CATEGORY, notDone: 'a skill NEM élesedett', title: { hu: 'Skill élesítése', en: 'Put a skill live' } },
  // DRIVELISTGZ1221: approved only here, as setting_change; the consumer adds the rows to the Drive gate's list
  drive_folder_allow: { kind: DRIVE_FOLDER_ALLOW_CATEGORY, gate: DRIVE_FOLDER_ALLOW_CATEGORY, label: DRIVE_FOLDER_ALLOW_CATEGORY, notDone: 'a lista NEM változott', title: { hu: 'Drive-lista bővítése', en: 'Extend a Drive list' } },
  // SZEREPTABLAKOD1226: approved only here, as setting_change; the consumer writes the exception to the role table
  role_exception: { kind: ROLE_EXCEPTION_CATEGORY, gate: ROLE_EXCEPTION_CATEGORY, label: ROLE_EXCEPTION_CATEGORY, notDone: 'a kivétel NEM jött létre', title: { hu: 'Kivétel a szereptábla alól', en: 'An exception to the role table' } },
  // GSCHEDCHGKIND1223: also approved elsewhere (the dashboard, the Telegram bot), so not Gromzo-only; the consumer writes the task
  schedule_change: { kind: SCHEDULE_CHANGE_CATEGORY, gate: SCHEDULE_CHANGE_CATEGORY, label: SCHEDULE_CHANGE_CATEGORY, notDone: 'az ütemezett feladat NEM változott', title: { hu: 'Ütemezett feladat módosítása', en: 'Change a scheduled task' } },
  // GROMZOPERMCHG1217 (slice 2): a memory delete, filed by the server; DELETE /api/memories/:id spends the approval
  data_delete: { kind: DATA_DELETE_CATEGORY, gate: DATA_DELETE_CATEGORY, label: DATA_DELETE_CATEGORY, notDone: 'az emlék NEM törlődött', title: { hu: 'Emlék végleges törlése', en: 'Delete a memory for good' } },
} satisfies Record<(typeof OWN_CARD_CATEGORIES)[number], GromzoKind>
const PLAIN_KIND: GromzoKind = { kind: PLAIN_REQUEST_KIND, gate: PLAIN_REQUEST_KIND, label: PLAIN_REQUEST_KIND, notDone: 'a kérés NEM kapott jóváhagyást', title: { hu: plainCardTitle('hu'), en: plainCardTitle('en') } }
/** A category's kind: its own, else the plain card's when it may have one. */
export function gromzoKindOf(category: string | null | undefined): GromzoKind | undefined {
  const c = category ?? ''
  return Object.hasOwn(GROMZO_KINDS, c) ? GROMZO_KINDS[c] : isPlainCardCategory(c) ? PLAIN_KIND : undefined
}
export const GROMZO_DECISION_KIND = GROMZO_KINDS.agent_create.kind
export const GROMZO_DECISION_GATE = GROMZO_KINDS.agent_create.gate
/** mxd's reserved prefix (the agent path's kinds): a dashboard post or consume with it is refused here, before mxd. */
export const MXD_RESERVED_KIND_PREFIX = 'agent_'
export function mxdKindAllowed(kind: string): boolean { return !kind.startsWith(MXD_RESERVED_KIND_PREFIX) }
/** GSCHEDCHGKIND1223: mxd's limit of one row (decisions.rs MAX_ROW_BYTES; past it the post is refused as too_large) and
 *  the size it checks: the UTF-8 bytes of every field name and value and of an approval row's two options. */
export const MXD_ROW_MAX_BYTES = 32 * 1024
export function gromzoRowBytes(fields: Record<string, string>): number {
  return ['approve', 'reject', ...Object.entries(fields).flat()].reduce((n, s) => n + Buffer.byteLength(s, 'utf8'), 0)
}
/** The consume answers that mean "mxd could not be asked now" (a socket error or timeout is reported as unreachable;
 *  unavailable is mxd's own "decisions not available"): retried. Every other code fails the row. */
export const GROMZO_TRANSIENT_CONSUME_CODES: ReadonlySet<string> = new Set(['unreachable', 'timeout', 'unavailable'])

/** Why a request gets no plain card, null when it does: plainCard's reasons, and a card over mxd's row limit. */
export function plainCardRefusal(approval: Approval, lang: ApprovalLang): PlainCardRefusal | 'too_long' | null {
  const card = plainCard(approval, lang)
  if ('refusal' in card) return card.refusal
  return gromzoRowBytes({ title: plainCardTitle(lang), body: card.text, spec_hash: plainCardHash(approval) }) > MXD_ROW_MAX_BYTES ? 'too_long' : null
}

export interface GromzoDecisionDeps {
  call: MxdDashCall
  alert: (text: string) => void
}
const defaultDeps: GromzoDecisionDeps = {
  call: (r) => mxdDashCall(r),
  alert: (text) => { try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'Gromzo approval alert failed') } },
}

export type GromzoPostOutcome = 'posted' | 'old_mxd' | 'unavailable' | 'not_verifiable' | 'refused' | 'reserved_kind' | 'expired'

/** The row text of a request whose stored spec still hashes to its content hash; null when it cannot be verified.
 *  [rowClosesAt]: when mxd closes the row (its expires_in), if that comes before the request's own timeout_at, the card's
 *  deadline says that moment (GEMAILDEADLINE1220, Dani 47572 (1)). [gate]: a permission_change or calendar_invite
 *  request's call as the gate verified it (verifyGateRow, run once by the post), null when it did not verify. */
function gromzoRowText(approval: Approval, lang: ApprovalLang, rowClosesAt?: number, gate?: VerifiedPermissionChange | null): string | null {
  if (isPlainCardCategory(approval.category)) {
    const card = plainCard(approval, lang, rowClosesAt)
    return 'text' in card ? card.text : null
  }
  if (!approval.content_hash) return null
  const deadlineAt = approval.timeout_at != null && rowClosesAt != null ? Math.min(approval.timeout_at, rowClosesAt) : approval.timeout_at
  if (approval.category === 'agent_create') {
    const spec = verifiedAgentSpec(approval)
    if (!spec) return null
    // GDECSTALECORE1218: the deadline on the card only (the stored description and the Slack/Teams text stay as they are)
    const deadline = decisionDeadline(deadlineAt, lang)
    return renderAgentSpec(spec, approval.content_hash, lang) + (deadline ? `\n\n${deadline}` : '')
  }
  if (approval.category === 'voice_action') {
    const spec = verifiedVoiceAction(approval)
    // GEMAILDEADLINE1220 (Samu 105499 3): the deadline here too, the request lives 24 hours
    const deadline = decisionDeadline(deadlineAt, lang)
    return spec ? renderVoiceAction(spec, approval.content_hash, lang) + (deadline ? `\n\n${deadline}` : '') : null
  }
  if (approval.category === SETTING_CHANGE_CATEGORY) {
    const spec = verifiedSettingChange(approval)
    const deadline = decisionDeadline(deadlineAt, lang)
    return spec ? renderSettingChange(spec, approval.content_hash, lang) + (deadline ? `\n\n${deadline}` : '') : null
  }
  if (approval.category === SKILL_APPROVE_CATEGORY) {
    // the quarantined skill is read now and must still hash to the request's skill hash (skillApproveCardText)
    const text = skillApproveCardText(approval, lang)
    const deadline = decisionDeadline(deadlineAt, lang)
    return text ? text + (deadline ? `\n\n${deadline}` : '') : null
  }
  if (approval.category === DRIVE_FOLDER_ALLOW_CATEGORY) {
    // rendered again from the verified stored spec, never from the approval row's description
    const text = driveFolderAllowCardText(approval, lang)
    const deadline = decisionDeadline(deadlineAt, lang)
    return text ? text + (deadline ? `\n\n${deadline}` : '') : null
  }
  if (approval.category === ROLE_EXCEPTION_CATEGORY) {
    // rendered again from the verified stored spec, as drive_folder_allow
    const text = roleExceptionCardText(approval, lang)
    const deadline = decisionDeadline(deadlineAt, lang)
    return text ? text + (deadline ? `\n\n${deadline}` : '') : null
  }
  if (approval.category === DATA_DELETE_CATEGORY) {
    // the memory is read now and must still hash to the request's content hash
    const text = memoryDeleteCardText(approval, lang)
    const deadline = decisionDeadline(deadlineAt, lang)
    return text ? text + (deadline ? `\n\n${deadline}` : '') : null
  }
  if (approval.category === SCHEDULE_CHANGE_CATEGORY) {
    const text = verifiedScheduleChangeText(approval)
    return text ? scheduleChangeCardBody(text, deadlineAt, lang) : null
  }
  if (approval.category === PERMISSION_CHANGE_CATEGORY) {
    return gate ? renderPermissionChange(gate, lang) : null
  }
  if (approval.category === CALENDAR_INVITE_CATEGORY) {
    return gate ? renderPermissionChange({ ...gate, timeoutAt: deadlineAt ?? null }, lang) : null
  }
  if (approval.category === 'email_send') {
    // the requester's name stands above the letter, so only an agent-name requester (as on a permission_change card)
    if (!isRequesterName(approval.agent_id)) return null
    const env = verifiedEnvelope(approval)
    // GEMAILDEADLINE1220: the deadline on the card only, as on agent_create (the stored description, the envelope hash
    // and the Slack/Teams text stay as they are)
    const deadline = decisionDeadline(deadlineAt, lang)
    return env ? `${lang === 'hu' ? 'Kérte' : 'Requested by'}: ${approval.agent_id}\n${envelopeText(env, approval.content_hash, lang)}` + (deadline ? `\n\n${deadline}` : '') : null
  }
  return null
}

/** GSETTINGGROMZO1220 (Samu 6430191578 4): where a request the Gromzo app did not decide can still be decided. A
 *  Gromzo-only one (db.ts GROMZO_ONLY_APPROVAL_CATEGORIES) is never approved on the dashboard. Its card did not go out:
 *  filed again, the open request's card is posted again (routes/approvals.ts repostIfNeverPosted). Its card went out
 *  but cannot be used: the dashboard can still reject it, and then it can be filed again. */
function decideElsewhere(category: string | null | undefined, cardWentOut: boolean, dashboard: string): string {
  if (!GROMZO_ONLY_APPROVAL_CATEGORIES.has(category ?? '')) return dashboard
  return cardWentOut
    ? 'Ez a kérés csak a Gromzo-appban hagyható jóvá, a dashboardon nem: ha még kell, a dashboardon utasítsd el, és add be újra.'
    : 'Ez a kérés csak a Gromzo-appban hagyható jóvá, a dashboardon nem: ha még kell, add be újra, és a nyitott kérés kártyája újra megpróbál kimenni.'
}

/** GPERMCHGSILENT1218: a request that cannot be verified does not reach the Gromzo app. Always one log line; the main
 *  agent is alerted only when this install takes Gromzo decisions now (the capability probe says ready; Samu 103051: an
 *  install without a reachable mxd, or with an old one, stays as it was, log only). Once per request: a post runs once
 *  per filed request, and a row that was never posted is never read by the watcher. Only plain values go into the
 *  text: the id (the server's), the category and the requester when each is a plain name. */
async function notVerifiable(approval: Approval, deps: GromzoDecisionDeps, transient = false): Promise<'not_verifiable'> {
  const category = /^[a-z0-9_]{1,64}$/.test(approval.category) ? approval.category : '(ismeretlen)'
  const label = gromzoKindOf(approval.category)?.label ?? category
  const noPayload = (approval.category === PERMISSION_CHANGE_CATEGORY || approval.category === CALENDAR_INVITE_CATEGORY || approval.category === 'email_send') && approval.action_payload == null
  const requester = isRequesterName(approval.agent_id) ? approval.agent_id : '(nem azonosítható)'
  logger.warn({ approvalId: approval.id, category, noPayload, transient }, `${label}: the request cannot be verified; not posted to the Gromzo app (the dashboard decides)`)
  if (await probeDecisions(deps.call) !== 'ready') return 'not_verifiable'
  // GGATEPOSTRETRY1220 (Samu 105620): a renderer failure says so, not that the stored data is wrong; the same request
  // filed again (the same files) is handed back and posted again (repostIfNeverPosted)
  const outdated = memoryDeleteOutdated(approval)
  const why = transient
    ? 'a kapu-ellenőrzés átmenetileg nem futott le (a renderelő foglalt volt, nem válaszolt időben, vagy nincs python3); ha az ügynök ugyanezt a kérést ugyanazokkal a fájlokkal újra beadja, a kártya újra megpróbál kimenni'
    : noPayload
      ? 'payload nélkül jött be (az approval-request --payload-file nélkül futott), ezért a kapu összefoglalója nem igazolható'
      : outdated
        ? 'az emlék a kérés óta megváltozott vagy már nincs meg'
        : 'a tárolt adata nem igazolható a horgonyhoz (a payload, a hash vagy a leírás nem a kapu formája)'
  deps.alert(`[${label}] A kérés (${approval.id}, ${category}, kérő: ${requester}) NEM jelent meg a Gromzo-appban: ${why}. ${decideElsewhere(approval.category, false, outdated ? 'A kérés már nem használható, jóváhagyva sem törölne: ha a törlés még kell, új kérés kell.' : 'A dashboardon dönthető el.')}`)
  return 'not_verifiable'
}

/** Posts the approval to the owner's Gromzo app. Never throws; the outcome says why it did not go out. [filed]: a
 *  permission_change / calendar_invite request's call as POST /api/approvals verified it a moment ago (GGATEPOSTRETRY1220,
 *  Samu 105620): the post builds on it without a second render, when it is this row's (requester, category, block). */
export async function postApprovalToGromzo(approval: Approval, lang: ApprovalLang, deps: GromzoDecisionDeps = defaultDeps, filed?: VerifiedPermissionChange): Promise<GromzoPostOutcome> {
  const k = gromzoKindOf(approval.category)
  // what the posted row, and the decision on it, is bound to
  const specHash = isPlainCardCategory(approval.category) ? plainCardHash(approval) : approval.content_hash
  const label = k?.label ?? approval.category
  try {
    if (!k) return await notVerifiable(approval, deps)
    if (!mxdKindAllowed(k.kind) || !mxdKindAllowed(k.gate)) {
      logger.error({ approvalId: approval.id, kind: k.kind, gate: k.gate }, `${label}: the mxd kind is reserved for the agent path; not posted (the dashboard decides)`)
      return 'reserved_kind'
    }
    // Samu 105586 S1: ONE gate render per post (one python start), none when the filing's own check is given and is this
    // row's (GGATEPOSTRETRY1220); the first text and the rowClosesAt one below are both built from this result
    const gateKind = approval.category === PERMISSION_CHANGE_CATEGORY || approval.category === CALENDAR_INVITE_CATEGORY
    const fromFiling = gateKind && filed && filed.agent === approval.agent_id && filed.category === approval.category
      && (approval.action_description ?? '').includes(filed.block)
    const check = !gateKind ? { verified: null, transient: false }
      : fromFiling ? { verified: { ...filed, timeoutAt: approval.timeout_at ?? null }, transient: false } : await checkGateRow(approval)
    const gate = check.verified
    const text = gromzoRowText(approval, lang, undefined, gate)
    if (!text || !specHash) return await notVerifiable(approval, deps, check.transient)
    const { cap, expiresIn: takesExpiry, detail: takesDetail } = await probeDecisionsAccepts(deps.call)
    if (cap === 'old_mxd') {
      logger.error({ approvalId: approval.id }, `${label}: this mxd has no decisions verbs (older than 84ef8fe): the Gromzo approval is OFF, decide on the dashboard`)
      deps.alert(`[${label}] A Gromzo-jóváhagyás nem érhető el: a telepített mxd régebbi a döntés-igéknél (84ef8fe). A kérés: ${approval.id}. ${decideElsewhere(approval.category, false, 'A dashboardon dönthető el.')}`)
      return 'old_mxd'
    }
    if (cap === 'unavailable') {
      logger.warn({ approvalId: approval.id }, `${label}: mxd is not reachable now; the Gromzo approval was not posted (the dashboard decides)`)
      return 'unavailable'
    }
    // GDECSTALECORE1218: the row lives as long as the request (Samu 45733 2, 46567 1). An mxd that takes it gets the
    // request's remaining time; under mxd's minimum the request is expired (no row, never the no-expiry branch below);
    // past mxd's maximum the row closes first (the request outlives it, never the other way). An mxd without the field
    // gets the row as today, without an expiry, and says so in the log.
    let expiresIn: number | undefined
    let body = text
    if (takesExpiry && approval.timeout_at != null) {
      const now = Math.floor(Date.now() / 1000)
      const left = approval.timeout_at - now
      if (left < DECISION_EXPIRES_IN_MIN_S) {
        resolveApproval(approval.id, 'timeout', 'gromzo_post_expired')
        logger.warn({ approvalId: approval.id, left }, `${label}: the request has under ${DECISION_EXPIRES_IN_MIN_S} s left; not posted, expired`)
        return 'expired'
      }
      expiresIn = Math.min(left, DECISION_EXPIRES_IN_MAX_S)
      // the row closes first: the card says when (the same verified text, only the deadline moment differs)
      if (expiresIn < left) body = gromzoRowText(approval, lang, now + expiresIn, gate) ?? text
    } else {
      logger.warn({ approvalId: approval.id, takesExpiry, timeoutAt: approval.timeout_at }, `${label}: the Gromzo row is posted without its own expiry (the mxd does not take expires_in, or the request has no timeout)`)
    }
    // a setting_change has one title per key (AGENTTOKENS1104)
    const setting = verifiedSettingChange(approval)
    const fields = {
      title: setting ? settingChangeTitle(setting, lang) : driveFolderRemoveTitle(verifiedDriveFolderAllow(approval), lang) ?? k.title[lang],
      body,
      spec_hash: specHash,
    }
    // GAPPRDETSRV1223: only to an mxd that takes it, and only while its hash fits on the row: the card is whole without it
    const detail = takesDetail && approval.category === SCHEDULE_CHANGE_CATEGORY ? storedScheduleChangeDetail(approval.id) : null
    const withDetail = detail && { ...fields, detail_sha256: detail.sha256 }
    const attached = withDetail && gromzoRowBytes(withDetail) <= MXD_ROW_MAX_BYTES
      ? await postDecision(deps.call, approval.id, k.kind, withDetail, expiresIn, detail.bytes)
      : null
    // Refused with the attachment: once more without it. Only when mxd said no: a dropped call throws, and bad_reply
    // is an ok without its hash; after either of those the row may stand already.
    const refused = attached && !attached.ok && attached.code !== 'bad_reply'
    if (refused) logger.warn({ approvalId: approval.id, code: attached.code }, `${label}: mxd refused the approval row with its attachment; posting it without`)
    const r = attached && !refused ? attached : await postDecision(deps.call, approval.id, k.kind, fields, expiresIn)
    if (!r.ok) {
      logger.warn({ approvalId: approval.id, code: r.code }, `${label}: mxd refused the Gromzo approval row (the dashboard decides)`)
      // GROMZOWATCHROT1224: mxd has no room for one more card, so filing a Gromzo-only request again does not help yet
      const noRoom = r.code === 'full' && GROMZO_ONLY_APPROVAL_CATEGORIES.has(approval.category)
        ? ' Az mxd-ben betelt a kártyák helye: amíg nem szabadul fel, ez a kérés sehol nem hagyható jóvá, és újra beadni is csak utána érdemes.' : ''
      deps.alert(`[${label}] Az mxd visszautasította a Gromzo-jóváhagyás kiküldését (${r.code}), ezért a kérés (${approval.id}) nem jelent meg a Gromzo-appban. ${decideElsewhere(approval.category, false, 'A dashboardon dönthető el.')}${noRoom}`)
      return 'refused'
    }
    recordApprovalGromzoPost(approval.id, r.hash, specHash)
    logger.info({ approvalId: approval.id }, `${label} approval posted to the owner's Gromzo app`)
    return 'posted'
  } catch (err) {
    logger.error({ approvalId: approval.id, err: err instanceof Error ? err.message : String(err) }, `${label}: the Gromzo post failed`)
    return 'unavailable'
  }
}
/** The agent_create name of the post (routes/approvals.ts and its tests). */
export const postAgentCreateToGromzo = postApprovalToGromzo

export type GromzoTickResult = { approvalId: string; outcome: string }

/** LATEREJECT1224: what a standing permission's request is about, for an alert: the agent's own words, marked so, on one
 *  line, cut, without control or invisible characters, brackets and quotes (none of it may read as the server's text). */
const AGENT_WORDS_MAX = 200
function agentWords(a: Approval): string {
  const chars = cardAgentChars(a.action_description.replace(/\s+/g, ' ').replace(/[[\]<>"]/g, "'").trim())
  return `Mire szólt, az ügynök szavaival (nem ellenőrzött): "${chars.slice(0, AGENT_WORDS_MAX).join('')}${chars.length > AGENT_WORDS_MAX ? '...' : ''}"`
}

/** LATEREJECT1224: the owner's no to a standing permission, recorded after its request had closed ([late]), or by a round
 *  that stopped before it said so (whether the request was still open then is not known, so not claimed). It says what the two
 *  gates read now: an approval of a later second than the no (given after an interrupted round) is in force. */
function lateRejectionAlert(label: string, a: Approval, late: boolean): string {
  const newer = standingApprovalSince(a)
  const now = !newer ? 'erre az állandó engedély nem él.'
    : newer.resolved_at > a.resolved_at! ? `utána viszont ugyanerre jóváhagyás született (${newer.id}), ezért az állandó engedély él.`
      : `erre az állandó engedély nem él. Ugyanerre a kérés beadása óta jóváhagyás is született (${newer.id}), azt ez az elutasítás visszavonta: kérdezd meg a gazdát, melyik döntést akarja, és ha az engedély kell, új kérést kell beadni.`
  return `[${label}] A gazda a Gromzóban elutasított egy állandó engedélyre szóló kérést (${a.id})${late ? ', amely a válasz beolvasásakor már nem volt nyitva' : '; a rögzítése után a kör félbeszakadt, ezért csak most szólok'}. Az elutasítást rögzítettem: ${now} ${agentWords(a)}`
}

/** One watcher round over the pending rows: reads each answer from mxd and decides (see the order above). */
export async function gromzoDecisionTick(deps: GromzoDecisionDeps = defaultDeps): Promise<GromzoTickResult[]> {
  const out: GromzoTickResult[] = []
  for (const row of unwatchedStandingGromzoPosts()) {
    if (moveApprovalGromzoPost(row.approval_id, 'pending', 'expired', 'watch_ended')) logger.warn({ approvalId: row.approval_id, category: row.category }, "a standing permission's Gromzo card is no longer watched and no answer was read; an earlier permission stays as it was")
  }
  for (const row of pendingApprovalGromzoPosts()) {
    const id = row.approval_id
    // GROMZOWATCHROT1224: first, whatever comes of the row, so none stays at the head of the next round (unknown category,
    // unreachable mxd). A failed mark costs the row its turn order only, never its reading.
    try { markApprovalGromzoPostChecked(id) } catch (err) {
      logger.warn({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'the Gromzo watcher could not mark a row as checked; it is read all the same')
    }
    const k = gromzoKindOf(row.category)
    // a row of a category without a kind map entry is never decided from (nothing posts one)
    if (!k) { out.push({ approvalId: id, outcome: 'unknown_category' }); continue }
    let got
    try { got = await getDecision(deps.call, id) } catch { out.push({ approvalId: id, outcome: 'unreachable' }); continue }
    // GDECSTALECORE1218 (Samu 45733 3, 45776): the request's time is checked after mxd's answer is read, for every kind.
    // An expired request's row is still read (an mxd without expires_in keeps it answerable), and never spent.
    // A request already timed out (the sweep, or a PATCH before its timeout_at: Dani 6421956631) is expired whatever its time.
    const expired = row.approval_status !== 'pending' || (row.timeout_at != null && row.timeout_at <= Math.floor(Date.now() / 1000))
    if (!got.ok) {
      // mxd dropped the row (its own expiry and prune): nothing more can come for an expired request
      if (expired && got.code === 'unknown_id') {
        // LATEREJECT1224: an answer mxd dropped before it was read could have been the owner's no to a standing permission
        const undecided = getApproval(id)
        if (moveApprovalGromzoPost(id, 'pending', 'expired', 'gone') && undecided && STANDING_DECISION_CATEGORIES.includes(undecided.category) && (undecided.status === 'pending' || undecided.status === 'timeout')) {
          deps.alert(`[${k.label}] Egy állandó engedélyre szóló, lejárt kérés (${id}) Gromzo-kártyája eltűnt az mxd-ből, mielőtt a választ beolvastam volna, ezért nem tudom, válaszolt-e rá a gazda. Ha elutasította, az nincs rögzítve, és a korábbi engedély, ha volt, tovább él: kérdezd meg a gazdát. ${agentWords(undecided)}`)
        }
        out.push({ approvalId: id, outcome: 'expired_gone' }); continue
      }
      out.push({ approvalId: id, outcome: `get_${got.code}` }); continue
    }
    if (got.state === 'open') { out.push({ approvalId: id, outcome: expired ? 'expired_open' : 'open' }); continue }
    if (got.hash !== row.mxd_hash) {
      // the row mxd answered is not the one we posted: never decide from it
      moveApprovalGromzoPost(id, 'pending', 'failed', 'hash_mismatch')
      deps.alert(`[${k.label}] A Gromzo-válasz (${id}) nem az általunk kiküldött sorra jött (hash-eltérés); nem döntöttem.`)
      out.push({ approvalId: id, outcome: 'hash_mismatch' })
      continue
    }
    if (got.state === 'expired') {
      // GDASHREPOSTEXPIRED1220: mxd closed the row unanswered, nothing more can come from it. A request still open here
      // (its row closed first: mxd's 7-day cap) can no longer be decided in the app; said once. Only our own row
      // (GDASHEXPIREDHASH1220, Samu 106347): a foreign hash is a mismatch above, never closed as expired.
      if (moveApprovalGromzoPost(id, 'pending', 'expired', 'mxd_expired') && !expired) {
        deps.alert(`[${k.label}] A kérés (${id}) Gromzo-kártyája lejárt az mxd-ben, a kérés viszont még nyitott: a Gromzo-appban már nem dönthető el. ${decideElsewhere(row.category, true, 'A dashboardon dönthető el.')}`)
      }
      out.push({ approvalId: id, outcome: expired ? 'expired_closed' : 'mxd_expired' })
      continue
    }
    if (got.choice === 'reject') {
      const before = getApproval(id)
      const d = decideApproval({ approvalId: id, status: 'rejected', evidence: { channel: 'gromzo', mode: 'decision' } })
      // LATEREJECT1224: a no recorded on a request that had closed unanswered, or recorded by a round that stopped before
      // it closed the card (then the request is already rejected by this watcher): the alert goes out with the card's close.
      const late = before?.status === 'timeout' && d.outcome === 'decided'
      const interrupted = before?.status === 'rejected' && before.resolved_by === GROMZO_DECISION_RESOLVER
      if (late) logger.warn({ approvalId: id, closedBy: before.resolved_by, closedAt: before.resolved_at }, `${k.label}: the owner's rejection is recorded on a request that had already closed`)
      const closed = moveApprovalGromzoPost(id, 'pending', 'done', `rejected:${d.outcome}`)
      if (closed && d.approval && STANDING_DECISION_CATEGORIES.includes(d.approval.category) && (late || interrupted)) deps.alert(lateRejectionAlert(k.label, d.approval, late))
      // GROMZOREJECTSILENT1220 (Samu 105655 1, Dani 105664): the request was approved outside Gromzo first, so the approval
      // stands and may already have run; the owner's no on the card is said once. Read after the decision, not from the
      // row: the other channel may have decided while mxd was asked.
      if (closed && d.outcome === 'not_pending' && getApproval(id)?.status === 'approved') {
        deps.alert(`[${k.label}] A gazda a Gromzóban elutasított egy kérést (${id}), amelyet a Gromzón kívül (például a dashboardon) már jóváhagytak. A jóváhagyás marad, az elutasítás nem vonta vissza: nézd meg, lefutott-e már, és kérdezd meg a gazdát, melyik döntés él.`)
      }
      out.push({ approvalId: id, outcome: `rejected:${d.outcome}` })
      continue
    }
    if (got.choice !== 'approve') { out.push({ approvalId: id, outcome: 'unknown_choice' }); continue }
    if (expired) {
      // the owner approved a request whose time was up: mxd's answer is not spent, nothing runs; said once
      if (moveApprovalGromzoPost(id, 'pending', 'expired', 'approved_after_expiry')) {
        // GROMZOWITHDRAW1220 (Samu 105620 3, Marveen 105648): the alert names why the request closed. A request the gate
        // replaced did not run out, its new request has its own card; one decided outside Gromzo keeps that decision.
        const status = row.approval_status
        deps.alert(status === 'approved' || status === 'rejected'
          ? `[${k.label}] A gazda egy már eldöntött kérés kártyáját (${id}) hagyta jóvá a Gromzóban: a kérést a Gromzón kívül (például a dashboardon) már ${status === 'approved' ? 'jóváhagyták' : 'elutasították'}, és ez a döntés marad. A Gromzo-választ nem használtam fel.`
          : row.approval_resolved_by === SUPERSEDED_GATE_BLOCK
          ? `[${k.label}] A gazda egy lecserélt kérés régi kártyáját (${id}) hagyta jóvá a Gromzóban: ugyanerre a hívásra a kapu friss blokkjával új kérés került a helyére, az a saját kártyáján dönthető. Ezt nem hajtottam végre: ${k.notDone}.`
          : `[${k.label}] A gazda egy már lejárt kérést (${id}) hagyott jóvá a Gromzóban; nem hajtottam végre: ${k.notDone}. Ha még kell, kérd újra.`)
      }
      out.push({ approvalId: id, outcome: 'expired_approved' })
      continue
    }
    // Known gap (Dani 6421956631): a request that times out between the check above and decideApproval below is still
    // spent at mxd; the core then refuses it (not pending), so nothing runs.
    // 1. ours: pending -> consuming
    if (!moveApprovalGromzoPost(id, 'pending', 'consuming')) { out.push({ approvalId: id, outcome: 'taken' }); continue }
    // 2. mxd spends it
    let spent
    try { spent = await consumeDecision(deps.call, k.kind, row.mxd_hash, k.gate) } catch { spent = { ok: false as const, code: 'unreachable' } }
    if (!spent.ok) {
      // Dani N1 / Samu 81811: only a known transient answer is retried (back to pending); any other refusal
      // (already_consumed: mxd spent it and the reply was lost; expired; not_found; kind_mismatch; an unknown code) can
      // never succeed later, so it fails loudly instead of repeating every round in silence.
      if (GROMZO_TRANSIENT_CONSUME_CODES.has(spent.code)) {
        moveApprovalGromzoPost(id, 'consuming', 'pending', `consume_${spent.code}`)
        logger.warn({ approvalId: id, code: spent.code }, `${k.label}: mxd could not be asked to spend the Gromzo approval now; nothing decided, it stays pending`)
      } else {
        moveApprovalGromzoPost(id, 'consuming', 'failed', `consume_${spent.code}`)
        deps.alert(`[${k.label}] A Gromzo-jóváhagyást az mxd nem költötte el (${spent.code}), ezért a kérést (${id}) nem hagytam jóvá: ${k.notDone}. ${decideElsewhere(row.category, true, 'Nézd meg a dashboardon, és ha kell, döntsd el ott.')}`)
      }
      out.push({ approvalId: id, outcome: `consume_${spent.code}` })
      continue
    }
    // 3. the core decides, bound to the content hash the posted row showed (never the approval's current one)
    let outcome = 'not_found'
    try {
      outcome = decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: row.spec_hash }).outcome
    } catch (err) { outcome = `error:${err instanceof Error ? err.message : String(err)}` }
    if (outcome === 'decided') {
      moveApprovalGromzoPost(id, 'consuming', 'done', 'approved')
      out.push({ approvalId: id, outcome: 'approved' })
    } else {
      moveApprovalGromzoPost(id, 'consuming', 'failed', `commit_${outcome}`)
      // Samu 81801: a request the owner already decided elsewhere (the dashboard, another channel) is named as such
      deps.alert(outcome === 'not_pending'
        ? `[${k.label}] A Gromzo-jóváhagyást az mxd elköltötte, de a kérésről (${id}) közben már máshol (dashboard vagy másik csatorna) döntöttek; ez a Gromzo-válasz nem hozott létre semmit.`
        : `[${k.label}] A Gromzo-jóváhagyást az mxd elköltötte, de a kérést (${id}) nem tudtam jóváhagyni (${outcome}): ${k.notDone}. ${decideElsewhere(row.category, true, 'Nézd meg a dashboardon.')}`)
      out.push({ approvalId: id, outcome: `commit_${outcome}` })
    }
  }
  return out
}

/** At the watcher's start (Samu 81801): a row left in "consuming" (the server stopped between mxd's consume and the
 *  commit) is never resumed: mxd may have spent the owner's answer already, and the request was not decided. It goes to
 *  failed (interrupted), and the main agent is alerted, as a failed commit is. Nothing is created. */
export function sweepGromzoConsumingOnStart(deps: GromzoDecisionDeps = defaultDeps): string[] {
  const swept: string[] = []
  for (const row of consumingApprovalGromzoPosts()) {
    if (!moveApprovalGromzoPost(row.approval_id, 'consuming', 'failed', 'interrupted')) continue
    swept.push(row.approval_id)
    const k = gromzoKindOf(row.category) ?? { label: row.category ?? 'gromzo', notDone: 'semmi nem lett jóváhagyva' }
    deps.alert(`[${k.label}] A Gromzo-jóváhagyás feldolgozása (${row.approval_id}) megszakadt (újraindulás az mxd-költés és a jóváhagyás között): ${k.notDone}. ${decideElsewhere(row.category, true, 'Nézd meg a dashboardon, és ha kell, kérd újra.')}`)
  }
  return swept
}

const TICK_MS = 15_000
let timer: ReturnType<typeof setTimeout> | null = null
/** Starts the watcher (server start): one round every 15 s while the server runs; a round that throws is logged. */
export function startGromzoDecisionWatch(deps: GromzoDecisionDeps = defaultDeps): void {
  if (timer) return
  try { sweepGromzoConsumingOnStart(deps) } catch (err) { logger.error({ err: err instanceof Error ? err.message : String(err) }, 'agent_create Gromzo start-up sweep failed') }
  const loop = () => {
    timer = setTimeout(async () => {
      try { await gromzoDecisionTick(deps) } catch (err) { logger.error({ err: err instanceof Error ? err.message : String(err) }, 'agent_create Gromzo watcher round failed') }
      loop()
    }, TICK_MS)
    timer.unref?.()
  }
  loop()
}
export function stopGromzoDecisionWatchForTest(): void { if (timer) clearTimeout(timer); timer = null }
