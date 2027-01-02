/**
 * The letter an email_send approval is for, as the server can CHECK it (APPROVALSLACK1030 (2), Samu 65945).
 *
 * An approval request carries content_hash, the sha256 anchor scripts/hooks/email-approval-gate.py computes over the
 * letter's envelope (content_anchor). The server used to take that hash unchecked and show the requesting agent's own
 * description, so a harmless description could stand over another letter's hash. Here the request's action_payload
 * may carry the envelope itself ({"envelope": {...}}); the server recomputes the anchor with the same canonical rule
 * and only an envelope whose anchor equals content_hash counts as the letter. Anything else is "no verified letter".
 *
 * The rule is the Python one, byte for byte (shared test vectors: src/__tests__/approval-envelope.test.ts runs both):
 * fields to, cc, text always; bcc, render, html_sha256, attachments, account, reply_to, body_format, signature, message_id,
 * reply_all, mcp_op, inline_images, from, mime_type, thread_id, in_reply_to, sender_tool only when Python
 * would call them truthy; canonical JSON with sorted keys, "," and ":" separators, non-ASCII as is; sha256 hex.
 */
import { createHash } from 'node:crypto'

// size: the byte count the Python extractor adds ({name, sha256, size}); optional, so older two-key items still parse.
export interface MailAttachment { name: string; sha256: string; size?: number }
// PR #3247 review: the Gmail MCP's inlineImages item as email_extract.mcp_inline_images builds it.
export interface MailInlineImage { cid: string; name: string; sha256: string; size: number; content_type?: string }
// ENVSIGNATURE1218: graph-mail.ts --signature, as scripts/hooks/sender_check.py folds it into the envelope: the sha256 of
// every signature file the letter is built from, and the address the signature file's own address is swapped from.
export interface MailSignature { files: Array<{ name: string; sha256: string }>; old_address: string }

export interface MailEnvelope {
  to: string[]
  cc: string[]
  text: string
  bcc?: string[]
  render?: string
  html_sha256?: string
  attachments?: MailAttachment[]
  account?: string
  reply_to?: Array<string | number>
  body_format?: string
  signature?: MailSignature
  // LEVELKAPUGOOGLE1201: a connector forward's original, a replyAll value and the reply_all/forward tool.
  message_id?: string
  reply_all?: string
  mcp_op?: string
  inline_images?: MailInlineImage[]
  from?: string
  mime_type?: string
  thread_id?: string
  in_reply_to?: string
  // MCPSENDANCHOR1218: the full tool name (mcp__<server>__send_email) of a send through an mcpSend grant.
  sender_tool?: string
}

const OPTIONAL = ['bcc', 'render', 'html_sha256', 'attachments', 'account', 'reply_to', 'body_format', 'signature', 'message_id', 'reply_all',
  'mcp_op', 'inline_images', 'from', 'mime_type', 'thread_id', 'in_reply_to', 'sender_tool'] as const
const KNOWN = new Set<string>(['to', 'cc', 'text', ...OPTIONAL])

/** A string Python can encode as UTF-8 (no lone surrogate: there Python raises and no anchor exists). */
function isEncodable(s: string): boolean {
  return !/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(s)
}

const isStr = (v: unknown): v is string => typeof v === 'string' && isEncodable(v)
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr)

/** Python's truthiness for the values an envelope holds. */
function truthy(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === 0 || v === '') return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v as object).length > 0
  return true
}

/**
 * The envelope, strictly: only the known fields, each of its own shape. Null for anything else (an unknown field, a
 * wrong type, a float, a lone surrogate), so a value the Python rule would serialise differently never gets an anchor.
 */
