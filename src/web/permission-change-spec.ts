// GROMZOPERMCHG1217: a permission_change approval (a Drive share or permission change) on the owner's Gromzo app.
// The row is filed by the AGENT (POST /api/approvals), as the sharing gate (scripts/hooks/calendar-invite-gate.py)
// tells it: the description must hold the gate's owner summary block verbatim, the payload is the canonical
// {"op", "input"} call, and the content hash is sha256 of that canonical JSON. The gate lets the call through only for
// such a row. This file is the ONLY filter of the Gromzo post (Samu 45420, 1): a row goes out only when the stored
// payload is exactly the gate's form for one of the gate's nine permission tools, hashes to the approval's content
// hash, and the description holds the block the gate would render for it. Anything else is not_verifiable (null).
//
// The block is rendered here by a port of the gate's summary_block, never cut out of the description: the owner sees
// what the hash binds, and the agent's own words come in a separate, labelled "not verified" part. A divergence of the
// port from the gate can only make a row not_verifiable (the block is then not found in the description), never post
// a block the gate would not check; the parity test (permission-change-spec.test.ts) runs both on the same inputs.
import { createHash } from 'node:crypto'
import type { Approval } from '../db.js'
import { decisionDeadline, type ApprovalLang } from './approval-texts.js'

export const PERMISSION_CHANGE_CATEGORY = 'permission_change'

/** The gate's permission ops (WRITE_TOOLS entries whose category is permission_change, and PUBLIC_LINK_TOOLS), with the notification default
 *  the gate prints when the call omits the field (NOTIFY_DEFAULT; null = none in the schema). The parity test pins both
 *  to the gate. The Slack app scopes form (slack-app-scopes.ts) is not among them: it stays on the dashboard. */
export const PERMISSION_OPS: Readonly<Record<string, string | null>> = {
  'gdrive.shareFile': 'true',
  'gdrive.addPermission': 'false',
  'gdrive.updatePermission': null,
  'gdrive.removePermission': null,
  'drive.request_access': null,
  'cocal.manage-accounts': null,
  // GSHAREDFOLDERGATE1219: the gate's PUBLIC_LINK_TOOLS (an image upload that makes an "anyone with the link" share);
  // permission_change, no notification field in their schema
  'gdrive.insertLocalImage': null,
  'gdrive.insertSlidesLocalImage': null,
  'gdrive.replaceSlideImage': null,
}
/** The gate's PUBLIC_LINK_OPS: the block names the public link and the local file on their own lines. */
export const PUBLIC_LINK_OPS: ReadonlySet<string> = new Set(['gdrive.insertLocalImage', 'gdrive.insertSlidesLocalImage', 'gdrive.replaceSlideImage'])

/** GCALGROMZOKIND1219: the gate's calendar ops (WRITE_TOOLS entries whose category is calendar_invite), with their
 *  NOTIFY_DEFAULT, the same way. A calendar_invite request goes to the Gromzo app on the same filter as a
 *  permission_change one (verifiedCalendarInvite); the parity test pins this table to the gate too. */
export const CALENDAR_INVITE_CATEGORY = 'calendar_invite'
export const CALENDAR_OPS: Readonly<Record<string, string | null>> = {
  'gdrive.createCalendarEvent': 'none',
  'gdrive.updateCalendarEvent': 'none',
  'gdrive.deleteCalendarEvent': 'none',
  'calendar.create_event': 'ALL',
  'calendar.update_event': 'ALL',
  'calendar.delete_event': 'ALL',
  'calendar.respond_to_event': 'EXTERNAL_ONLY',
  'cocal.create-event': null,
  'cocal.update-event': 'all',
  'cocal.delete-event': 'all',
  'cocal.respond-to-event': 'none',
}

