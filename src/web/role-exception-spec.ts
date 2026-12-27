// SZEREPTABLAKOD1226: the stored request behind a role_exception approval: one card, one agent, beside the owner's role
// table (src/kanban-roles.ts). This file holds what the Gromzo post, the filing and the consumer all need (the content
// check, the owner's text, the verified read of the stored spec); the filing, the consumer and the sweep are in
// role-exception-approval.ts. The setting_change pattern (setting-change-spec.ts).
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'
import { normRoleName, type RoleCard } from '../kanban-roles.js'
import { isRequesterName } from './permission-change-spec.js'
import { safeFileName } from './skill-quarantine.js'
import { voiceActionTextProblem } from './voice-action-spec.js'

export const ROLE_EXCEPTION_CATEGORY = 'role_exception'

/** agent: who would get the card. The card_* fields, assignee, work_kind and project are the card as it stood at the
 *  filing, read by the server (the caller names only the card, the agent and the reason); the last three in the rule's
 *  own spelling. requested_by: self-declared on the shared token, so the owner's text says it is not verified. */
export interface RoleExceptionSpec {
  card_id: string
  card_created_at: number
  card_title: string
  assignee: string
  agent: string
  work_kind: string
  project: string
  reason: string
  requested_by: string
}

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const SPEC_FIELDS = ['agent', 'assignee', 'card_created_at', 'card_id', 'card_title', 'project', 'reason', 'requested_by', 'work_kind']
/** A card id as it may stand in a message of the system: no spaces, no free text. */
export const ROLE_CARD_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/

/** The first problem of a spec's CONTENT as an error text; null when it may be filed or applied (the consumer checks
 *  this after the hash too, as setting_change does). */
export function roleExceptionSpecProblem(spec: unknown): string | null {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return 'spec must be an object'
  const s = spec as Record<string, unknown>
  if (Object.keys(s).sort().join(',') !== SPEC_FIELDS.join(',')) return `spec must have exactly ${SPEC_FIELDS.join(', ')}`
  if (typeof s.card_id !== 'string' || !ROLE_CARD_ID_RE.test(s.card_id)) return 'card_id must be a card id (letters, digits, _ . : or -)'
  if (!Number.isInteger(s.card_created_at)) return 'card_created_at must be an integer'
  for (const k of ['card_title', 'assignee', 'work_kind', 'project', 'reason']) if (typeof s[k] !== 'string') return `${k} must be a string`
  if (!isRequesterName(s.agent) || normRoleName(s.agent) !== s.agent) return 'agent must be an agent name'
  if (!s.work_kind) return 'the card has no work kind'
  if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
  return voiceActionTextProblem(s.reason as string)?.replace(/^text/, 'reason') ?? null
}

/** Whether the card is still the one the owner was shown: the same card (not a new one with its id), open, with the same
 *  title, kind and project, and with the same owner as then, or already with the agent the exception is for. */
export function sameRoleCard(spec: RoleExceptionSpec, card: RoleCard | null): boolean {
  return card !== null && card.open && card.created_at === spec.card_created_at && card.title === spec.card_title
    && card.work_kind === spec.work_kind && card.project === spec.project
    && (card.assignee === spec.assignee || card.assignee === spec.agent)
}

/** Somebody's words on the owner's card: in quotes they cannot close, on one line, nothing in them hidden. */
const quoted = (v: string): string => `"${safeFileName(v.replace(/\\/g, '\\\\').replace(/"/g, '\\"'))}"`

/** The owner's text, built from the stored spec. */
export function renderRoleException(spec: RoleExceptionSpec, hash: string, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  return [
    hu ? `Kivétel a szereptábla alól: ${spec.agent} megkaphatná ezt a lapot.` : `An exception to the role table: ${spec.agent} could take this card.`,
    `${hu ? 'Lap' : 'Card'}: ${quoted(spec.card_title)} (${spec.card_id})`,
    `${hu ? 'Munkafajta' : 'Work kind'}: ${quoted(spec.work_kind)}`,
    `${hu ? 'Projekt' : 'Project'}: ${spec.project ? quoted(spec.project) : hu ? 'nincs megadva' : 'not given'}`,
    `${hu ? 'A lap felelőse most' : 'The card is now with'}: ${spec.assignee ? quoted(spec.assignee) : hu ? 'senki' : 'nobody'}`,
    hu
      ? 'A szereptábla szerint ez az ügynök ezt a munkafajtát ezen a projekten nem végezheti.'
      : 'By the role table this agent may not do this kind of work on this project.',
    hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
    `${hu ? 'Az indok, a kérő szavaival' : 'The reason, in the requester\'s words'}: ${quoted(spec.reason)}`,
    hu
      ? 'Ha jóváhagyod: csak ez az ügynök, csak ezt a lapot kaphatja meg, a lap lezárásáig. A szereptábla nem változik. Ha a lap címe, felelőse, munkafajtája vagy projektje közben megváltozott, a kivétel nem jön létre.'
      : 'If you approve: only this agent may take only this card, until the card is closed. The role table does not change. If the card\'s title, owner, work kind or project changed since, no exception is made.',
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The stored spec of a role_exception approval, only while it still hashes to the approval's content hash and its
 *  content passes roleExceptionSpecProblem. */
export function verifiedRoleException(approval: Approval): RoleExceptionSpec | null {
  if (approval.category !== ROLE_EXCEPTION_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM role_exception_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || sha256(row.spec_json) !== approval.content_hash) return null
  let spec: unknown
  try { spec = JSON.parse(row.spec_json) } catch { return null }
  return roleExceptionSpecProblem(spec) === null ? spec as RoleExceptionSpec : null
}

/** The card text of a role_exception request, rendered again from its verified spec. */
export function roleExceptionCardText(approval: Approval, lang: 'hu' | 'en'): string | null {
  const spec = verifiedRoleException(approval)
  return spec && approval.content_hash ? renderRoleException(spec, approval.content_hash, lang) : null
}