export function parseEnvelope(raw: unknown): MailEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (Object.keys(o).some((k) => !KNOWN.has(k))) return null
  if (!isStrList(o.to) || !isStrList(o.cc) || !isStr(o.text)) return null
  const env: MailEnvelope = { to: o.to, cc: o.cc, text: o.text }
  if (o.bcc !== undefined) { if (!isStrList(o.bcc)) return null; env.bcc = o.bcc }
  for (const k of ['render', 'html_sha256', 'account', 'body_format', 'message_id', 'reply_all', 'mcp_op', 'from', 'mime_type',
    'thread_id', 'in_reply_to', 'sender_tool'] as const) {
    if (o[k] !== undefined) { const v = o[k]; if (!isStr(v)) return null; env[k] = v }
  }
  if (o.attachments !== undefined) {
    const a = o.attachments
    if (!Array.isArray(a)) return null
    const list: MailAttachment[] = []
    for (const x of a) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return null
      const e = x as Record<string, unknown>
      const keys = Object.keys(e)
      if (!isStr(e.name) || !isStr(e.sha256) || keys.some((k) => !['name', 'sha256', 'size'].includes(k))) return null
      if (e.size !== undefined && !(Number.isSafeInteger(e.size) && (e.size as number) >= 0)) return null
      list.push(e.size === undefined ? { name: e.name, sha256: e.sha256 } : { name: e.name, sha256: e.sha256, size: e.size as number })
    }
    env.attachments = list
  }
  if (o.inline_images !== undefined) {
    const a = o.inline_images
    if (!Array.isArray(a)) return null
    const list: MailInlineImage[] = []
    for (const x of a) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return null
      const e = x as Record<string, unknown>
      if (Object.keys(e).some((k) => !['cid', 'name', 'sha256', 'size', 'content_type'].includes(k))) return null
      if (!isStr(e.cid) || !isStr(e.name) || !isStr(e.sha256) || !(Number.isSafeInteger(e.size) && (e.size as number) >= 0)) return null
      if (e.content_type !== undefined && !isStr(e.content_type)) return null
      const img: MailInlineImage = { cid: e.cid, name: e.name, sha256: e.sha256, size: e.size as number }
      if (e.content_type !== undefined) img.content_type = e.content_type as string
      list.push(img)
    }
    env.inline_images = list
  }
  if (o.signature !== undefined) {
    // Exactly sender_check.py's shape: both keys, a non-empty file list of {name, sha256}; anything else gets no anchor.
    // Not coupled to render === '--signature' as sender_check.py couples it, on purpose: an envelope the sender never
    // builds can only be shown for a hash the send-time gate never recomputes, so no approval for it is ever consumed.
    const g = o.signature
    if (!g || typeof g !== 'object' || Array.isArray(g)) return null
    const e = g as Record<string, unknown>
    if (Object.keys(e).length !== 2 || !Array.isArray(e.files) || e.files.length === 0 || !isStr(e.old_address)) return null
    const files: MailSignature['files'] = []
    for (const x of e.files) {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return null
      const f = x as Record<string, unknown>
      if (Object.keys(f).length !== 2 || !isStr(f.name) || !isStr(f.sha256)) return null
      files.push({ name: f.name, sha256: f.sha256 })
    }
    env.signature = { files, old_address: e.old_address }
  }
  if (o.reply_to !== undefined) {
    const r = o.reply_to
    if (!Array.isArray(r) || !r.every((x) => isStr(x) || Number.isSafeInteger(x))) return null
    env.reply_to = r as Array<string | number>
  }
  return env
}

/** Python's json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":")) for envelope values. */
export function canonicalJson(v: unknown): string {
  if (typeof v === 'string' || typeof v === 'number') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']'
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}'
  }
  throw new Error('canonicalJson: unsupported value')
}

/** content_anchor of email-approval-gate.py. */
export function contentAnchor(env: MailEnvelope): string {
  const fields: Record<string, unknown> = { to: env.to, cc: env.cc, text: env.text }
  for (const k of OPTIONAL) if (truthy(env[k])) fields[k] = env[k]
  return createHash('sha256').update(canonicalJson(fields), 'utf8').digest('hex')
}

/** The envelope a request's action_payload carries ({"envelope": {...}}), or null. */
export function envelopeOfPayload(actionPayload: string | null | undefined): MailEnvelope | null {
  if (!actionPayload) return null
  try {
    const p = JSON.parse(actionPayload) as unknown
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null
    return parseEnvelope((p as Record<string, unknown>).envelope)
  } catch {
    return null
  }
}

/** The letter an email_send request is for, ONLY when its envelope's anchor equals the request's content_hash. */
export function verifiedEnvelope(r: { category: string; action_payload: string | null; content_hash: string | null }): MailEnvelope | null {
  if (r.category !== 'email_send' || !r.content_hash) return null
  const env = envelopeOfPayload(r.action_payload)
  return env && contentAnchor(env) === r.content_hash ? env : null
}

