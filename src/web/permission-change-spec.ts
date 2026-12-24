// GROMZOPERMCHG1217: a permission_change approval (a Drive share or permission change) on the owner's Gromzo app.
// The row is filed by the AGENT (POST /api/approvals), as the sharing gate (scripts/hooks/calendar-invite-gate.py)
// tells it: the description must hold the gate's owner summary block verbatim, the payload is the canonical
// {"op", "input"} call, and the content hash is sha256 of that canonical JSON. The gate lets the call through only for
// such a row. This file is the ONLY filter of the Gromzo post (Samu 45420, 1): a row goes out only when the gate itself,
// run on the stored payload, names the row's category, an anchor equal to the approval's content hash, and a block the
// description holds verbatim. Anything else is not_verifiable (null).
//
// GSHAREDFOLDERGATE1219 (Marveen 105544 (B)): the block comes from the gate's own --render-block mode
// (gate-block-render.ts), never from a port: there is one block, so the PR-1 state-dependent lines need no second
// copy. The same check runs when the request is filed (verifyGateFiling, POST /api/approvals on an install with
// Gromzo: a refusal is a 422/503 to the agent, with the gate's recipe, and no row) and when a stored row is posted
// (verifyGateRow). The agent's own words come in a separate, labelled "not verified" part of the card.
import type { Approval } from '../db.js'
import { decisionDeadline, type ApprovalLang } from './approval-texts.js'
import { renderGateBlock, type GateRenderOk } from './gate-block-render.js'

export const PERMISSION_CHANGE_CATEGORY = 'permission_change'

/** GCALGROMZOKIND1219: a calendar_invite request goes to the Gromzo app on the same filter as a permission_change one. */
export const CALENDAR_INVITE_CATEGORY = 'calendar_invite'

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

/** GSHAREDFOLDERGATE1219 (Dani 47607 K4): the resolved_by of an open request closed because the same requester filed
 *  the same call (content_hash) again with the gate's current block: the system's close, not the owner's decision.
 *  Here, not in routes/approvals.ts, so the Gromzo watcher can name it (that route imports the watcher). */
export const SUPERSEDED_GATE_BLOCK = 'superseded_gate_block'

/** The requesting agent's name: the alphabet of routes/approvals.ts isForAgentName (that file imports this one, so it
 *  is repeated here, as approver-access.ts isScopeAgent does); a test pins the two together. A row whose agent_id is
 *  anything else is not_verifiable: the name stands on the card above the verified block (Samu 3600 review). */
export function isRequesterName(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v)
}


/** A verified gate call: the gate's block, the rest of the description as the agent's text, and whether the call makes
 *  something public (the gate's own `public`: an anyone/domain share, a public visibility, a public-link image upload). */
export interface VerifiedPermissionChange { block: string; agentText: string; agent: string; category: string; timeoutAt: number | null; public: boolean }

/** What an agent gets back to file again deterministically: the gate's block, canonical JSON and anchor. */
export interface GateRecipe { block: string; canon: string; anchor: string }
export type GateFilingCode =
  | 'bad_requester' | 'too_large' | 'bad_payload' | 'unknown_op' | 'bad_key' | 'not_gated' | 'category_mismatch'
  | 'hash_mismatch' | 'block_missing' | 'mimics_block' | 'unavailable' | 'timeout' | 'busy' | 'bad_output'
export type GateFilingResult =
  | { ok: true; verified: VerifiedPermissionChange; render: GateRenderOk }
  | { ok: false; status: 422 | 503; code: GateFilingCode; message: string; retry: boolean; recipe?: GateRecipe }