export const GATE_BLOCK_START = '[NAPTAR-KAPU OSSZEFOGLALO]'
export const GATE_BLOCK_END = '[/NAPTAR-KAPU OSSZEFOGLALO]'
/** The longest part of the agent's own text shown on the card (characters); the rest is on the dashboard. */
export const PERMISSION_AGENT_TEXT_MAX = 600
/** Starts every line of the agent's text on the card (U+2502 and a space); the gate's block never holds it. */
export const AGENT_LINE_MARK = '\u2502 '
/** The widest line of the agent's text on the card, the mark included, in columns: an ASCII character is 1, any other
 *  2. A longer line is broken into more marked lines, so the app does not wrap it into an unmarked one. 32 = the average
 *  a-z letter on the narrowest Android box (320dp, Poppins 14sp, 252dp); the owner may still choose a stricter number
 *  (Dani 102813, Samu 102824). */
export const AGENT_LINE_COLS = 32

/** The gate's approval window (WINDOW_S = 1800 in calendar-invite-gate.py), in minutes: the card says it; the parity
 *  test pins it to the gate. */
export const GATE_WINDOW_MIN = 30

/** The requesting agent's name: the alphabet of routes/approvals.ts isForAgentName (that file imports this one, so it
 *  is repeated here, as approver-access.ts isScopeAgent does); a test pins the two together. A row whose agent_id is
 *  anything else is not_verifiable: the name stands on the card above the verified block (Samu 3600 review). */
export function isRequesterName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)
}

const KEY_RE = /^[A-Za-z0-9_]+$/
const SHOWN_KEYS = ['calendarId', 'eventId', 'fileId', 'permissionId', 'summary', 'attendees',
  'attendeeEmails', 'addedAttendees', 'addedAttendeeEmails', 'removedAttendeeEmails',
  'emailAddress', 'domain', 'sendUpdates', 'notificationLevel', 'sendNotificationEmail',
  'role', 'type', 'responseStatus', 'emailMessage']

class Unsupported extends Error {}

/** Python's json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":")) for the values JSON.parse gives,
 *  safe integers only (a float or a huge number would print differently in Python: the row is then not_verifiable). */
export function gateCanonical(v: unknown): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v)
  if (typeof v === 'number') { if (Number.isSafeInteger(v)) return String(v); throw new Unsupported('number') }
  if (Array.isArray(v)) return `[${v.map(gateCanonical).join(',')}]`
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
    // Python sorts by code point, JS by UTF-16 unit: they differ only past the BMP, so such a key is not ported
    if (keys.some((k) => /[\uD800-\uDFFF]/.test(k))) throw new Unsupported('key')
    return `{${keys.sort().map((k) => `${JSON.stringify(k)}:${gateCanonical(o[k])}`).join(',')}}`
  }
  throw new Unsupported(typeof v)
}

