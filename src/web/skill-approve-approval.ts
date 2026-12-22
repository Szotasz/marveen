// SKILLAPPROVEGZ1221: a quarantined skill approved on a Gromzo approval card (the owner's rule: approvals only in
// Gromzo, never a dashboard session), and put live by the server. The setting_change pattern (setting-change-approval.ts):
//   1. fileSkillApprove: only on an install with Gromzo; the server reads the quarantined skill itself (getPending) and
//      stores the canonical {id, name, hash, proposed_by, replaces, target}, never a caller's body; opens a
//      skill_approve approval bound to its sha256, with the owner's text rendered from it; posts it to the Gromzo app.
//      Idempotent: an open request for the same pending id and hash is handed back. The caller's body names only the
//      requester (requested_by, a registered agent name), shown on the card as not verified.
//   Who may file: the route refuses a sub-agent's own token, but a sub-agent token exists only with AGENT_TOKENS; on
//   the fleet's shared token any agent can file, and requested_by is self-declared. Filing approves nothing: the
//   boundary is the owner's decision on the Gromzo card, not the filing (Dani 48956, Samu 48960).
//   2. consumeSkillApprove (registerApprovalConsumer): after an approved decision committed (only a Gromzo decision can
//      approve this category: db.ts GROMZO_ONLY_APPROVAL_CATEGORIES), in ONE transaction it consumes the approval (the
//      stored hash, once, within 24 hours of the approval), stamps the spec row and re-checks the stored JSON. Then, in
//      the skills-dir queue, approvePending(id, hash) with the hash the request recorded: a skill changed since (another
//      proposal, other files) is refused there, and nothing goes live.
//   3. sweepSkillApproveOnStart: an approval decided while the consumer could not run goes through the same step now;
//      one consumed without an outcome is alerted (saying whether the skill is live), never re-run.
// A rejection decides through the core only: the proposal stays in quarantine (deleting it is a separate decision).
// The dashboard's own approve (an owner session, routes/skills.ts) is unchanged.
import { createHash, randomUUID } from 'node:crypto'
import { getDb, createApproval, consumeApproval, registerApprovalConsumer, createAgentMessage, type Approval } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { canonicalJson } from './agent-create-spec.js'
import { postApprovalToGromzo } from './agent-create-gromzo.js'
import { appendSkillAudit, approvePending, getPending, type PendingSkill } from './skill-quarantine.js'
import { serializeSkillsDir } from './skills-dir-queue.js'
import { SKILL_APPROVE_CATEGORY, skillApproveSpecOf, skillApproveSpecProblem, renderSkillApprove, strongInOld, type SkillApproveSpec } from './skill-approve-spec.js'
import { isRequesterName } from './permission-change-spec.js'
import type { ApprovalLang } from './approval-texts.js'

export { SKILL_APPROVE_CATEGORY, type SkillApproveSpec } from './skill-approve-spec.js'
/** The owner decides at his own pace, as setting_change. */
export const SKILL_APPROVE_TIMEOUT_S = 24 * 3600
/** An approval is applied within 24 hours of the APPROVAL (consumeApproval counts from resolved_at). */
export const SKILL_APPROVE_CONSUME_WINDOW_S = 24 * 3600

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')

type GromzoPost = (approval: Approval, lang: ApprovalLang) => Promise<unknown>
const defaultPost: GromzoPost = (approval, lang) => postApprovalToGromzo(approval, lang)

/**
 * Files a request for the quarantined skill <pendingId>. requestedBy: the registered agent the caller named (the route
 * checks it is one); self-declared on the shared token, so the card says it is not verified (setting_change's D4). It is
 * the approval's agent_id and not part of the spec's hash: one skill, one card, whoever asks again. gromzoSource: which
 * switch says this install has Gromzo, null for none (no Gromzo, no request). post: the Gromzo post (a seam for the
 * tests); it never blocks the filing.
 */
