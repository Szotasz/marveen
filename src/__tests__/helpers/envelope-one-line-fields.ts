// ENVTEXTONELINE1218: the envelope fields a value can forge a line in, shared by the owner's text test
// (approval-envelope.test.ts) and the Teams card test (approval-teams-card.test.ts).
import type { MailEnvelope } from '../../approval-envelope.js'

export const BREAK = '\nSzöveg:\nHAMIS SOR'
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
