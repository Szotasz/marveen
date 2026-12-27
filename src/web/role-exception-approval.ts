// SZEREPTABLAKOD1226: an exception to the owner's role table, for one card and one agent, approved on a Gromzo card and
// made by the server. The setting_change pattern (setting-change-approval.ts):
//   1. fileRoleException: only on an install with Gromzo; the caller names the card, the agent and the reason, the server
//      reads the card itself. Filed only when the rule stands between that agent and that open card. Stores the canonical
//      spec and opens a role_exception approval bound to its sha256, approved only on the owner's Gromzo app (db.ts
//      GROMZO_ONLY_APPROVAL_CATEGORIES). Any agent may file, a sub-agent too: filing changes nothing.
//   2. consumeRoleException: after an approved decision committed, ONE transaction consumes the approval, re-hashes the
//      stored JSON, compares it with the card as it stands now, writes the exception and a comment on the card. A card
//      changed since (another title, owner, kind or project, closed, or a new card with the same id) gets none.
//   3. sweepRoleExceptionOnStart: a decision made while the consumer could not run goes through the same step now. The
//      whole consume is one transaction, so there is no half-done one to look for.
// The exception ends with the card: the triggers in kanban-roles.ts see to that.
import { createHash, randomUUID } from 'node:crypto'
import { addKanbanComment, consumeApproval, createAgentMessage, createApproval, getApproval, getDb, registerApprovalConsumer, registerApprovalRejectionHook, type Approval } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { addRoleException, normRoleName, roleCard, roleStanding } from '../kanban-roles.js'
import { logger } from '../logger.js'
import { canonicalJson } from './agent-create-spec.js'
import { postApprovalToGromzo } from './agent-create-gromzo.js'
import type { ApprovalLang } from './approval-texts.js'
import { isRequesterName } from './permission-change-spec.js'
import { ROLE_CARD_ID_RE, ROLE_EXCEPTION_CATEGORY, renderRoleException, roleExceptionSpecProblem, sameRoleCard, type RoleExceptionSpec } from './role-exception-spec.js'

export { ROLE_EXCEPTION_CATEGORY, type RoleExceptionSpec } from './role-exception-spec.js'
/** The owner decides at his own pace, as setting_change. */
export const ROLE_EXCEPTION_TIMEOUT_S = 24 * 3600
/** An approval is applied within 24 hours of the APPROVAL (consumeApproval counts from resolved_at). */
export const ROLE_EXCEPTION_CONSUME_WINDOW_S = 24 * 3600
/** As voice_action: a looping agent must not bury the owner in requests. */
export const ROLE_EXCEPTION_MAX_OPEN_PER_REQUESTER = 3
export const ROLE_EXCEPTION_MAX_OPEN = 20
export const ROLE_EXCEPTION_COMMENT_PREFIX = '[SZEREP-KIVÉTEL]'
const COMMENT_AUTHOR = 'szerep-kapu'

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

type GromzoPost = (approval: Approval, lang: ApprovalLang) => Promise<unknown>
const defaultPost: GromzoPost = (approval, lang) => postApprovalToGromzo(approval, lang)
type Filed = { status: number; body: Record<string, unknown>; gromzoPost?: Promise<unknown> }

/**
 * Files a request. requestedBy: who asked, as the route resolved it (self-declared on the shared token: the owner's text
 * says it is not verified). body: {card_id, agent, reason}. gromzoSource: which switch says this install has Gromzo, null
 * for none (no Gromzo, no request). post: the Gromzo post (a seam for the tests); it never blocks the filing.
 */
