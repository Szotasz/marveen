// KANBANWAITBIDI1203: one-line text that the owner's board shows (a wait-reason note, a label name) may not carry a
// control character or a bidi control. Escaping stops HTML, not a U+202E reordering the text on the board.
// Kept out of db.ts on purpose: many tests mock '../db.js' with an explicit export list.
const CONTROL_OR_BIDI_CHAR = /[\p{Cc}\p{Bidi_Control}]/u

export function hasControlOrBidiChar(text: string): boolean {
  return CONTROL_OR_BIDI_CHAR.test(text)
}
