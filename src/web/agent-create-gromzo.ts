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
// GPERMCHGQUOTESRV1218: a permission_change row may carry two more fields (body_verified, agent_text) after the three,
// only behind GromzoDecisionDeps.permissionQuoteFields (off: an older iOS app draws every unknown field, Samu 103083), and
// only when the row stays within mxd's row limit (else the three go, logged; Samu 103080).
import { decideApproval, createAgentMessage, recordApprovalGromzoPost, pendingApprovalGromzoPosts, consumingApprovalGromzoPosts, moveApprovalGromzoPost, type Approval } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { renderAgentSpec } from './agent-create-spec.js'
import { verifiedAgentSpec } from './approval-teams-card.js'
import { renderVoiceAction, verifiedVoiceAction } from './voice-action-spec.js'
import { PERMISSION_CHANGE_CATEGORY, permissionChangeTitle, renderPermissionChange, permissionChangeFields, verifiedPermissionChange, isRequesterName } from './permission-change-spec.js'
import { verifiedEnvelope, envelopeText } from '../approval-envelope.js'
import { probeDecisions, postDecision, getDecision, consumeDecision, mxdDashCall, type MxdDashCall } from './mxd-dash.js'
import type { ApprovalLang } from './approval-texts.js'

/** One category's mxd row: kind and gate (never starting with MXD_RESERVED_KIND_PREFIX), the alert label, what an
 *  alert says did not happen when the request was not approved, and the row's fixed title. */
export interface GromzoKind { kind: string; gate: string; label: string; notDone: string; title: Record<ApprovalLang, string> }
export const GROMZO_KINDS: Readonly<Record<string, GromzoKind>> = {
  agent_create: { kind: 'create_agent', gate: 'create_agent', label: 'agent_create', notDone: 'ügynök NEM jött létre', title: { hu: 'Új ügynök létrehozása', en: 'New agent' } },
  voice_action: { kind: 'voice_action', gate: 'voice_action', label: 'voice_action', notDone: 'a fő ügynök NEM kapta meg a szöveget', title: { hu: 'Javaslat egy beszélgetésből', en: 'A proposal from a conversation' } },
  // the gate consumes the approval when the agent sends the call again; the watcher only spends mxd's row (Samu 45412 e)
  email_send: { kind: 'email_send', gate: 'email_send', label: 'email_send', notDone: 'a levél NEM kapott jóváhagyást', title: { hu: 'Levélküldés', en: 'Send an email' } },
  permission_change: { kind: PERMISSION_CHANGE_CATEGORY, gate: PERMISSION_CHANGE_CATEGORY, label: PERMISSION_CHANGE_CATEGORY, notDone: 'a jogosultság-változás NEM kapott jóváhagyást', title: { hu: permissionChangeTitle('hu'), en: permissionChangeTitle('en') } },
}
export const GROMZO_DECISION_KIND = GROMZO_KINDS.agent_create.kind
export const GROMZO_DECISION_GATE = GROMZO_KINDS.agent_create.gate
/** mxd's reserved prefix (the agent path's kinds): a dashboard post or consume with it is refused here, before mxd. */
export const MXD_RESERVED_KIND_PREFIX = 'agent_'
export function mxdKindAllowed(kind: string): boolean { return !kind.startsWith(MXD_RESERVED_KIND_PREFIX) }
/** The consume answers that mean "mxd could not be asked now" (a socket error or timeout is reported as unreachable;
 *  unavailable is mxd's own "decisions not available"): retried. Every other code fails the row. */
export const GROMZO_TRANSIENT_CONSUME_CODES: ReadonlySet<string> = new Set(['unreachable', 'timeout', 'unavailable'])

export interface GromzoDecisionDeps {
  call: MxdDashCall
  alert: (text: string) => void
  /** GPERMCHGQUOTESRV1218: post the permission_change row's body_verified and agent_text fields. Off unless set: nothing
   *  sets it in production yet (how the server learns the apps draw them is a later PR, after the app measurements). */
  permissionQuoteFields?: boolean
}
const defaultDeps: GromzoDecisionDeps = {
  call: (r) => mxdDashCall(r),
  alert: (text) => { try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'Gromzo approval alert failed') } },
}

export type GromzoPostOutcome = 'posted' | 'old_mxd' | 'unavailable' | 'not_verifiable' | 'refused' | 'reserved_kind'

/** mxd's row limit (MAX_ROW_BYTES = 32 * 1024 in mxd's src/decisions.rs, main 71eae32): mxd sums the UTF-8 bytes of
 *  every field's key and value and of the row's options (an approval row's default "approve" and "reject"), and refuses
 *  a row over it (too_large). */