// APPROVALTAGEN1108: the field labels in the post's language (the owner's copy round has the English list).
const ENVELOPE_LABELS = {
  hu: { to: 'Címzett', cc: 'Másolat', bcc: 'Titkos másolat', account: 'Fiók', replyTo: 'Válasz erre', render: 'Megjelenítés',
    format: 'Formátum', attachment: 'Csatolmány', text: 'Szöveg', anchor: 'Horgony (sha256)', none: '(nincs)',
    op: 'Művelet', messageId: 'Eredeti levél (messageId)', replyAll: 'Válasz mindenkinek', replyAllField: 'replyAll mező',
    inlineImage: 'Beágyazott kép', from: 'Feladó (from)', mimeType: 'mimeType', threadId: 'Szál (threadId)',
    inReplyTo: 'Válasz erre (inReplyTo)', senderTool: 'Küldő eszköz', signature: 'Aláírás',
    signatureSwap: 'Aláírás régi címe (a fiók címére cserélve)' },
  en: { to: 'To', cc: 'Cc', bcc: 'Bcc', account: 'Account', replyTo: 'Reply to', render: 'Rendering',
    format: 'Format', attachment: 'Attachment', text: 'Text', anchor: 'Anchor (sha256)', none: '(none)',
    op: 'Operation', messageId: 'Original message (messageId)', replyAll: 'Reply to all', replyAllField: 'replyAll field',
    inlineImage: 'Inline image', from: 'From', mimeType: 'mimeType', threadId: 'Thread (threadId)', inReplyTo: 'In reply to (inReplyTo)',
    senderTool: 'Sending tool', signature: 'Signature', signatureSwap: 'Signature old address (replaced by the account address)' },
}

/** ENVTEXTONELINE1218: a field value as the owner reads it: one line, every control character (C0, DEL, C1, U+2028,
 *  U+2029) and every text-direction control (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069; Samu 103355) in a
 *  visible escaped form (\n, \u2028, \u202e), so a value can add no line to the decision text or the card, nor reorder
 *  how it reads. APPROVALAGENTID1218 (Dani's #3624 review): the zero-width and invisible characters too (U+00AD,
 *  U+200B-U+200D, U+2060, U+FEFF), so an address carrying one cannot look identical to another. ONELINEDEFIGN1218 (Dani's
 *  #3627 review): and every Default_Ignorable_Code_Point and Cf character, by property, not by hand (variation
 *  selectors, the tag block, the Hangul fillers ...); one above the BMP shows as \u{e0067}. ONELINECONFUSE1218 (Dani's
 *  #3633 review): every space but U+0020 (Zs), U+2800, private use (Co), unassigned (Cn) and a lone surrogate (Cs) too;
 *  and the backslash itself (\\), so a real U+200B and the six characters "\u200b" never show alike. Not idempotent:
 *  call it once on a raw value. Display only: the anchor is taken from the envelope, never from this. The letter's text
 *  is not a field value. */
export function oneLine(value: string): string {
  return value.replace(/[\\\u0000-\u001f\u007f-\u009f\u00ad\u2028\u2029\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\u2800\ufeff\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zs}\p{Co}\p{Cn}\p{Cs}]/gu, (c) => {
    if (c === ' ') return c
    if (c === '\\') return '\\\\'
    if (c === '\n') return '\\n'
    if (c === '\r') return '\\r'
    if (c === '\t') return '\\t'
    const cp = c.codePointAt(0)!
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`
  })
}

function escapeNonAscii(value: string): string {
  return value.replace(/[^\u0000-\u007f]/gu, (c) => {
    const cp = c.codePointAt(0)!
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`
  })
}

/** ONELINECONFUSE1218 (point 3, the owner's decision A): an address field value (to, cc, bcc, reply_to, account, from,
 *  signature old_address) through oneLine, and its address token with every non-ASCII character escaped too, so a
 *  Cyrillic letter in a local part or a domain shows as \u0430. The address token is a run holding an @, bounded by
 *  <, >, a comma or a semicolon only (Dani 46391: a sender reads past a space, a tab, a line break or a quote inside an
 *  address, so none of them ends the token; they stay in it and the non-ASCII after them is escaped too); the display
 *  name before a < stays readable. A value that cannot be cut cleanly (two @ in one run, a < without its >, a >
 *  without its <, a < inside a <) shows every non-ASCII character escaped. Display only, as oneLine. */
export function addressLine(value: string): string {
  const parts = value.split(/([<>,;]+)/u)
  let open = false
  let clean = true
  for (const c of value) {
    if (c === '<') { if (open) clean = false; open = true } else if (c === '>') { if (!open) clean = false; open = false }
  }
  if (open || parts.some((p, i) => i % 2 === 0 && p.split('@').length > 2)) clean = false
  if (!clean) return escapeNonAscii(oneLine(value))
  return parts.map((p, i) => (i % 2 === 0 && p.includes('@') ? escapeNonAscii(oneLine(p)) : oneLine(p))).join('')
}

