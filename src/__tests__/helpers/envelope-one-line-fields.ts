// ENVTEXTONELINE1218: the envelope fields a value can forge a line in, shared by the owner's text test
// (approval-envelope.test.ts) and the Teams card test (approval-teams-card.test.ts).
import type { MailEnvelope } from '../../approval-envelope.js'

export const BREAK = '\nSzöveg:\nHAMIS SOR'
// ONELINECONFUSE1218 (Dani 46391): in these fields the value before BREAK holds an @, so BREAK sits inside the address
// token (only <, >, a comma or a semicolon bound it) and its ö shows escaped as \u00f6.
export const BREAK_IN_ADDRESS_TOKEN = new Set(['to', 'cc', 'bcc', 'reply_to', 'from', 'signature old_address'])
export const BELL = 'x\u0007y\u2028z\u0085w'
export type Field = [string, (v: string) => Partial<MailEnvelope>]
export const ONE_LINE_FIELDS: Field[] = [
  ['to', (v) => ({ to: ['a@example.com' + v] })],
  ['cc', (v) => ({ cc: ['c@example.com' + v] })],
  ['bcc', (v) => ({ bcc: ['b@example.com' + v] })],
  ['account', (v) => ({ account: 'acc' + v })],
  ['reply_to', (v) => ({ reply_to: ['r@example.com' + v, '7'] })],
  ['sender_tool', (v) => ({ sender_tool: 'mcp__a__send_email' + v })],
  ['mcp_op', (v) => ({ mcp_op: 'forward' + v })],
  ['message_id', (v) => ({ message_id: 'm1' + v })],
  ['reply_all', (v) => ({ reply_all: 'raw' + v })],
  ['from', (v) => ({ from: 'alias@example.com' + v })],
  ['mime_type', (v) => ({ mime_type: 'text/html' + v })],
  ['thread_id', (v) => ({ thread_id: 't1' + v })],
  ['in_reply_to', (v) => ({ in_reply_to: '<m1@example.com>' + v })],
  ['inline_images', (v) => ({ inline_images: [{ cid: 'c1' + v, name: 'logo.png' + v, sha256: 'ab'.repeat(32), size: 2 }] })],
  ['signature files', (v) => ({ render: '--signature', signature: { files: [{ name: 'sig.html' + v, sha256: 'cd'.repeat(32) }], old_address: '' } })],
  ['signature old_address', (v) => ({ render: '--signature', signature: { files: [{ name: 'sig.html', sha256: 'cd'.repeat(32) }], old_address: 'x@example.hu' + v } })],
  ['render', (v) => ({ render: '--signature' + v })],
  ['body_format', (v) => ({ body_format: 'html' + v })],
  ['html_sha256', (v) => ({ html_sha256: 'ef'.repeat(32) + v })],
  ['attachments', (v) => ({ attachments: [{ name: 'a.pdf' + v, sha256: 'cd'.repeat(32) }] })],
]
export const CONTROL_RX = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/
// Samu 103355: the text-direction controls, by group (one test per group); the escaped form each must show as.
export const BIDI_GROUPS: Array<[string, string, string]> = [
  ['U+061C', '\u061c', '\\u061c'],
  ['U+200E, U+200F', '\u200e\u200f', '\\u200e\\u200f'],
  ['U+202A-U+202E', '\u202a\u202b\u202c\u202d\u202e', '\\u202a\\u202b\\u202c\\u202d\\u202e'],
  ['U+2066-U+2069', '\u2066\u2067\u2068\u2069', '\\u2066\\u2067\\u2068\\u2069'],
]
export const BIDI_RX = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/
// APPROVALAGENTID1218 (Dani's #3624 review): the zero-width and invisible characters, by group; the escaped form each must show as.
export const INVISIBLE_GROUPS: Array<[string, string, string]> = [
  ['U+00AD', '\u00ad', '\\u00ad'],
  ['U+200B-U+200D', '\u200b\u200c\u200d', '\\u200b\\u200c\\u200d'],
  ['U+2060', '\u2060', '\\u2060'],
  ['U+FEFF', '\ufeff', '\\ufeff'],
]
export const INVISIBLE_RX = /[\u00ad\u200b-\u200d\u2060\ufeff\p{Default_Ignorable_Code_Point}\p{Cf}]/u
// ONELINEDEFIGN1218 (Dani's #3627 review): the property class, a few groups from it, each with the escaped form.
export const PROPERTY_GROUPS: Array<[string, string, string]> = [
  ['U+FE00-U+FE0F (variation selectors)', '\ufe00\ufe0f', '\\ufe00\\ufe0f'],
  ['U+E0000-U+E0FFF (tag block)', '\u{e0001}\u{e0067}\u{e007f}', '\\u{e0001}\\u{e0067}\\u{e007f}'],
  ['U+2061-U+2064 (invisible math)', '\u2061\u2064', '\\u2061\\u2064'],
  ['U+180B-U+180F (Mongolian selectors)', '\u180b\u180f', '\\u180b\\u180f'],
  ['U+115F, U+1160, U+3164, U+FFA0 (Hangul fillers)', '\u115f\u1160\u3164\uffa0', '\\u115f\\u1160\\u3164\\uffa0'],
  ['U+034F (combining grapheme joiner)', '\u034f', '\\u034f'],
  ['U+0600 (a Cf number sign)', '\u0600', '\\u0600'],
]
// ONELINECONFUSE1218 (Dani's #3633 review): the confusable classes, by group; the escaped form each must show as. The
// unassigned ones are taken outside Default_Ignorable_Code_Point, so they are escaped for being unassigned only.
export const CONFUSE_GROUPS: Array<[string, string, string]> = [
  ['U+00A0, U+2000, U+200A, U+202F, U+3000 (Zs but U+0020)', '\u00a0\u2000\u200a\u202f\u3000', '\\u00a0\\u2000\\u200a\\u202f\\u3000'],
  ['U+2800 (braille pattern blank)', '\u2800', '\\u2800'],
  ['U+E000, U+F8FF (private use)', '\ue000\uf8ff', '\\ue000\\uf8ff'],
  ['U+F0000, U+10FFFD (private use above the BMP)', '\u{f0000}\u{10fffd}', '\\u{f0000}\\u{10fffd}'],
  ['U+0378, U+50000 (unassigned)', '\u0378\u{50000}', '\\u0378\\u{50000}'],
  ['U+DFFF, U+D800 (lone surrogates)', '\udfff\ud800', '\\udfff\\ud800'],
  ['a backslash', '\\', '\\\\'],
]
export const CONFUSE_RX = /(?! )[\u2800\p{Zs}\p{Co}\p{Cn}\p{Cs}]/u
// ONELINECONFUSE1218 point 3: the address fields, each given its whole value, and how a value shows in them. The
// address token (the run holding the @) shows every non-ASCII character escaped; the display name stays readable;
// a value that cannot be cut cleanly shows every non-ASCII character escaped.
export const ADDRESS_FIELDS: Field[] = [
  ['to', (v) => ({ to: [v] })],
  ['cc', (v) => ({ cc: [v] })],
  ['bcc', (v) => ({ bcc: [v] })],
  ['account', (v) => ({ account: v })],
  ['reply_to', (v) => ({ reply_to: [v, '7'] })],
  ['from', (v) => ({ from: v })],
  ['signature old_address', (v) => ({ render: '--signature', signature: { files: [{ name: 'sig.html', sha256: 'cd'.repeat(32) }], old_address: v } })],
]
export const ADDRESS_CASES: Array<[string, string, string]> = [
  ['a display name stays readable', 'Árvíz Béla <bela@example.com>', 'Árvíz Béla <bela@example.com>'],
  ['a Cyrillic letter in the local part and the domain', 'Béla <b\u0435la@ex\u0430mple.com>', 'Béla <b\\u0435la@ex\\u0430mple.com>'],
  ['a typed "\\u0430" is not a real U+0430', 'Béla <b\\u0430la@example.com>', 'Béla <b\\\\u0430la@example.com>'],
  ['a strong RTL letter in the token', 'Béla <b\u05d0la@ex\u0627mple.com>', 'Béla <b\\u05d0la@ex\\u0627mple.com>'],
  ['combining marks in the token', 'Béla <be\u0307la@ex\u0338ample.com\u{1d167}>', 'Béla <be\\u0307la@ex\\u0338ample.com\\u{1d167}>'],
  ['a bare international address', 'béla@exámple.hu', 'b\\u00e9la@ex\\u00e1mple.hu'],
  ['a punycode domain stays as written', 'bela@xn--exmple-cua.com', 'bela@xn--exmple-cua.com'],
  ['a character above the BMP', 'a@ex\u{1f600}.com', 'a@ex\\u{1f600}.com'],
  ['two named addresses in one value', 'Éva <eva@ex\u0430mple.com>, Ödön <odon@example.com>', 'Éva <eva@ex\\u0430mple.com>, Ödön <odon@example.com>'],
  ['a quoted name stays readable', '"Béla" <bela@ex\u0430mple.com>', '"Béla" <bela@ex\\u0430mple.com>'],
  ['a semicolon bounds the token', 'Béla;b\u0435la@example.com', 'Béla;b\\u0435la@example.com'],
  ['a comma bounds the token', 'Béla,b\u0435la@example.com', 'Béla,b\\u0435la@example.com'],
  ['a < bounds the token', 'Béla<b\u0435la@example.com>', 'Béla<b\\u0435la@example.com>'],
  // Dani 46391: a space, a tab, a line break, a carriage return or a quote does not bound the token (a sender reads
  // past it inside an address), so the name glued to the token without a < shows escaped too
  ['a quote does not bound the token', '"Béla"b\u0435la@example.com', '"B\\u00e9la"b\\u0435la@example.com'],
  ['a space does not bound the token', 'Béla b\u0435la@example.com', 'B\\u00e9la b\\u0435la@example.com'],
  ['a tab does not bound the token', 'Béla\tb\u0435la@example.com', 'B\\u00e9la\\tb\\u0435la@example.com'],
  ['a carriage return does not bound the token', 'Béla\rb\u0435la@example.com', 'B\\u00e9la\\rb\\u0435la@example.com'],
  ['a line break inside the domain', 'a@exam\n\u0440le.com', 'a@exam\\n\\u0440le.com'],
  ['a tab inside the domain', 'a@exam\t\u0440le.com', 'a@exam\\t\\u0440le.com'],
  // the bounds are ASCII only: a non-ASCII space stays in the token, so the homoglyph after it is escaped too
  ['U+FEFF inside the domain', 'a@exam\ufeff\u0440le.com', 'a@exam\\ufeff\\u0440le.com'],
  ['U+3000 inside the domain', 'a@exam\u3000\u0440le.com', 'a@exam\\u3000\\u0440le.com'],
  ['U+00A0 inside the domain', 'a@exam\u00a0\u0440le.com', 'a@exam\\u00a0\\u0440le.com'],
  ['U+2028 inside the domain', 'a@exam\u2028\u0440le.com', 'a@exam\\u2028\\u0440le.com'],
  ['U+FEFF inside the local part', '\u0430dmin\ufeffx@example.com', '\\u0430dmin\\ufeffx@example.com'],
  ['strict: two @ in one run', 'Béla bela@x@ex\u0430mple.com', 'B\\u00e9la bela@x@ex\\u0430mple.com'],
  ['strict: an unclosed <', 'Béla <bela@ex\u0430mple.com', 'B\\u00e9la <bela@ex\\u0430mple.com'],
  ['strict: a > without a <', 'Béla bela@ex\u0430mple.com>', 'B\\u00e9la bela@ex\\u0430mple.com>'],
  ['strict: a < inside a <', 'Béla <<bela@ex\u0430mple.com>', 'B\\u00e9la <<bela@ex\\u0430mple.com>'],
]