export const MXD_ROW_MAX_BYTES = 32 * 1024
const MXD_APPROVAL_OPTIONS = ['approve', 'reject']
/** A row's size as mxd counts it (bytes, never characters). */
export function mxdRowBytes(fields: Record<string, string>): number {
  let n = MXD_APPROVAL_OPTIONS.reduce((m, o) => m + Buffer.byteLength(o, 'utf8'), 0)
  for (const [k, v] of Object.entries(fields)) n += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8')
  return n
}

/** The row text of a request whose stored spec still hashes to its content hash, and a permission_change row's extra
 *  fields; null when it cannot be verified. */
function gromzoRowText(approval: Approval, lang: ApprovalLang): { body: string; extra?: Record<string, string> } | null {
  if (!approval.content_hash) return null
  if (approval.category === 'agent_create') {
    const spec = verifiedAgentSpec(approval)
    return spec ? { body: renderAgentSpec(spec, approval.content_hash, lang) } : null
  }
  if (approval.category === 'voice_action') {
    const spec = verifiedVoiceAction(approval)
    return spec ? { body: renderVoiceAction(spec, approval.content_hash, lang) } : null
  }
  if (approval.category === PERMISSION_CHANGE_CATEGORY) {
    const call = verifiedPermissionChange(approval)
    return call ? { body: renderPermissionChange(call, lang), extra: { ...permissionChangeFields(call, lang) } } : null
  }
  if (approval.category === 'email_send') {
    // the requester's name stands above the letter, so only an agent-name requester (as on a permission_change card)
    if (!isRequesterName(approval.agent_id)) return null
    const env = verifiedEnvelope(approval)
    return env ? { body: `${lang === 'hu' ? 'Kérte' : 'Requested by'}: ${approval.agent_id}\n${envelopeText(env, approval.content_hash, lang)}` } : null
  }
  return null
}

/** GPERMCHGSILENT1218: a request that cannot be verified does not reach the Gromzo app. Always one log line; the main
 *  agent is alerted only when this install takes Gromzo decisions now (the capability probe says ready; Samu 103051: an
 *  install without a reachable mxd, or with an old one, stays as it was, log only). Once per request: a post runs once
 *  per filed request, and a row that was never posted is never read by the watcher. Only plain values go into the
 *  text: the id (the server's), the category and the requester when each is a plain name. */
async function notVerifiable(approval: Approval, deps: GromzoDecisionDeps): Promise<'not_verifiable'> {
  const category = /^[a-z0-9_]{1,64}$/.test(approval.category) ? approval.category : '(ismeretlen)'
  const label = GROMZO_KINDS[approval.category]?.label ?? category
  const noPayload = (approval.category === PERMISSION_CHANGE_CATEGORY || approval.category === 'email_send') && approval.action_payload == null
  const requester = isRequesterName(approval.agent_id) ? approval.agent_id : '(nem azonosítható)'
  logger.warn({ approvalId: approval.id, category, noPayload }, `${label}: the request cannot be verified; not posted to the Gromzo app (the dashboard decides)`)
  if (await probeDecisions(deps.call) !== 'ready') return 'not_verifiable'
  const why = noPayload
    ? 'payload nélkül jött be (az approval-request --payload-file nélkül futott), ezért a kapu összefoglalója nem igazolható'
    : 'a tárolt adata nem igazolható a horgonyhoz (a payload, a hash vagy a leírás nem a kapu formája)'
  deps.alert(`[${label}] A kérés (${approval.id}, ${category}, kérő: ${requester}) NEM jelent meg a Gromzo-appban: ${why}. A dashboardon dönthető el.`)
  return 'not_verifiable'
}