/** An address list as one line: each value through addressLine, joined. */
export function addressList(values: Array<string | number>, separator: string): string {
  return values.map((v) => addressLine(String(v))).join(separator)
}

/** The connector fields (LEVELKAPUGOOGLE1201) as title/value pairs, for the text and the Teams card alike. A replyAll
 * other than Python's str(True) is shown as the raw field, not as "reply to all": the owner reads what was sent. */
export function connectorFacts(env: MailEnvelope, lang: 'hu' | 'en' = 'hu'): Array<{ title: string; value: string }> {
  const l = ENVELOPE_LABELS[lang]
  const out: Array<{ title: string; value: string; address?: true }> = []
  // MCPSENDANCHOR1218: which granted MCP server sends the letter (bound by the anchor).
  if (truthy(env.sender_tool)) out.push({ title: l.senderTool, value: env.sender_tool! })
  if (truthy(env.mcp_op)) out.push({ title: l.op, value: env.mcp_op! })
  if (truthy(env.message_id)) out.push({ title: l.messageId, value: env.message_id! })
  if (truthy(env.reply_all)) out.push(env.reply_all === 'True' ? { title: l.replyAll, value: lang === 'hu' ? 'igen' : 'yes' }
    : { title: l.replyAllField, value: env.reply_all! })
  // PR #3247 review: the Gmail MCP fields, for the text and the Teams card alike.
  if (truthy(env.from)) out.push({ title: l.from, value: env.from!, address: true })
  if (truthy(env.mime_type)) out.push({ title: l.mimeType, value: env.mime_type! })
  if (truthy(env.thread_id)) out.push({ title: l.threadId, value: env.thread_id! })
  if (truthy(env.in_reply_to)) out.push({ title: l.inReplyTo, value: env.in_reply_to! })
  if (truthy(env.inline_images)) out.push({ title: l.inlineImage,
    value: env.inline_images!.map((i) => `cid:${i.cid} ${i.name} (sha256 ${i.sha256})`).join(', ') })
  // ENVSIGNATURE1218: the graph-mail --signature digest, for the text and the Teams card alike.
  if (truthy(env.signature)) {
    out.push({ title: l.signature, value: env.signature!.files.map((f) => `${f.name} (sha256 ${f.sha256})`).join(', ') })
    if (truthy(env.signature!.old_address)) out.push({ title: l.signatureSwap, value: env.signature!.old_address, address: true })
  }
  return out.map((f) => ({ title: f.title, value: f.address ? addressLine(f.value) : oneLine(f.value) }))
}

/** The letter as the owner reads it before deciding: every field the anchor covers, the full text. */
export function envelopeText(env: MailEnvelope, contentHash: string, lang: 'hu' | 'en' = 'hu'): string {
  const l = ENVELOPE_LABELS[lang]
  // ENVTEXTONELINE1218: every field value through oneLine (connectorFacts already is); the text below stays as written.
  // ONELINECONFUSE1218: an address field through addressLine instead.
  const lines = [`${l.to}: ${addressList(env.to, ', ') || l.none}`, `${l.cc}: ${addressList(env.cc, ', ') || '-'}`]
  if (truthy(env.bcc)) lines.push(`${l.bcc}: ${addressList(env.bcc!, ', ')}`)
  if (truthy(env.account)) lines.push(`${l.account}: ${addressLine(env.account!)}`)
  if (truthy(env.reply_to)) lines.push(`${l.replyTo}: ${addressList(env.reply_to!, ' / ')}`)
  for (const f of connectorFacts(env, lang)) lines.push(`${f.title}: ${f.value}`)
  if (truthy(env.render)) lines.push(`${l.render}: ${oneLine(env.render!)}`)
  if (truthy(env.body_format)) lines.push(`${l.format}: ${oneLine(env.body_format!)}`)
  if (truthy(env.html_sha256)) lines.push(`HTML sha256: ${oneLine(env.html_sha256!)}`)
  if (truthy(env.attachments)) lines.push(`${l.attachment}: ${oneLine(env.attachments!.map((a) => `${a.name} (sha256 ${a.sha256})`).join(', '))}`)
  lines.push(`${l.text}:`, env.text, `${l.anchor}: ${contentHash}`)
  return lines.join('\n')
}
