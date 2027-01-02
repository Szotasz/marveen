// VOICEACTION1204: the stored spec behind a voice_action approval: a short text proposed from a conversation, which the
// owner approves word for word. This file holds what the Gromzo post and the filing both need (the validation, the
// owner's text, the verified read of the stored spec); the filing, the consumer and the sweep are in
// voice-action-approval.ts.
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'

export const VOICE_ACTION_CATEGORY = 'voice_action'
export const VOICE_ACTION_TEXT_MAX = 600

/** conv_ref: the caller's own reference to the conversation the text came from (opaque to the server). */
export interface VoiceActionSpec { text: string; requested_by: string; conv_ref?: string }

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')

// C0 and C1 controls and DEL, except a plain newline.
const CONTROL_RX = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/
const BIDI_RX = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/
const INVISIBLE_RX = /[\u200B-\u200D\u2060\uFEFF\u00AD]/
// A line that reads like one of our envelope heads, at its start (after optional whitespace) or anywhere for the tags
// (a closing tag too: it would end a wrapper early).
// Üzenet with its accent too (the delivered envelope is written both ways).
const HEAD_START_RX = /^\s*\[(?:SYSTEM|CONTEXT-|KOTEG|Uzenet|Üzenet|Eredm|voice_action)/i
// Whitespace after the bracket counts, as in SECURITY_TAG_RX (prompt-safety.ts), and it may be a line break: the tags
// are looked for in the whole text, not line by line.
const HEAD_TAG_RX = /<\s*\/?\s*(?:trusted-peer|untrusted|scheduled-task|companion|channel|system-reminder)/i
export const CONV_REF_RX = /^[A-Za-z0-9_.:-]{1,120}$/
export const REQUESTER_RX = /^[a-z0-9_-]{1,64}$/i

/** The first problem of a proposed text as an error message; null when it may be filed. [raw] is the text as sent:
 *  the characters are checked before the trim (trim drops a BOM or a tab at the edges silently), the rest after it. */
export function voiceActionTextProblem(raw: string): string | null {
  if (CONTROL_RX.test(raw)) return 'text must not contain control characters (a plain newline is allowed)'
  if (BIDI_RX.test(raw)) return 'text must not contain bidirectional control characters'
  if (INVISIBLE_RX.test(raw)) return 'text must not contain zero-width or invisible characters'
  const text = raw.trim()
  const n = Array.from(text).length
  if (n < 1 || n > VOICE_ACTION_TEXT_MAX) return `text must be 1-${VOICE_ACTION_TEXT_MAX} characters after trimming`
  if (HEAD_TAG_RX.test(text) || text.split('\n').some((line) => HEAD_START_RX.test(line))) {
    return 'text must not contain a line that looks like a message envelope or a system header'
  }
  return null
}

/**
 * The owner's text. It never claims the owner said it: the requester is self-declared (the fleet shares one token), and
 * approving it only tells the main agent the owner agreed to this exact text.
 */
export function renderVoiceAction(spec: VoiceActionSpec, hash: string, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  return [
    hu
      ? `Javaslat egy beszélgetésből, kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `A proposal from a conversation, requested by ${spec.requested_by} (not verified: nothing confirms the requester).`,
    ...(spec.conv_ref ? [hu ? `Beszélgetés-hivatkozás: ${spec.conv_ref}` : `Conversation reference: ${spec.conv_ref}`] : []),
    hu ? 'A szöveg:' : 'The text:',
    spec.text,
    hu
      ? 'A jóváhagyás csak annyit mond a fő ügynöknek, hogy pontosan ezzel a szöveggel egyetértesz; nem helyettesíti a levélküldés, az adattörlés vagy a pénzköltés külön jóváhagyását.'
      : 'Approving it only tells the main agent that you agree with this exact text; it does not replace the separate approval of sending e-mail, deleting data or spending money.',
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The stored spec of a voice_action approval, only while it still hashes to the approval's content hash. */
export function verifiedVoiceAction(approval: Approval): VoiceActionSpec | null {
  if (approval.category !== VOICE_ACTION_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM voice_action_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || sha256(row.spec_json) !== approval.content_hash) return null
  try { return JSON.parse(row.spec_json) as VoiceActionSpec } catch { return null }
}