// The plan's error table: HTTP status, whether the same agent can file again with a fix, and the message (Hungarian:
// the agents read it) naming the failed check and the fix.
const REFUSALS: Record<GateFilingCode, { status: 422 | 503; retry: boolean; message: string }> = {
  bad_requester: { status: 422, retry: false, message: 'A kérő (agent_id) nem ügynöknév-alakú (betű, szám, _ és -, legfeljebb 64): a kártyán a név a kapu összefoglalója fölött áll.' },
  too_large: { status: 422, retry: false, message: 'A kérés túl nagy: a payload legfeljebb 32 KiB, a kérés törzse legfeljebb 256 KiB. Egy hívás, egy kérés.' },
  bad_payload: { status: 422, retry: false, message: 'A payload nem a kapu formája: pontosan {"op", "input"} JSON-objektum, az input objektum, NaN/Infinity és ismétlődő kulcs nélkül. A kapu tiltó üzenetének "Kanonikus JSON" sorát tedd a --payload-file fájlba.' },
  unknown_op: { status: 422, retry: false, message: 'Az op nem a naptár/megosztás kapu művelete (vagy jóváhagyással sem mehet). A kapu tiltó üzenetének "Kanonikus JSON" sorát használd.' },
  bad_key: { status: 422, retry: false, message: 'Az input egy kulcsa nem [A-Za-z0-9_]: a kapu az ilyen hívást jóváhagyással sem engedi.' },
  not_gated: { status: 422, retry: false, message: 'Ehhez a híváshoz a kapu nem kér jóváhagyást (például nincs nyilvános link): nem kell kérni, küldd el a hívást.' },
  category_mismatch: { status: 422, retry: false, message: 'A kérés kategóriája nem az, amit a kapu erre a műveletre kér. A kapu tiltó üzenetében álló approval-request parancs kategóriáját használd.' },
  hash_mismatch: { status: 422, retry: true, message: 'A --content-hash nem a payload horgonya. Kérd újra a recept horgonyával (--content-hash), ugyanezzel a --payload-file fájllal.' },
  block_missing: { status: 422, retry: true, message: 'A leírás nem tartalmazza szó szerint a kapu összefoglalóját. Tedd a leírásba a recept blokkját változtatás nélkül, és kérd újra ugyanezzel a --payload-file fájllal.' },
  mimics_block: { status: 422, retry: true, message: 'A leírás saját szövege a kapu összefoglalójára hasonlít (a jelölője, egy horgony-sor vagy a horgony eleje áll benne). Írd át a saját szöveget úgy, hogy ezek ne szerepeljenek benne, a blokk maradjon szó szerint, és kérd újra.' },
  unavailable: { status: 503, retry: true, message: 'A dashboard most nem tudja a kérést a kapuval ellenőrizni (nincs python3 értelmező). A dashboard újraindítása kell; szólj a fő ügynöknek, utána kérd újra ugyanezekkel a fájlokkal.' },
  timeout: { status: 503, retry: true, message: 'A kapu-ellenőrzés nem fejeződött be időben. Kérd újra ugyanezekkel a fájlokkal: a payload-fájl nem ürült ki.' },
  busy: { status: 503, retry: true, message: 'Most túl sok kapu-ellenőrzés fut (vagy a te előző kérésed még fut). Kérd újra ugyanezekkel a fájlokkal pár másodperc múlva: a payload-fájl nem ürült ki.' },
  bad_output: { status: 503, retry: true, message: 'A kapu-ellenőrzés hibás választ adott. Kérd újra ugyanezekkel a fájlokkal; ha ismétlődik, szólj a fő ügynöknek.' },
}

function refuse(code: GateFilingCode, recipe?: GateRecipe): Extract<GateFilingResult, { ok: false }> {
  const r = REFUSALS[code]
  return { ok: false, status: r.status, code, message: r.message, retry: r.retry, ...(recipe ? { recipe } : {}) }
}

/** GSHAREDFOLDERGATE1219: one gate-shaped request (filed, or stored) checked against the gate's own render, in this
 *  order: the requester is an agent name; the gate renders the payload (the {op, input}-only, type and key checks are
 *  the gate's, as is the payload cap's place: before anything starts); the gate's category is the request's; the
 *  gate's anchor is the content hash; the description holds the block verbatim; with [checkMimics], the agent's own
 *  text does not read as the block (Marveen 105560 D2: only where the decisions go to Gromzo). The payload goes to the
 *  gate as the stored bytes, never rebuilt here (Dani 47607 K2). Never throws. */
export async function verifyGateFiling(f: {
  category: string; agentId: string; description: string; payload: string; contentHash: string | null | undefined
  checkMimics: boolean; timeoutAt?: number | null
  /** the renderer's per-requester slot; default the requester (a filing) */
  renderKey?: string
}): Promise<GateFilingResult> {
  if (!isRequesterName(f.agentId)) return refuse('bad_requester')
  let render
  try { render = await renderGateBlock(f.payload, f.renderKey ?? f.agentId) } catch { render = { ok: false as const, code: 'bad_output' as const } }
  // the gate's internal error is the renderer's failure to the agent: 503, try again (the plan's table)
  if (!render.ok) return refuse(render.code === 'internal' ? 'bad_output' : render.code)
  const recipe: GateRecipe = { block: render.block, canon: render.canon, anchor: render.anchor }
  if (render.category !== f.category.trim()) return refuse('category_mismatch', recipe)
  if (render.anchor !== f.contentHash) return refuse('hash_mismatch', recipe)
  if (!f.description.includes(render.block)) return refuse('block_missing', recipe)
  const agentText = f.description.split(render.block).join('\n').trim()
  if (f.checkMimics && mimicsGateBlock(agentText, render.anchor)) return refuse('mimics_block', recipe)
  return {
    ok: true, render,
    verified: { block: render.block, agentText, agent: f.agentId, category: render.category, timeoutAt: f.timeoutAt ?? null, public: render.public },
  }
}