export function fileRoleException(requestedBy: string, body: unknown, gromzoSource: string | null, lang: ApprovalLang = 'hu', post: GromzoPost = defaultPost): Filed {
  const refuse = (status: number, error: string, message?: string): Filed => ({ status, body: { error, ...(message ? { message } : {}) } })
  if (!isRequesterName(requestedBy)) return refuse(400, 'the requester is not a valid agent name')
  if (!isObj(body) || typeof body.card_id !== 'string' || typeof body.agent !== 'string' || typeof body.reason !== 'string') {
    return refuse(400, 'body must be {"card_id": "<card>", "agent": "<who would get it>", "reason": "<why>", "requested_by": "<agent>"}')
  }
  if (!ROLE_CARD_ID_RE.test(body.card_id)) return refuse(400, 'card_id must be a card id (letters, digits, _ . : or -)')
  if (gromzoSource === null) return refuse(409, 'gromzo_required', 'A role_exception request is approved only in the Gromzo app, and this install has no Gromzo.')
  const db = getDb()
  const agent = normRoleName(body.agent)
  const card = roleCard(db, body.card_id)
  if (!card) return refuse(404, 'card not found')
  if (!card.open) return refuse(409, 'card_closed', 'The card is closed or archived; an exception is for open work.')
  if (!card.work_kind) return refuse(409, 'no_work_kind', 'The card has no work kind. Set it (and the project) first: the exception is bound to them.')
  const standing = roleStanding(db, body.card_id, agent, card)
  if (standing !== 'blocked') return refuse(409, 'not_needed', `The role table does not stop this agent on this card (${standing}).`)
  const spec: RoleExceptionSpec = {
    card_id: body.card_id, card_created_at: card.created_at, card_title: card.title, assignee: card.assignee, agent,
    work_kind: card.work_kind, project: card.project, reason: body.reason.trim().replace(/\s*\n\s*/g, ' '), requested_by: requestedBy,
  }
  // The reason as sent too: a trim would drop a hidden character at its edges in silence.
  const problem = roleExceptionSpecProblem({ ...spec, reason: body.reason }) ?? roleExceptionSpecProblem(spec)
  if (problem) return refuse(400, problem)
  const json = canonicalJson(spec)
  const hash = sha256(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  // The open check, the caps and the insert in one synchronous transaction (setting_change). A request for the card as it
  // was before a change does not stand in the way of a new one: it could not be applied any more.
  const stopped = db.transaction((): Filed | null => {
    const open = (db.prepare(`
      SELECT a.id, a.status, s.requested_by, s.card_id, s.spec_json FROM approvals a JOIN role_exception_specs s ON s.approval_id = a.id
      WHERE a.category = ? AND ((a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?))
        OR (a.status = 'approved' AND a.consumed_at IS NULL AND a.resolved_at >= ?))
    `).all(ROLE_EXCEPTION_CATEGORY, now, now - ROLE_EXCEPTION_CONSUME_WINDOW_S) as Array<{ id: string; status: string; requested_by: string; card_id: string; spec_json: string }>)
    const same = open.find((o) => {
      if (o.card_id !== spec.card_id) return false
      try {
        const s = JSON.parse(o.spec_json) as RoleExceptionSpec
        return s.agent === agent && sameRoleCard(s, card)
      } catch { return false }
    })
    if (same) return { status: 409, body: { error: 'open_request_exists', approvalId: same.id, message: 'The owner has an open request for this card and agent.' } }
    const pending = open.filter((o) => o.status === 'pending')
    if (pending.length >= ROLE_EXCEPTION_MAX_OPEN || pending.filter((o) => o.requested_by === requestedBy).length >= ROLE_EXCEPTION_MAX_OPEN_PER_REQUESTER) {
      return refuse(429, 'Too many open role_exception requests; wait for the owner to decide the open ones.')
    }
    createApproval({ id, agent_id: requestedBy, category: ROLE_EXCEPTION_CATEGORY, action_description: renderRoleException(spec, hash, lang), action_payload: null, timeout_at: now + ROLE_EXCEPTION_TIMEOUT_S, content_hash: hash })
    db.prepare(`
      INSERT INTO role_exception_specs (approval_id, card_id, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, spec.card_id, json, hash, requestedBy, now)
    return null
  })()
  if (stopped) return stopped
  logger.info({ approvalId: id, cardId: spec.card_id, agent, requestedBy }, 'role_exception request filed; waiting for the owner')
  let gromzoPost: Promise<unknown> = Promise.resolve('error')
  const failed = (err: unknown): string => {
    logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'role_exception: the Gromzo post failed')
    return 'error'
  }
  try {
    const approval = getApproval(id)
    if (approval) gromzoPost = post(approval, lang).catch(failed)
  } catch (err) { failed(err) }
  return { status: 201, body: { ok: true, approvalId: id, contentHash: hash }, gromzoPost }
}

/** The stored outcome of a request (applied, rejected, refused:...), null while none. */
export function roleExceptionOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM role_exception_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

/** One notice to the main agent and to the requester. A fixed shape: the ids and the agent's name, never the title or
 *  the reason (every system row is signed, and those are somebody's words). */
function tell(requester: string, text: string): void {
  for (const to of new Set([MAIN_AGENT_ID, requester])) {
    try { createAgentMessage('system', to, text) } catch (err) { logger.error({ err, to }, 'role_exception notice failed') }
  }
}

interface SpecRow { spec_json: string; content_hash: string }
export type RoleExceptionStep = { go: true; spec: RoleExceptionSpec } | { go: false; reason: string }

/** The transaction: consume, re-check the stored JSON, compare with the card, write the exception and its comment.
 *  Exported for the tests. */
export function consumeRoleExceptionStep(approvalId: string): RoleExceptionStep {
  const db = getDb()
  return db.transaction((): RoleExceptionStep => {
    const now = Math.floor(Date.now() / 1000)
    const setOutcome = (outcome: string): void => {
      db.prepare('UPDATE role_exception_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ? AND outcome IS NULL').run(outcome, now, approvalId)
    }
    const row = db.prepare('SELECT spec_json, content_hash FROM role_exception_specs WHERE approval_id = ?').get(approvalId) as SpecRow | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: ROLE_EXCEPTION_CATEGORY, messageId: approvalId, windowSeconds: ROLE_EXCEPTION_CONSUME_WINDOW_S, category: ROLE_EXCEPTION_CATEGORY })
    if (!c.ok) {
      // a refusal is the request's outcome (the sweep does not take it again); already_consumed belongs to the run that
      // consumed it
      if (c.reason !== 'already_consumed') setOutcome(`refused:consume_${c.reason}`)
      return { go: false, reason: `consume_refused:${c.reason}` }
    }
    const stamped = db.prepare('UPDATE role_exception_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(now, approvalId).changes
    if (stamped !== 1) throw new Error('role_exception spec already consumed while its approval was not')
    const refuse = (reason: string): RoleExceptionStep => { setOutcome(`refused:${reason}`); return { go: false, reason } }
    if (sha256(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    let parsed: unknown
    try { parsed = JSON.parse(row.spec_json) } catch { return refuse('spec_changed') }
    if (roleExceptionSpecProblem(parsed) !== null) return refuse('spec_invalid')
    const spec = parsed as RoleExceptionSpec
    if (!sameRoleCard(spec, roleCard(db, spec.card_id))) return refuse('card_changed')
    addRoleException(db, {
      card_id: spec.card_id, agent: spec.agent, work_kind: spec.work_kind, project: spec.project,
      owner_words: 'A gazda a Gromzo-appban jóváhagyta.', approval_id: approvalId,
    })
    addKanbanComment(spec.card_id, COMMENT_AUTHOR,
      `${ROLE_EXCEPTION_COMMENT_PREFIX} A gazda a Gromzo-appban jóváhagyta: ezt a lapot ${spec.agent} is megkaphatja, a lap lezárásáig. Munkafajta: ${spec.work_kind}, projekt: ${spec.project || 'nincs megadva'}. Ha ezek közül valamelyik változik, a kivétel nem érvényes. Jóváhagyás: ${approvalId}`,
      { automated: true })
    setOutcome('applied')
    return { go: true, spec }
  })()
}

/** What the main agent and the requester read of a request that was approved but made no exception. */
const NOT_MADE: Record<string, string> = {
  card_changed: 'a lap a kérés óta megváltozott (cím, felelős, munkafajta, projekt), lezárult, vagy már nem ugyanaz a lap',
}

/** The role_exception consumer: called after a decision of this category committed (approved, or rejected). */
export function consumeRoleException(approval: Approval): void {
  if (approval.category !== ROLE_EXCEPTION_CATEGORY) return
  const row = getDb().prepare('SELECT card_id, requested_by FROM role_exception_specs WHERE approval_id = ?').get(approval.id) as { card_id: string; requested_by: string } | undefined
  const requester = row?.requested_by ?? MAIN_AGENT_ID
  if (approval.status === 'rejected') {
    const changed = getDb().prepare(`
      UPDATE role_exception_specs SET outcome = 'rejected', outcome_at = ? WHERE approval_id = ? AND outcome IS NULL AND consumed_at IS NULL
    `).run(Math.floor(Date.now() / 1000), approval.id).changes
    if (changed === 1) tell(requester, `[role_exception elutasítva] id:${approval.id} lap:${row?.card_id}. A gazda nem engedte a kivételt, a szereptábla érvényes.`)
    return
  }
  if (approval.status !== 'approved') return
  let step: RoleExceptionStep
  try {
    step = consumeRoleExceptionStep(approval.id)
  } catch (err) {
    // Rolled back whole: the approval is not spent, and the next start takes it again.
    logger.error({ approvalId: approval.id, err: err instanceof Error ? err.message : String(err) }, 'role_exception: the approved exception could NOT be written')
    tell(requester, `[role_exception hiba] id:${approval.id} lap:${row?.card_id}. A gazda jóváhagyta, de a kivétel nem íródott be; a dashboard következő indulásakor újra megpróbálja. Az ok a naplóban van.`)
    return
  }
  if (step.go) {
    logger.info({ approvalId: approval.id, cardId: step.spec.card_id, agent: step.spec.agent }, 'role_exception: the exception is in force on the owner\'s Gromzo approval')
    tell(requester, `[role_exception érvényes] id:${approval.id} lap:${step.spec.card_id} ügynök:${step.spec.agent}. A gazda jóváhagyta, a lap ennek az ügynöknek kiadható, a lezárásáig.`)
  } else if (step.reason !== 'consume_refused:already_consumed') {
    tell(requester, `[role_exception nem jött létre] id:${approval.id} lap:${row?.card_id}. Ok: ${NOT_MADE[step.reason] ?? step.reason}. Ha még kell, új kérés kell.`)
  }
}

let registered = false
export function registerRoleExceptionConsumer(): void {
  if (registered) return
  registerApprovalConsumer(ROLE_EXCEPTION_CATEGORY, consumeRoleException)
  registerApprovalRejectionHook(ROLE_EXCEPTION_CATEGORY, consumeRoleException)
  registered = true
}

/** The decisions nobody acted on yet; returns how many. */
export function sweepRoleExceptionOnStart(): number {
  const left = getDb().prepare(`
    SELECT a.* FROM approvals a JOIN role_exception_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status IN ('approved', 'rejected') AND s.consumed_at IS NULL AND s.outcome IS NULL
  `).all(ROLE_EXCEPTION_CATEGORY) as Approval[]
  for (const a of left) consumeRoleException(a)
  return left.length
}
