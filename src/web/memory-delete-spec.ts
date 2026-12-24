// GROMZOPERMCHG1217 (slice 2): what the owner's Gromzo card of a data_delete request (a memory delete) shows. The
// server files the request (routes/memories.ts, DELETE /api/memories/:id) with the memory's id as payload and an anchor
// of the id and the content; the card is worded from the memory as it is NOW, and only while it still hashes to that
// anchor. The approval is spent by the same route when the caller sends the delete again.
import { createHash } from 'node:crypto'
import { getMemoryById, type Approval, type MemoryRow } from '../db.js'
import type { ApprovalLang } from './approval-texts.js'
import { cardAgentChars, isRequesterName, markedAgentText } from './permission-change-spec.js'

export const DATA_DELETE_CATEGORY = 'data_delete'
/** The longest part of the memory's text on the card, in characters. One takes at most 5 bytes there (a line break
 *  with its mark), so the text stays under mxd's row limit (MXD_ROW_MAX_BYTES). */
export const MEMORY_DELETE_TEXT_MAX = 5000
/** The approval's use window on the card, in minutes; a test pins it to the route's (approvalWindowSeconds). */
export const MEMORY_DELETE_WINDOW_MIN = 30

export function memoryVersion(content: string | null | undefined): string {
  return createHash('sha256').update(content ?? '').digest('hex').slice(0, 16)
}

// MARVEENGAPS1020 (a): what a data_delete approval is bound to. The memory id
// and its content version: an edit after the approval makes the anchor differ,
// and the approval no longer deletes the edited row.
export function memoryDeleteAnchor(id: number, content: string | null | undefined): string {
  return createHash('sha256').update(`memory-delete\n${id}\n${memoryVersion(content)}`).digest('hex')
}

/** The memory a data_delete request names, only while its id and content still hash to the request's content hash. */
export function verifiedMemoryDelete(approval: Approval): MemoryRow | null {
  if (approval.category !== DATA_DELETE_CATEGORY || !approval.content_hash || typeof approval.action_payload !== 'string') return null
  let id: unknown
  try { id = (JSON.parse(approval.action_payload) as { memory_id?: unknown } | null)?.memory_id } catch { return null }
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return null
  const row = getMemoryById(id)
  return row && memoryDeleteAnchor(id, row.content) === approval.content_hash ? row : null
}

/** The card's body without its deadline. Every line of the memory's text carries the agent-text mark, so none of it
 *  reads as the server's own words; what does not fit is counted. */
export function renderMemoryDelete(row: MemoryRow, requester: string, hash: string, lang: ApprovalLang): string {
  const hu = lang === 'hu'
  const name = (v: string | null | undefined): string => (isRequesterName(v) ? v : hu ? '(ismeretlen)' : '(unknown)')
  const asker = requester === 'unknown' ? null : requester // the route's word for a caller without an agent name
  const all = cardAgentChars(row.content)
  const shown = all.slice(0, MEMORY_DELETE_TEXT_MAX)
  const more = all.length - shown.length
  const length = Array.from(row.content).length
  return [
    hu ? `Egy memória-bejegyzés végleges törlése: #${row.id}` : `Permanent deletion of a memory entry: #${row.id}`,
    hu
      ? `Gazdája: ${name(row.agent_id)}, szintje: ${row.category ?? '-'}, hossza: ${length} karakter.`
      : `Owner: ${name(row.agent_id)}, tier: ${row.category ?? '-'}, length: ${length} characters.`,
    hu
      ? `Kérte: ${name(asker)} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${name(asker)} (not verified: nothing confirms the requester).`,
    '',
    hu ? 'A bejegyzés szövege (ügynök írta, nem ellenőrzött):' : 'The text of the entry (written by an agent, not verified):',
    shown.join('').trim() ? markedAgentText(shown) : hu ? '(nincs látható szövege)' : '(no visible text)',
    ...(more > 0 ? [hu ? `(+${more} karakter nem fért a kártyára: a teljes szöveg a dashboard memória-oldalán)` : `(+${more} characters did not fit on the card: the full text is on the dashboard's memory page)`] : []),
    '',
    hu
      ? `Ha jóváhagyod: a kérő ${MEMORY_DELETE_WINDOW_MIN} percen belül, egyszer törölheti a bejegyzést minden korábbi változatával együtt. Nem állítható vissza. Ha a szöveg közben megváltozik, a jóváhagyás nem érvényes.`
      : `If you approve: the requester can delete the entry with all its earlier versions, once, within ${MEMORY_DELETE_WINDOW_MIN} minutes. Nothing brings it back. If the text changes in the meantime, the approval no longer works.`,
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The verified card text of a data_delete request; null when the memory is gone or was edited since. */
export function memoryDeleteCardText(approval: Approval, lang: ApprovalLang): string | null {
  const row = verifiedMemoryDelete(approval)
  return row && approval.content_hash ? renderMemoryDelete(row, approval.agent_id, approval.content_hash, lang) : null
}
