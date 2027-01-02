// KANBANWAITBIDI1203: one-line text that the owner's board shows (a wait-reason note, a label name) may not carry a
// control character or a bidi control. Escaping stops HTML, not a U+202E reordering the text on the board.
// Kept out of db.ts on purpose: many tests mock '../db.js' with an explicit export list.
const CONTROL_OR_BIDI_CHAR = /[\p{Cc}\p{Bidi_Control}]/u
const CONTROL_OR_BIDI_CHAR_G = /[\p{Cc}\p{Bidi_Control}]/gu

export function hasControlOrBidiChar(text: string): boolean {
  return CONTROL_OR_BIDI_CHAR.test(text)
}

/** FLEETIMPORTBIDI1203: the same characters removed, for text nobody can retype (the fleet import). */
export function stripControlOrBidiChars(text: string): string {
  return text.replace(CONTROL_OR_BIDI_CHAR_G, '')
}

// KANBANTEXTBIDI1203: a card's title, description, test steps and its comments are multi-line text on the owner's
// board. A bidi control reorders it there, and a control character other than the layout ones (newline, tab, carriage
// return) has no business in it. The routes and scripts/kartya-es-ertesites.py refuse such a character (the Python
// copy of this set is checked against this one over every code point); writers that carry text nobody can retype
// (the auto-breakdown's model output, an idea turned into a card, the fleet import) strip it instead.
const BOARD_TEXT_DISALLOWED = /\p{Bidi_Control}|(?![\n\t\r])\p{Cc}/u
const BOARD_TEXT_DISALLOWED_G = /\p{Bidi_Control}|(?![\n\t\r])\p{Cc}/gu

/** The first disallowed character as "U+XXXX", or null when the text is clean. */
export function firstDisallowedBoardTextChar(text: string): string | null {
  const m = BOARD_TEXT_DISALLOWED.exec(text)
  return m ? `U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` : null
}

/** The same characters removed; newline, tab and carriage return are kept. */
export function stripDisallowedBoardTextChars(text: string): string {
  return text.replace(BOARD_TEXT_DISALLOWED_G, '')
}

// Why a card in the waiting column waits (moved here from db.ts unchanged, FLEETIMPORTBIDI1203: the fleet import
// runs the same rules, and db.ts is mocked with a fixed export list in several tests).

export type KanbanWaitReason = {
  kind: 'owner' | 'external' | 'card' | 'date'
  note?: string
  until?: number
  blockerId?: string
}

export type KanbanWaitReasonValidation =
  | { ok: true; reason: KanbanWaitReason | null }
  | { ok: false; error: string }

export function validateKanbanWaitReason(raw: unknown): KanbanWaitReasonValidation {
  if (raw === null) return { ok: true, reason: null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'A várakozás oka objektum kell legyen' }
  }
  const obj = raw as Record<string, unknown>
  const allowed = new Set(['kind', 'note', 'until', 'blockerId'])
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key))
  if (unknown.length) return { ok: false, error: `Ismeretlen mező(k): ${unknown.join(', ')}` }
  if (!['owner', 'external', 'card', 'date'].includes(String(obj.kind))) {
    return { ok: false, error: 'Ismeretlen várakozási ok' }
  }
  if (obj.note !== undefined && typeof obj.note !== 'string') {
    return { ok: false, error: 'A megjegyzés szöveg kell legyen' }
  }
  const note = typeof obj.note === 'string' ? obj.note.trim() : ''
  if (note.length > 200) return { ok: false, error: 'A megjegyzés legfeljebb 200 karakter lehet' }
  // KANBANWAITBIDI1203: the note is shown escaped on the owner's board, but a bidi control (U+202E and the
  // like) still reorders it there, and a control character has no business in a one-line note. Refused,
  // not stripped, so what is stored is what the caller sent and saw.
  if (hasControlOrBidiChar(note)) {
    return { ok: false, error: 'A megjegyzés nem tartalmazhat vezérlő- vagy irányváltó (bidi) karaktert' }
  }
  const kind = obj.kind as KanbanWaitReason['kind']
  if (kind === 'external' && !note) return { ok: false, error: 'Külső fél esetén a „Ki?” mező kötelező' }
  if (kind === 'date' && (!Number.isInteger(obj.until) || (obj.until as number) < 0)) {
    return { ok: false, error: 'Dátum esetén egész unix időbélyeg kötelező' }
  }
  if (kind === 'card' && (typeof obj.blockerId !== 'string' || !obj.blockerId.trim())) {
    return { ok: false, error: 'Másik kártya esetén a blockerId kötelező' }
  }
  const reason: KanbanWaitReason = { kind }
  if (note) reason.note = note
  if (kind === 'date') reason.until = obj.until as number
  if (kind === 'card') reason.blockerId = (obj.blockerId as string).trim()
  return { ok: true, reason }
}
