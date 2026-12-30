// GAPPRDETSRV1223: the attachment of a schedule_change card on the owner's Gromzo app: the card in parts, and the whole old
// and new prompt. Made once, with the card's text, when the proposal is filed (schedule-change-approval.ts), stored with
// the spec in the same transaction and never made again: the task may change in the meantime. The card is whole without it.
// Every text in it is quoted (text-change-lines.ts), so it holds no raw hidden character.
import { createHash } from 'node:crypto'
import { getDb } from '../db.js'
import type { ApprovalLang } from './approval-texts.js'
import type { ChangeBlock } from './text-change-lines.js'

interface WholeText { chars: number; lines: string[] }
export interface ScheduleChangeDetail {
  v: 1
  lang: ApprovalLang
  facts: Array<{ label: string; value: string }>
  summary: { by: string; text: string } | null
  /** before === after, or no block: the field does not change. */
  changes: Array<{ field: string; label: string; before: string; after: string } | { field: 'prompt'; label: string; unchanged: number; blocks: ChangeBlock[] }>
  /** What will run, always whole: the command (- + =) and the preCheck script (|). */
  runs: Array<{ field: 'command' | 'preCheck'; label: string; lines: Array<['-' | '+' | '=' | '|', string]> }>
  texts: Array<{ field: 'prompt'; label: string; before: WholeText; after: WholeText }>
  /** seconds */
  deadline: number
  /** the first 8 characters of the row's spec_hash */
  code: string
}

/** The contract's limits (the apps refuse more). In base64 the largest one is 1.4 MB, so with the largest card the whole
 *  request stays under mxd's 3 MiB line (dash.rs MAX_LINE). */
export const DETAIL_MAX_BYTES = 1024 * 1024
export const DETAIL_MAX_LINES = 20_000

/** The attachment's bytes, or null when it is over a limit. */
export function detailBytes(detail: ScheduleChangeDetail): Buffer | null {
  const lists = [...detail.runs.map((r) => r.lines), ...detail.texts.flatMap((t) => [t.before.lines, t.after.lines])]
  if (lists.some((l) => l.length > DETAIL_MAX_LINES)) return null
  const bytes = Buffer.from(JSON.stringify(detail), 'utf8')
  return bytes.length > DETAIL_MAX_BYTES ? null : bytes
}

/** The stored attachment of a request, or null when it has none or its bytes no longer hash to the stored sum. */
export function storedScheduleChangeDetail(approvalId: string): { bytes: Buffer; sha256: string } | null {
  const row = getDb().prepare('SELECT detail_json, detail_sha256 FROM schedule_change_specs WHERE approval_id = ?').get(approvalId) as { detail_json: string | null; detail_sha256: string | null } | undefined
  if (!row?.detail_json || !row.detail_sha256) return null
  const bytes = Buffer.from(row.detail_json, 'utf8')
  return createHash('sha256').update(bytes).digest('hex') === row.detail_sha256 ? { bytes, sha256: row.detail_sha256 } : null
}