/** Posts the approval to the owner's Gromzo app. Never throws; the outcome says why it did not go out. */
export async function postApprovalToGromzo(approval: Approval, lang: ApprovalLang, deps: GromzoDecisionDeps = defaultDeps): Promise<GromzoPostOutcome> {
  const k = GROMZO_KINDS[approval.category]
  const label = k?.label ?? approval.category
  try {
    if (!k) return await notVerifiable(approval, deps)
    if (!mxdKindAllowed(k.kind) || !mxdKindAllowed(k.gate)) {
      logger.error({ approvalId: approval.id, kind: k.kind, gate: k.gate }, `${label}: the mxd kind is reserved for the agent path; not posted (the dashboard decides)`)
      return 'reserved_kind'
    }
    const text = gromzoRowText(approval, lang)
    if (!text || !approval.content_hash) return await notVerifiable(approval, deps)
    const cap = await probeDecisions(deps.call)
    if (cap === 'old_mxd') {
      logger.error({ approvalId: approval.id }, `${label}: this mxd has no decisions verbs (older than 84ef8fe): the Gromzo approval is OFF, decide on the dashboard`)
      deps.alert(`[${label}] A Gromzo-jóváhagyás nem érhető el: a telepített mxd régebbi a döntés-igéknél (84ef8fe). A kérés (${approval.id}) a dashboardon dönthető el.`)
      return 'old_mxd'
    }
    if (cap === 'unavailable') {
      logger.warn({ approvalId: approval.id }, `${label}: mxd is not reachable now; the Gromzo approval was not posted (the dashboard decides)`)
      return 'unavailable'
    }
    const fields: Record<string, string> = {
      title: k.title[lang],
      body: text.body,
      spec_hash: approval.content_hash,
    }
    if (deps.permissionQuoteFields && text.extra) {
      const bytes = mxdRowBytes({ ...fields, ...text.extra })
      if (bytes <= MXD_ROW_MAX_BYTES) Object.assign(fields, text.extra)
      else logger.warn({ approvalId: approval.id, bytes }, `${label}: the row with body_verified and agent_text is over mxd's row limit; posted with title, body and spec_hash only`)
    }
    const r = await postDecision(deps.call, approval.id, k.kind, fields)
    if (!r.ok) {
      logger.warn({ approvalId: approval.id, code: r.code }, `${label}: mxd refused the Gromzo approval row (the dashboard decides)`)
      deps.alert(`[${label}] Az mxd visszautasította a Gromzo-jóváhagyás kiküldését (${r.code}), ezért a kérés (${approval.id}) nem jelent meg a Gromzo-appban. A dashboardon dönthető el.`)
      return 'refused'
    }
    recordApprovalGromzoPost(approval.id, r.hash, approval.content_hash)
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

/** One watcher round over the pending rows: reads each answer from mxd and decides (see the order above). */
export async function gromzoDecisionTick(deps: GromzoDecisionDeps = defaultDeps): Promise<GromzoTickResult[]> {
  const out: GromzoTickResult[] = []
  for (const row of pendingApprovalGromzoPosts()) {
    const id = row.approval_id
    const k = GROMZO_KINDS[row.category ?? '']
    // a row of a category without a kind map entry is never decided from (nothing posts one)
    if (!k) { out.push({ approvalId: id, outcome: 'unknown_category' }); continue }
    let got
    try { got = await getDecision(deps.call, id) } catch { out.push({ approvalId: id, outcome: 'unreachable' }); continue }
    if (!got.ok) { out.push({ approvalId: id, outcome: `get_${got.code}` }); continue }
    if (got.state === 'open') { out.push({ approvalId: id, outcome: 'open' }); continue }
    if (got.hash !== row.mxd_hash) {
      // the row mxd answered is not the one we posted: never decide from it
      moveApprovalGromzoPost(id, 'pending', 'failed', 'hash_mismatch')
      deps.alert(`[${k.label}] A Gromzo-válasz (${id}) nem az általunk kiküldött sorra jött (hash-eltérés); nem döntöttem.`)
      out.push({ approvalId: id, outcome: 'hash_mismatch' })
      continue
    }
    if (got.choice === 'reject') {
      const d = decideApproval({ approvalId: id, status: 'rejected', evidence: { channel: 'gromzo', mode: 'decision' } })
      moveApprovalGromzoPost(id, 'pending', 'done', `rejected:${d.outcome}`)
      out.push({ approvalId: id, outcome: `rejected:${d.outcome}` })
      continue
    }
    if (got.choice !== 'approve') { out.push({ approvalId: id, outcome: 'unknown_choice' }); continue }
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
        deps.alert(`[${k.label}] A Gromzo-jóváhagyást az mxd nem költötte el (${spent.code}), ezért a kérést (${id}) nem hagytam jóvá: ${k.notDone}. Nézd meg a dashboardon, és ha kell, döntsd el ott.`)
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
        : `[${k.label}] A Gromzo-jóváhagyást az mxd elköltötte, de a kérést (${id}) nem tudtam jóváhagyni (${outcome}): ${k.notDone}. Nézd meg a dashboardon.`)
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
    const k = GROMZO_KINDS[row.category ?? ''] ?? { label: row.category ?? 'gromzo', notDone: 'semmi nem lett jóváhagyva' }
    deps.alert(`[${k.label}] A Gromzo-jóváhagyás feldolgozása (${row.approval_id}) megszakadt (újraindulás az mxd-költés és a jóváhagyás között): ${k.notDone}. Nézd meg a dashboardon, és ha kell, kérd újra.`)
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