/** verifyGateRow's renderer slot: this prefix and the requester (a requester name has no ':', so no filing shares it). */
export const GATE_POST_RENDER_KEY_PREFIX = 'post:'

/** The stored row's call, only when the gate verifies it (verifyGateFiling, the mimics check included: the result goes
 *  to the owner's Gromzo app). Null for anything else, a row of another category or without a payload too. */
export async function verifyGateRow(approval: Approval): Promise<VerifiedPermissionChange | null> {
  return (await checkGateRow(approval)).verified
}

/** verifyGateRow with the reason it gave none: [transient] when the renderer failed (a 503 code: busy, timeout,
 *  unavailable, bad_output), so the same row may verify on a later try; false for a row that does not verify. */
export async function checkGateRow(approval: Approval): Promise<{ verified: VerifiedPermissionChange | null; transient: boolean }> {
  if (approval.category !== PERMISSION_CHANGE_CATEGORY && approval.category !== CALENDAR_INVITE_CATEGORY) return { verified: null, transient: false }
  if (!approval.content_hash || typeof approval.action_payload !== 'string') return { verified: null, transient: false }
  const v = await verifyGateFiling({
    category: approval.category, agentId: approval.agent_id, description: approval.action_description ?? '',
    payload: approval.action_payload, contentHash: approval.content_hash, checkMimics: true, timeoutAt: approval.timeout_at ?? null,
    // the post's own slot: the same requester filing its next request at once must not leave this card unposted ('busy');
    // a post follows only a verified filing, so a requester holds at most one filing and one post slot (Dani 47607 K3)
    renderKey: `${GATE_POST_RENDER_KEY_PREFIX}${approval.agent_id}`,
  })
  return v.ok ? { verified: v.verified, transient: false } : { verified: null, transient: v.status === 503 }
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

/** An agent's text as it may stand on a card, one entry per character: no control, bidi or invisible ones, "?" for the wide. */
export function cardAgentChars(text: string): string[] {
  return Array.from(text.replace(UNSAFE_RX, '').replace(WIDE_RX, '?'))
}

/** What cardAgentChars does to a text: whether it drops characters, and how many it shows as "?". */
export function cardAgentLoss(text: string): { hidden: boolean; replaced: number } {
  const kept = text.replace(UNSAFE_RX, '')
  return { hidden: kept !== text, replaced: kept.match(WIDE_RX)?.length ?? 0 }
}

/** Those characters as lines that each carry AGENT_LINE_MARK, none wider than AGENT_LINE_COLS. */
export function markedAgentText(chars: string[]): string {
  return chars.join('').split('\n').flatMap(markedLines).join('\n')
}

const GATE_MARKER_FLAT =GATE_BLOCK_START.toLowerCase().replace(/[^a-z0-9]/g, '')

/** The agent's own text could read as the gate's block (Dani 3600 reviews: a second, look-alike block with the same
 *  heading and anchor fits in the shown part, and an exact-string check misses look-alike letters, full-width forms,
 *  NBSP, markdown, a split or cut anchor). Folded (NFKC, lower case, accents off), the text must hold only a-z letters,
 *  and with everything but a-z0-9 removed it must not hold the marker, "horgony" or the anchor's first 8 characters.
 *  Else a filing is refused (mimics_block) and a stored row is not_verifiable. The characters UNSAFE_RX drops from the card are no letters,
 *  and the a-z0-9 compare drops them too. */
export function mimicsGateBlock(agentText: string, anchor: string): boolean {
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
  // image upload of the gate's PUBLIC_LINK_TOOLS is a public share of the uploaded image (Samu 105425, 3): both are the
  // gate's own `public` (GSHAREDFOLDERGATE1219)
  if (v.category === PERMISSION_CHANGE_CATEGORY && v.public) lines.push(t.publicWarning)
  const deadline = decisionDeadline(v.timeoutAt, lang)
  lines.push(t.requester(v.agent), '', t.verified, v.block, '', ...(deadline ? [deadline] : []), t.once)
  const text = cardAgentChars(v.agentText)
  if (text.join('').trim()) {
    // Every line of the agent's text carries AGENT_LINE_MARK, which the gate's block never uses (Dani 6400664620, Samu
    // 102788): a look-alike block in it shows the mark on each line, whatever letters it uses. After UNSAFE_RX the only
    // line break left is "\n". A line past AGENT_LINE_COLS is broken here (Dani 102807, Samu 102824), so the app's own
    // wrap does not start an unmarked line. The real block, the labels and our own "more" line stay unmarked.
    const shown = markedAgentText(text.slice(0, PERMISSION_AGENT_TEXT_MAX))
    lines.push('', t.agentText, shown + (text.length > PERMISSION_AGENT_TEXT_MAX ? `\n${t.more(text.length - PERMISSION_AGENT_TEXT_MAX)}` : ''))
  }
  return lines.join('\n')
}