export function fileSkillApprove(pendingId: string, requestedBy: string, gromzoSource: string | null, lang: ApprovalLang = 'hu', post: GromzoPost = defaultPost): { status: number; body: Record<string, unknown>; gromzoPost?: Promise<unknown> } {
  if (!isRequesterName(requestedBy)) return { status: 400, body: { error: 'the requester is not a valid agent name' } }
  if (gromzoSource === null) return { status: 409, body: { error: 'gromzo_required', message: 'A skill_approve request is approved only in the Gromzo app, and this install has no Gromzo.' } }
  let p: PendingSkill | null
  try { p = getPending(pendingId) } catch { p = null }
  if (!p) return { status: 404, body: { error: 'Pending skill not found' } }
  // what the dashboard could not approve (approvePending's own bounds) is not filed either
  if (!p.approvable) return { status: 409, body: { error: 'not_approvable', message: 'The pending skill cannot be shown in full (over the review bounds, or a file that cannot be reviewed); it cannot be approved.' } }
  const spec = skillApproveSpecOf(p)
  const problem = skillApproveSpecProblem(spec)
  if (problem) return { status: 400, body: { error: problem } }
  const json = canonicalJson(spec)
  const hash = sha256(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  // The open check and the insert in one synchronous transaction (setting_change). A pending request still in its time
  // is open, and so is an approved one not applied yet that can still be applied; an expired, a rejected or an applied
  // one is not. Only the same id AND hash is the same request: a skill changed since is a new one.
  const open = getDb().transaction((): string | null => {
    const row = getDb().prepare(`
      SELECT a.id FROM approvals a JOIN skill_approve_specs s ON s.approval_id = a.id
      WHERE a.category = ? AND s.pending_id = ? AND s.content_hash = ? AND (
        (a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?))
        OR (a.status = 'approved' AND a.consumed_at IS NULL AND a.resolved_at >= ?)
      )
      LIMIT 1
    `).get(SKILL_APPROVE_CATEGORY, spec.id, hash, now, now - SKILL_APPROVE_CONSUME_WINDOW_S) as { id: string } | undefined
    if (row) return row.id
    createApproval({ id, agent_id: requestedBy, category: SKILL_APPROVE_CATEGORY, action_description: renderSkillApprove(spec, p.report.files.map((f) => f.path), p.report, hash, lang, requestedBy, strongInOld(p)), action_payload: null, timeout_at: now + SKILL_APPROVE_TIMEOUT_S, content_hash: hash })
    getDb().prepare(`
      INSERT INTO skill_approve_specs (approval_id, pending_id, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, spec.id, json, hash, requestedBy, now)
    return null
  })()
  if (open) return { status: 200, body: { ok: true, approvalId: open, contentHash: hash, existing: true } }
  logger.info({ approvalId: id, pendingId: spec.id, name: spec.name, replaces: spec.replaces, requestedBy }, 'skill_approve request filed; waiting for the owner')
  let gromzoPost: Promise<unknown> = Promise.resolve('error')
  try {
    const approval = getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined
    if (approval) gromzoPost = post(approval, lang).catch((err) => { logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'skill_approve: the Gromzo post failed'); return 'error' })
  } catch (err) {
    logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'skill_approve: the Gromzo post failed')
  }
  return { status: 201, body: { ok: true, approvalId: id, contentHash: hash }, gromzoPost }
}

/** The stored outcome of a request (applied, refused:..., failed:..., interrupted), null while none. */
export function skillApproveOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM skill_approve_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

function setOutcome(approvalId: string, outcome: string): void {
  getDb().prepare('UPDATE skill_approve_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ?').run(outcome, Math.floor(Date.now() / 1000), approvalId)
}

function alertMain(text: string): void {
  try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'skill_approve alert to the main agent failed') }
}

/** The one message the main agent gets for a skill put live: a fixed shape (approval id, skill name, hash prefix). */
export function skillApproveAppliedMessage(approval: Pick<Approval, 'id'>, spec: SkillApproveSpec): string {
  return [
    `[skill_approve élesítve] id:${approval.id} skill:${spec.name} hash:${spec.hash.slice(0, 12)}`,
    spec.replaces
      ? 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a skill cseréjét, és a szerver élesítette a karanténban rögzített tartalommal. Az előző változat a skills-replaced mappában van.'
      : 'A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta az új skillt, és a szerver élesítette a karanténban rögzített tartalommal.',
  ].join('\n')
}

interface SpecRow { spec_json: string; content_hash: string }
export type SkillApproveStep = { go: true; spec: SkillApproveSpec } | { go: false; reason: string }

/** The transaction: consume, stamp, re-check the stored JSON and its content. Exported for the tests. */
export function consumeSkillApproveStep(approvalId: string): SkillApproveStep {
  const db = getDb()
  return db.transaction((): SkillApproveStep => {
    const row = db.prepare('SELECT spec_json, content_hash FROM skill_approve_specs WHERE approval_id = ?').get(approvalId) as SpecRow | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: SKILL_APPROVE_CATEGORY, messageId: approvalId, windowSeconds: SKILL_APPROVE_CONSUME_WINDOW_S, category: SKILL_APPROVE_CATEGORY })
    if (!c.ok) {
      // a refusal is the request's outcome (the sweep does not take it again); already_consumed belongs to the run
      // that consumed it, never overwritten
      if (c.reason !== 'already_consumed') {
        db.prepare('UPDATE skill_approve_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ? AND outcome IS NULL').run(`refused:consume_${c.reason}`, Math.floor(Date.now() / 1000), approvalId)
      }
      return { go: false, reason: `consume_refused:${c.reason}` }
    }
    const stamped = db.prepare('UPDATE skill_approve_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), approvalId).changes
    if (stamped !== 1) throw new Error('skill_approve spec already consumed while its approval was not')
    const refuse = (reason: string): SkillApproveStep => { setOutcome(approvalId, `refused:${reason}`); return { go: false, reason } }
    if (sha256(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    let spec: unknown
    try { spec = JSON.parse(row.spec_json) } catch { return refuse('spec_changed') }
    if (skillApproveSpecProblem(spec) !== null) return refuse('spec_invalid')
    return { go: true, spec: spec as SkillApproveSpec }
  })()
}

/** The whole consume: the step, then approvePending in the skills-dir queue with the recorded hash. The outcome word
 *  it stored ('applied', 'refused:...', 'failed:...'), or the step's reason when the step did not go. */
export async function applySkillApprove(approval: Approval): Promise<string> {
  if (approval.category !== SKILL_APPROVE_CATEGORY || approval.status !== 'approved') return 'not_approved'
  const step = consumeSkillApproveStep(approval.id)
  if (!step.go) {
    if (!step.reason.startsWith('consume_refused:already_consumed')) {
      alertMain(`A skill_approve jóváhagyott kérése (${approval.id}) nem futott le: ${step.reason}. A skill nem élesedett; ha még kell, a kérést újra be kell adni.`)
    }
    return step.reason
  }
  const spec = step.spec
  let r: { ok: true; name: string; path: string; backup?: string } | { ok: false; status: number; error: string }
  let before: PendingSkill | null = null
  try {
    r = await serializeSkillsDir(() => {
      try { before = getPending(spec.id) } catch { before = null }
      return approvePending(spec.id, spec.hash)
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    setOutcome(approval.id, `failed:exception:${msg}`)
    alertMain(`A skill_approve jóváhagyott kérése (${approval.id}, ${spec.name}) hibával megállt: ${msg}. Nézd meg a Skillek oldalon, élesedett-e.`)
    return `failed:exception:${msg}`
  }
  if (!r.ok) {
    // a skill changed since the request (another proposal, other files: a hash mismatch), gone, or no longer approvable
    setOutcome(approval.id, `refused:approve_${r.status}`)
    alertMain(`A skill_approve jóváhagyott kérése (${approval.id}, ${spec.name}) nem élesedett: ${r.error}. Semmi nem változott; ha még kell, új kérés kell az aktuális tartalomra.`)
    return `refused:approve_${r.status}`
  }
  setOutcome(approval.id, 'applied')
  logger.info({ approvalId: approval.id, pendingId: spec.id, name: r.name, path: r.path }, 'skill_approve: the quarantined skill went live on the owner\'s Gromzo approval')
  const p = before as PendingSkill | null
  const findings: Record<string, number> = {}
  for (const f of p?.report.findings ?? []) findings[f.pattern] = (findings[f.pattern] ?? 0) + 1
  appendSkillAudit({
    at: new Date().toISOString(), event: 'approved_gromzo', id: spec.id, name: spec.name, source: p?.source ?? 'propose',
    target: spec.target, proposedBy: spec.proposed_by, hash: spec.hash, replaces: spec.replaces, findings,
    findingsTruncated: p?.report.findingsTruncated ?? false, approval: { via: 'gromzo', id: approval.id },
  })
  alertMain(skillApproveAppliedMessage(approval, spec))
  return 'applied'
}

/** The skill_approve consumer: called after an approved decision of this category committed. */
export function consumeSkillApprove(approval: Approval): void {
  void applySkillApprove(approval).catch((err) => logger.error({ approvalId: approval.id, err: err instanceof Error ? err.message : String(err) }, 'skill_approve consumer failed'))
}

let registered = false
export function registerSkillApproveConsumer(): void {
  if (registered) return
  registerApprovalConsumer(SKILL_APPROVE_CATEGORY, consumeSkillApprove)
  registered = true
}

export async function sweepSkillApproveOnStart(): Promise<{ consumed: number; interrupted: number }> {
  const db = getDb()
  const pending = db.prepare(`
    SELECT a.* FROM approvals a JOIN skill_approve_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status = 'approved' AND a.consumed_at IS NULL AND s.consumed_at IS NULL AND s.outcome IS NULL
  `).all(SKILL_APPROVE_CATEGORY) as Approval[]
  const interrupted = db.prepare('SELECT approval_id, pending_id FROM skill_approve_specs WHERE consumed_at IS NOT NULL AND outcome IS NULL').all() as Array<{ approval_id: string; pending_id: string }>
  for (const r of interrupted) {
    setOutcome(r.approval_id, 'interrupted')
    let still: PendingSkill | null
    try { still = getPending(r.pending_id) } catch { still = null }
    const state = still
      ? 'a javaslat még a karanténban van, tehát nem élesedett'
      : 'a javaslat már nincs a karanténban: vagy élesedett, vagy máshol (dashboard) döntöttek róla; a Skillek oldalon nézd meg'
    alertMain(`A skill_approve jóváhagyott kérése (${r.approval_id}) a fogyasztás után megszakadt (újraindulás): ${state}. Nem futtatom újra; ha kell, a kérést újra be kell adni.`)
  }
  // the same step as the live path; an approval past its window is refused by the consume
  for (const a of pending) await applySkillApprove(a)
  return { consumed: pending.length, interrupted: interrupted.length }
}
