// GSCHEDCHGKIND1223: what the Gromzo post (agent-create-gromzo.ts), the Telegram approval bot and the filing
// (schedule-change-approval.ts) all need of a schedule_change request: the verified read of the owner's text and the
// text of the Gromzo card. The filing, the consumer and the sweep are in schedule-change-approval.ts.
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'
import { decisionDeadline, type ApprovalLang } from './approval-texts.js'

export const SCHEDULE_CHANGE_CATEGORY = 'schedule_change'

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')

/** SCHEDBOT1220: the owner's text of a request the Telegram approval bot or the Gromzo app may show, or null. The stored
 *  spec must still hash to the request (row, spec and approval agree on the hash) and the description must end with that
 *  hash's check code.
 *  shortcut: the description is the text the server wrote with the spec in ONE transaction at filing and cannot be
 *  re-rendered (it carries the task's fields as they were then); upgrade if the description ever becomes editable. */
export function verifiedScheduleChangeText(approval: Approval): string | null {
  const hash = approval.content_hash
  if (approval.category !== SCHEDULE_CHANGE_CATEGORY || !hash) return null
  const row = getDb().prepare('SELECT spec_json, content_hash, task_name FROM schedule_change_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string; content_hash: string; task_name: string } | undefined
  if (!row || row.content_hash !== hash || sha256(row.spec_json) !== hash) return null
  let task: unknown
  try {
    const spec = JSON.parse(row.spec_json) as { task?: unknown; batch?: Array<{ task?: unknown }> }
    task = spec.batch ? spec.batch.map((x) => x.task).join(', ') : spec.task // a batch: the names as the filing joins them
  } catch { return null }
  if (task !== row.task_name) return null
  const code = hash.slice(0, 8)
  const d = approval.action_description
  return d.endsWith(`Ellenőrző kód: ${code}`) || d.endsWith(`Check code: ${code}`) ? d : null
}

/** The body of the owner's Gromzo card: the owner's text and the decision deadline. One function for the post and for
 *  the filing's size check, so the size checked is the size posted. */
export function scheduleChangeCardBody(text: string, deadlineAt: number | null | undefined, lang: ApprovalLang): string {
  const deadline = decisionDeadline(deadlineAt, lang)
  return text + (deadline ? `\n\n${deadline}` : '')
}