/** The gate's _show: Python's json.dumps(v, ensure_ascii=True) (", " and ": " separators, key order kept). */
export function gateShow(v: unknown): string {
  if (v === null || typeof v === 'boolean') return JSON.stringify(v)
  if (typeof v === 'string') return JSON.stringify(v).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  if (typeof v === 'number') { if (Number.isSafeInteger(v)) return String(v); throw new Unsupported('number') }
  if (Array.isArray(v)) return `[${v.map(gateShow).join(', ')}]`
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).map((k) => `${gateShow(k)}: ${gateShow(o[k])}`).join(', ')}}`
  }
  throw new Unsupported(typeof v)
}

function addresses(v: unknown): string {
  if (!Array.isArray(v) || v.length === 0) return gateShow(v)
  return v.map(gateShow).join(', ')
}

/** Python's str(x).lower() for the values the gate compares (a non-string type is never "anyone" or "domain"). */
function pyLowerStr(v: unknown): string {
  return typeof v === 'string' ? v.toLowerCase() : ''
}

/** The gate's public test: a type of anyone or domain, or a public visibility. */
export function isPublicShare(input: Record<string, unknown>): boolean {
  return ['anyone', 'domain'].includes(pyLowerStr(input.type ?? '')) || pyLowerStr(input.visibility ?? '') === 'public'
}

/** A port of the gate's summary_block (calendar-invite-gate.py) for one call. */
export function gateSummaryBlock(op: string, ti: Record<string, unknown>, anchor: string, notifyDefault: string | null): string {
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(ti, k)
  const lines = [GATE_BLOCK_START, `muvelet: ${op}`]
  for (const [key, label] of [['calendarId', 'naptar'], ['eventId', 'esemeny'], ['fileId', 'fajl'], ['permissionId', 'jogosultsag'], ['summary', 'cim']]) {
    if (has(key)) lines.push(`${label}: ${gateShow(ti[key])}`)
  }
  // Python: ti.get("startTime", ti.get("start")); a stored null is None there too
  const start = has('startTime') ? ti.startTime : ti.start
  if (start !== undefined && start !== null) lines.push(`kezdes: ${gateShow(start)}`)
  for (const [key, label] of [['attendees', 'resztvevok'], ['attendeeEmails', 'resztvevok'], ['addedAttendees', 'uj resztvevok'],
    ['addedAttendeeEmails', 'uj resztvevok'], ['removedAttendeeEmails', 'eltavolitott resztvevok'], ['emailAddress', 'cimzett'], ['domain', 'domain']]) {
    if (has(key)) lines.push(`${label}: ${addresses(ti[key])}`)
  }
  const notify = ['sendUpdates', 'notificationLevel', 'sendNotificationEmail'].filter(has)
  if (notify.length > 0) lines.push('ertesites: ' + notify.map((k) => `${k}=${gateShow(ti[k])}`).join(', '))
  else if (notifyDefault !== null) lines.push(`ertesites: (nincs megadva, alapertek: ${notifyDefault})`)
  else lines.push('ertesites: (nincs megadva, nincs a semaban)')
  for (const [key, label] of [['role', 'szerep'], ['type', 'tipus'], ['responseStatus', 'valasz'], ['emailMessage', 'uzenet']]) {
    if (has(key)) lines.push(`${label}: ${gateShow(ti[key])}`)
  }
  if (isPublicShare(ti)) lines.push('NYILVANOS')
  if (PUBLIC_LINK_OPS.has(op)) {
    lines.push('NYILVANOS: a feltoltott kep "barki, akinek megvan a link" olvasasi jogot kap')
    if (has('localImagePath')) lines.push(`helyi fajl: ${gateShow(ti.localImagePath)}`)
  }
  const shown = new Set([...SHOWN_KEYS, has('startTime') ? 'startTime' : 'start'])
  if (PUBLIC_LINK_OPS.has(op)) shown.add('localImagePath') // its own line above; on any other op it stays a mezo line
  // Python's sorted() on str keys: code point order; every key here is [A-Za-z0-9_] (checked before), so JS sort agrees
  for (const key of Object.keys(ti).filter((k) => !shown.has(k)).sort()) lines.push(`mezo.${key}: ${gateShow(ti[key])}`)
  lines.push(`horgony: ${anchor}`, GATE_BLOCK_END)
  return lines.join('\n')
}

export interface VerifiedPermissionChange { op: string; input: Record<string, unknown>; block: string; agentText: string; agent: string; category: string; timeoutAt: number | null }

/** The approval's call, only when it is the gate's own form, for one of the gate's permission ops, hashing to the
 *  approval's content hash, with the gate's block in the description, filed by an agent name (isRequesterName). Null
 *  for anything else. Never throws. */
export function verifiedPermissionChange(approval: Approval): VerifiedPermissionChange | null {
  return verifiedGateCall(approval, PERMISSION_CHANGE_CATEGORY, PERMISSION_OPS)
}

/** GCALGROMZOKIND1219: the same filter for a calendar_invite request, over the gate's calendar ops. */
export function verifiedCalendarInvite(approval: Approval): VerifiedPermissionChange | null {
  return verifiedGateCall(approval, CALENDAR_INVITE_CATEGORY, CALENDAR_OPS)
}

function verifiedGateCall(approval: Approval, category: string, ops: Readonly<Record<string, string | null>>): VerifiedPermissionChange | null {
  try {
    if (approval.category !== category || !approval.content_hash || typeof approval.action_payload !== 'string') return null
    if (!isRequesterName(approval.agent_id)) return null
    const p: unknown = JSON.parse(approval.action_payload)
    if (p === null || typeof p !== 'object' || Array.isArray(p)) return null
    const o = p as Record<string, unknown>
    // the gate's _payload_matches: the payload re-dumped is exactly canonical(op, input), so no other key
    if (Object.keys(o).sort().join(',') !== 'input,op') return null
    const { op, input } = o
    if (typeof op !== 'string' || !Object.prototype.hasOwnProperty.call(ops, op)) return null
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return null
    const ti = input as Record<string, unknown>
    if (!Object.keys(ti).every((k) => KEY_RE.test(k))) return null
    const anchor = createHash('sha256').update(gateCanonical({ op, input: ti }), 'utf8').digest('hex')
    if (anchor !== approval.content_hash) return null
    const block = gateSummaryBlock(op, ti, anchor, ops[op])
    const desc = approval.action_description ?? ''
    if (!desc.includes(block)) return null
    const agentText = desc.split(block).join('\n').trim()
    if (mimicsGateBlock(agentText, anchor)) return null
    return { op, input: ti, block, agentText, agent: approval.agent_id, category, timeoutAt: approval.timeout_at ?? null }
  } catch {
    return null
  }
}

// Controls (a line break kept), bidi controls and invisible characters: dropped from the agent's text on the card, so
// it cannot reorder or hide what the owner reads next to the verified block.
// U+2061-2064 (invisible operators) and the tag characters (U+E0000-E007F) too (Dani 3600 review).
const UNSAFE_RX = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B-\u200D\u2060-\u2064\uFEFF\u00AD\u2028\u2029\u{E0000}-\u{E007F}]/gu

// Not ASCII, not a letter and not a combining mark (emoji, U+2E3B, U+FDFD, NBSP): "?" on the card, so no character is
// wider than 2 columns (Dani 102821, Samu 102824); the full text stays on the dashboard. A letter here folds to a-z
// (mimicsGateBlock), so it is no wider than "m".
const WIDE_RX = /[^\x00-\x7F\p{L}\p{M}]/gu

function columns(c: string): number { return c.codePointAt(0)! < 0x80 ? 1 : 2 }

/** One line of the agent's text as marked lines of at most AGENT_LINE_COLS columns: broken at the last space that fits
 *  (the space dropped), else hard where the next character would not fit. */
function markedLines(line: string): string[] {
  const room = AGENT_LINE_COLS - Array.from(AGENT_LINE_MARK).reduce((n, c) => n + columns(c), 0)
  let rest = Array.from(line)
  const out: string[] = []
  for (;;) {
    let fit = 0
    for (let w = 0; fit < rest.length && w + columns(rest[fit]) <= room; fit++) w += columns(rest[fit])
    if (fit === rest.length) { out.push(AGENT_LINE_MARK + rest.join('')); return out }
    const space = rest.lastIndexOf(' ', fit)
    const cut = space > 0 ? space : fit
    out.push(AGENT_LINE_MARK + rest.slice(0, cut).join(''))
    rest = rest.slice(space > 0 ? space + 1 : fit)
  }
}

const GATE_MARKER_FLAT =GATE_BLOCK_START.toLowerCase().replace(/[^a-z0-9]/g, '')

/** The agent's own text could read as the gate's block (Dani 3600 reviews: a second, look-alike block with the same
 *  heading and anchor fits in the shown part, and an exact-string check misses look-alike letters, full-width forms,
 *  NBSP, markdown, a split or cut anchor). Folded (NFKC, lower case, accents off), the text must hold only a-z letters,
 *  and with everything but a-z0-9 removed it must not hold the marker, "horgony" or the anchor's first 8 characters.
 *  Else the row is not_verifiable (the dashboard shows it). The characters UNSAFE_RX drops from the card are no letters,
 *  and the a-z0-9 compare drops them too. */
function mimicsGateBlock(agentText: string, anchor: string): boolean {
  const folded = agentText.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  if (/[^\P{L}a-z]/u.test(folded)) return true
  const flat = folded.replace(/[^a-z0-9]/g, '')
  return flat.includes(GATE_MARKER_FLAT) || flat.includes('horgony') || flat.includes(anchor.slice(0, 8))
}

const T = {
  hu: {
    title: 'Jogosultság-változás',
    publicWarning: 'FIGYELEM: NYILVÁNOS megosztás: a fájlt bárki megnyithatja, akinél a link van (anyone), vagy egy egész domain (domain).',
    requester: (a: string) => `Kérő ügynök: ${a}`,
    verified: 'A kapu összefoglalója (ez a hívás, a horgony köti):',
    agentText: 'Az ügynök indoklása (nem ellenőrzött):',
    more: (n: number) => `(+${n} karakter: a teljes szöveg a dashboardon)`,
    once: `A jóváhagyást az ügynök a megadása után ${GATE_WINDOW_MIN} percen belül, egyszer használhatja fel: ugyanezt a hívást küldi el újra.`,
  },
  en: {
    title: 'Permission change',
    publicWarning: 'WARNING: PUBLIC share. Anyone with the link (anyone), or a whole domain, gets access to the file.',
    requester: (a: string) => `Requesting agent: ${a}`,
    verified: 'The gate\'s summary (this call, bound by the anchor):',
    agentText: 'The agent\'s reasoning (not verified):',
    more: (n: number) => `(+${n} characters: the full text is on the dashboard)`,
    once: `The agent can use the approval once, within ${GATE_WINDOW_MIN} minutes after you give it: it sends this same call again.`,
  },
}

export function permissionChangeTitle(lang: ApprovalLang): string { return T[lang].title }

/** GCALGROMZOKIND1219: the calendar_invite card's title (the rest of the card is the permission_change card's). */
const CALENDAR_TITLE: Record<ApprovalLang, string> = { hu: 'Naptár-művelet', en: 'Calendar action' }
export function calendarInviteTitle(lang: ApprovalLang): string { return CALENDAR_TITLE[lang] }

/** The card's body: the public warning first (anyone or domain), then the gate's block, the decision deadline and the
 *  approval's use window, then the agent's own text, labelled not verified and cut to PERMISSION_AGENT_TEXT_MAX characters. */
export function renderPermissionChange(v: VerifiedPermissionChange, lang: ApprovalLang): string {
  const t = T[lang]
  const lines: string[] = []
  // the warning speaks of a shared file; a calendar call's public visibility is the block's own NYILVANOS line. An
  // image upload of PUBLIC_LINK_OPS is a public share of the uploaded image (Samu 105425, 3)
  if (v.category === PERMISSION_CHANGE_CATEGORY && (isPublicShare(v.input) || PUBLIC_LINK_OPS.has(v.op))) lines.push(t.publicWarning)
  const deadline = decisionDeadline(v.timeoutAt, lang)
  lines.push(t.requester(v.agent), '', t.verified, v.block, '', ...(deadline ? [deadline] : []), t.once)
  const text = Array.from(v.agentText.replace(UNSAFE_RX, '').replace(WIDE_RX, '?'))
  if (text.join('').trim()) {
    // Every line of the agent's text carries AGENT_LINE_MARK, which the gate's block never uses (Dani 6400664620, Samu
    // 102788): a look-alike block in it shows the mark on each line, whatever letters it uses. After UNSAFE_RX the only
    // line break left is "\n". A line past AGENT_LINE_COLS is broken here (Dani 102807, Samu 102824), so the app's own
    // wrap does not start an unmarked line. The real block, the labels and our own "more" line stay unmarked.
    const shown = text.slice(0, PERMISSION_AGENT_TEXT_MAX).join('').split('\n').flatMap(markedLines).join('\n')
    lines.push('', t.agentText, shown + (text.length > PERMISSION_AGENT_TEXT_MAX ? `\n${t.more(text.length - PERMISSION_AGENT_TEXT_MAX)}` : ''))
  }
  return lines.join('\n')
}
