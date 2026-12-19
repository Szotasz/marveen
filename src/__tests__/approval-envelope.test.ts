// APPROVALSLACK1030 (2), Samu 65945: the server recomputes an email_send request's anchor from its envelope with the
// rule scripts/hooks/email-approval-gate.py uses (content_anchor). Shared vectors: every envelope below goes through
// the TS port AND through the real Python function (imported from the hook file), and the two must agree, so a change
// on either side that would make them disagree turns this red.
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contentAnchor, parseEnvelope, envelopeOfPayload, verifiedEnvelope, envelopeText, canonicalJson, oneLine, type MailEnvelope } from '../approval-envelope.js'
import { ONE_LINE_FIELDS, CONTROL_RX, BREAK, BELL, BIDI_GROUPS, BIDI_RX, INVISIBLE_GROUPS, INVISIBLE_RX, PROPERTY_GROUPS, CONFUSE_GROUPS, CONFUSE_RX, ADDRESS_FIELDS, ADDRESS_CASES, BREAK_IN_ADDRESS_TOKEN } from './helpers/envelope-one-line-fields.js'

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'hooks', 'email-approval-gate.py')

const VECTORS: Record<string, MailEnvelope> = {
  plain: { to: ['a@example.com'], cc: [], text: 'Tárgy: Szia\n\nRövid levél.' },
  accents_emoji: { to: ['tüttő.sára@example.hu'], cc: ['b@example.com'], text: 'Árvíztűrő tükörfúrógép 🚀 “idézet” — ok' },
  control_chars: { to: ['a@example.com'], cc: [], text: 'tab\there\r\nback\\slash "quote" \u0001\u001f\u007f end' },
  with_bcc: { to: ['a@example.com'], cc: [], bcc: ['hidden@example.com'], text: 'x' },
  empty_optionals_left_out: { to: ['a@example.com'], cc: [], bcc: [], render: '', attachments: [], text: 'x' },
  html_and_attachments: { to: ['a@example.com'], cc: ['c@example.com'], text: 'x', render: 'html', html_sha256: 'ab'.repeat(32),
    attachments: [{ name: 'számla.pdf', sha256: 'cd'.repeat(32) }, { name: 'b.txt', sha256: 'ef'.repeat(32) }] },
  harder_mail: { to: ['a@example.com'], cc: [], text: 'x', account: 'info@example.hu', reply_to: ['INBOX', 4242], body_format: 'html' },
  no_recipients: { to: [], cc: [], text: '' },
  // LEVELKAPUGOOGLE1201: the connector fields and the extractor's {name, sha256, size} attachment item.
  connector_ops: { to: ['a@example.com'], cc: [], text: 'x', message_id: 'm2', reply_all: 'True', mcp_op: 'forward' },
  attachment_with_size: { to: ['a@example.com'], cc: [], text: 'x', attachments: [{ name: 'a.pdf', sha256: 'cd'.repeat(32), size: 1234 }] },
  // PR #3247 review: the Gmail MCP's inline images and its from/mimeType/threadId/inReplyTo fields.
  gmail_mcp: { to: ['a@example.com'], cc: [], text: 'x', from: 'alias@example.com', mime_type: 'text/html', thread_id: 't1',
    in_reply_to: '<m1@example.com>', inline_images: [{ cid: 'logo1', name: 'logo.png', sha256: 'ab'.repeat(32), size: 2, content_type: 'image/png' },
      { cid: 'logo2', name: 'b.png', sha256: 'cd'.repeat(32), size: 3 }] },
  // MCPSENDANCHOR1218: a send through an mcpSend grant names its full tool.
  mcp_send_grant: { to: ['a@example.com'], cc: [], text: 'x', sender_tool: 'mcp__posta-info__send_email' },
  // ENVSIGNATURE1218: graph-mail.ts --signature, the digest sender_check.py folds into the envelope (files + address swap).
  graph_signature: { to: ['a@example.com'], cc: [], text: 'Tárgy\nSzöveg', render: '--signature', signature: {
    files: [{ name: 'bekezdes-sablon.html', sha256: 'ab'.repeat(32) }, { name: 'signature.html', sha256: 'cd'.repeat(32) },
      { name: 'images.json', sha256: 'ef'.repeat(32) }, { name: 'logó.png', sha256: '01'.repeat(32) }], old_address: 'régi@example.hu' } },
  graph_signature_no_swap: { to: ['a@example.com'], cc: [], text: 'x', render: '--signature', signature: {
    files: [{ name: 'signature.html', sha256: 'cd'.repeat(32) }], old_address: '' } },
}

// MCPSENDANCHOR1218: the anchors every vector had BEFORE sender_tool joined the canon (taken on develop b915766b). Only
// the mcpSend path's anchor changes; every other path stays byte-identical.
const PINNED_BEFORE_SENDER_TOOL: Record<string, string> = {
  'plain': 'ef227e5fe3be0f00fb42c73bdeb0d110dd3bf9201a1ac764194262ad604212ff',
  'accents_emoji': '9db0617255bb4c73277aed01a3e3ec1ab46a0b1b908afb35f9dbc580d97638b5',
  'control_chars': 'dace31494c016701d623a276bebb49aa7371a8bdd560338a54ba4acc4e83ab50',
  'with_bcc': '641c6f2376d2547326fa1a0b881e008c2a6275952ff980f1079d5f579ba15246',
  'empty_optionals_left_out': 'cdee91d7e4ea360e87f1157b7f6d62120014e6cb76cb50a634c3699dcc155cf2',
  'html_and_attachments': '92ca580fa454fabddd6e6e196ab8effdd2986caab8e4111e2964012a691cc769',
  'harder_mail': 'b5f38e9b3f9b95b2bc1831467a88a20c6f15ba787de2d2d85c782bf059873b81',
  'no_recipients': 'c87009fc7f4396023e67718a9ee7d87507da2f82a9a4d7cddd3771e7c3abbfb9',
  'connector_ops': '42573a7d9b814fa8bc10ed54a448f8576f3467885562fca6c596e4a8dd8a79bf',
  'attachment_with_size': '4e334058334af1ba1f0dff6cd41515220c3c9ad5cea51c9d5c5ed40f29573e80',
  'gmail_mcp': '548add2a5c656c4d5bc99c186165ce0847f06469a8b982b91c6d629fe7452cad',
  // ENVSIGNATURE1218: taken on 10031862f (the signature digest, before sender_tool joined the canon).
  'graph_signature': '7351c18c9ed74d82c6c4c96ab67f90de1f55412e9618784dcfe60e9ed51fb118',
  'graph_signature_no_swap': 'af3bbf7c0f0c316501922a336b4783e85f5f6abb762c9bbc0e1743f9f0792350',
}


function pythonAnchors(envs: Record<string, MailEnvelope>): Record<string, string> {
  const code = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("gate", sys.argv[1])',
    'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'envs = json.loads(sys.stdin.read())',
    'print(json.dumps({k: m.content_anchor(v) for k, v in envs.items()}))',
  ].join('\n')
  return JSON.parse(execFileSync('python3', ['-I', '-c', code, HOOK], { input: JSON.stringify(envs), encoding: 'utf-8', timeout: 20_000 }))
}

describe('content_anchor: the TS port and the Python hook agree', () => {
  it('every shared vector gives the same anchor on both sides', () => {
    const py = pythonAnchors(VECTORS)
    for (const [name, env] of Object.entries(VECTORS)) expect(contentAnchor(env), name).toBe(py[name])
  })

  it('every vector without sender_tool keeps the anchor it had before sender_tool joined (MCPSENDANCHOR1218)', () => {
    for (const [name, hex] of Object.entries(PINNED_BEFORE_SENDER_TOOL)) expect(contentAnchor(VECTORS[name]), name).toBe(hex)
    expect(Object.keys(PINNED_BEFORE_SENDER_TOOL).sort()).toEqual(Object.keys(VECTORS).filter((k) => k !== 'mcp_send_grant').sort())
  })

  it('the same letter through two granted servers has two anchors, and neither is the nameless one (MCPSENDANCHOR1218)', () => {
    const a = VECTORS.mcp_send_grant
    const b = { ...a, sender_tool: 'mcp__posta-masik__send_email' }
    const { sender_tool: _drop, ...nameless } = a
    expect(new Set([contentAnchor(a), contentAnchor(b), contentAnchor(nameless)]).size).toBe(3)
  })

  it('an empty optional field is left out, as Python leaves a falsy one out', () => {
    expect(contentAnchor(VECTORS.empty_optionals_left_out)).toBe(contentAnchor({ to: ['a@example.com'], cc: [], text: 'x' }))
  })

  it('each field the anchor covers changes it', () => {
    const base = VECTORS.html_and_attachments
    const variants: MailEnvelope[] = [
      { ...base, to: ['z@example.com'] }, { ...base, cc: [] }, { ...base, bcc: ['x@example.com'] }, { ...base, text: 'y' },
      { ...base, render: 'html-wrap' }, { ...base, html_sha256: 'aa'.repeat(32) }, { ...base, attachments: [] },
      { ...base, account: 'other@example.hu' }, { ...base, reply_to: ['INBOX', 1] }, { ...base, body_format: 'plain' },
      { ...base, message_id: 'm9' }, { ...base, reply_all: 'True' }, { ...base, mcp_op: 'reply_all' },
      { ...base, attachments: [{ name: 'számla.pdf', sha256: 'cd'.repeat(32), size: 1 }, { name: 'b.txt', sha256: 'ef'.repeat(32) }] },
      { ...base, inline_images: [{ cid: 'a', name: 'a.png', sha256: 'ab'.repeat(32), size: 1 }] }, { ...base, from: 'x@example.com' },
      { ...base, mime_type: 'text/html' }, { ...base, thread_id: 't1' }, { ...base, in_reply_to: '<m1@example.com>' },
      { ...base, sender_tool: 'mcp__posta-info__send_email' },
      { ...base, signature: { files: [{ name: 'signature.html', sha256: 'cd'.repeat(32) }], old_address: '' } },
    ]
    for (const v of variants) expect(contentAnchor(v)).not.toBe(contentAnchor(base))
  })

  it('each part of the signature digest changes the anchor (ENVSIGNATURE1218)', () => {
    const base = VECTORS.graph_signature
    const sig = base.signature!
    const variants: MailEnvelope[] = [
      { ...base, signature: { ...sig, old_address: '' } },
      { ...base, signature: { ...sig, files: sig.files.slice(1) } },
      { ...base, signature: { ...sig, files: [{ ...sig.files[0], sha256: 'aa'.repeat(32) }, ...sig.files.slice(1)] } },
      { ...base, signature: { ...sig, files: [{ ...sig.files[0], name: 'masik.html' }, ...sig.files.slice(1)] } },
      { ...base, signature: { ...sig, files: [...sig.files].reverse() } },
    ]
    for (const v of variants) expect(contentAnchor(v)).not.toBe(contentAnchor(base))
  })

  it('canonical JSON sorts keys and uses no spaces, as json.dumps(sort_keys, separators) does', () => {
    expect(canonicalJson({ b: [1, 'x'], a: { d: 'é', c: '"' } })).toBe('{"a":{"c":"\\"","d":"é"},"b":[1,"x"]}')
  })
})

describe('parseEnvelope: only a value the Python rule serialises the same way', () => {
  it('takes the known fields of their own shape', () => {
    expect(parseEnvelope(VECTORS.harder_mail)).toEqual(VECTORS.harder_mail)
    expect(parseEnvelope(VECTORS.html_and_attachments)).toEqual(VECTORS.html_and_attachments)
    expect(parseEnvelope(VECTORS.connector_ops)).toEqual(VECTORS.connector_ops)
    expect(parseEnvelope(VECTORS.attachment_with_size)).toEqual(VECTORS.attachment_with_size)
    expect(parseEnvelope(VECTORS.gmail_mcp)).toEqual(VECTORS.gmail_mcp)
    expect(parseEnvelope(VECTORS.mcp_send_grant)).toEqual(VECTORS.mcp_send_grant)
    expect(parseEnvelope({ ...VECTORS.mcp_send_grant, sender_tool: ['mcp__a__send_email'] })).toBeNull()
    expect(parseEnvelope(VECTORS.graph_signature)).toEqual(VECTORS.graph_signature)
    expect(parseEnvelope(VECTORS.graph_signature_no_swap)).toEqual(VECTORS.graph_signature_no_swap)
  })

  it('an envelope the REAL Python extractor builds parses and anchors the same (forward, replyAll, attachment)', () => {
    const code = [
      'import importlib.util, json, sys, os',
      'd = os.path.dirname(sys.argv[1]); sys.path.insert(0, d)',
      'def load(n, f):',
      '    s = importlib.util.spec_from_file_location(n, os.path.join(d, f)); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m',
      'ex = load("ee", "email_extract.py"); g = load("gate", "email-approval-gate.py")',
      'att = [{"filename": "a.pdf", "mimeType": "application/pdf", "content": "QUJD"}]',
      'out = {}',
      'for k, (tool, ti) in {"fwd": ("forward", {"messageId": "m1", "to": ["a@example.com"], "body": "Lásd lent.", "attachments": att}),',
      '                      "all": ("reply", {"messageId": "m1", "body": "Válasz.", "replyAll": True}),',
      '                      "img": ("send_message", {"to": ["a@example.com"], "body": "x", "htmlBody": "<img src=\'cid:l\'>", "from": "alias@example.com",',
      '                              "mimeType": "text/html", "threadId": "t1", "inReplyTo": "<m1@example.com>",',
      '                              "inlineImages": [{"cid": "l", "content": "iVBORw0K", "contentType": "image/png"}]})}.items():',
      '    env = ex.collect_email_envelope("mcp__claude_ai_Gmail__" + tool, ti); env.pop("unreadable_reason")',
      '    out[k] = {"env": env, "anchor": g.content_anchor(env)}',
      'print(json.dumps(out))',
    ].join('\n')
    const got = JSON.parse(execFileSync('python3', ['-I', '-c', code, HOOK], { encoding: 'utf-8', timeout: 20_000 })) as
      Record<string, { env: unknown; anchor: string }>
    for (const [k, v] of Object.entries(got)) {
      const env = parseEnvelope(v.env)
      expect(env, k).not.toBeNull()
      expect(contentAnchor(env!), k).toBe(v.anchor)
    }
    expect((got.fwd.env as MailEnvelope).attachments![0].size).toBeGreaterThan(0)
    const img = got.img.env as MailEnvelope
    expect(img.inline_images![0]).toMatchObject({ cid: 'l', name: 'l', content_type: 'image/png' })
    expect([img.from, img.mime_type, img.thread_id, img.in_reply_to]).toEqual(['alias@example.com', 'text/html', 't1', '<m1@example.com>'])
  })

  it('refuses an unknown field, a wrong type, a float, a lone surrogate, a malformed attachment', () => {
    const bad: unknown[] = [
      null, [], 'x', {}, { to: 'a@example.com', cc: [], text: 'x' }, { to: [], cc: [], text: 1 },
      { to: [], cc: [], text: 'x', extra: 1 }, { to: [], cc: [], text: 'x', reply_to: ['INBOX', 1.5] },
      { to: [], cc: [], text: 'bad \uD800 surrogate' }, { to: [], cc: [], text: 'x', attachments: [{ name: 'a' }] },
      { to: [], cc: [], text: 'x', attachments: [{ name: 'a', sha256: 'b', extra: 'c' }] }, { to: [1], cc: [], text: 'x' },
      { to: [], cc: [], text: 'x', attachments: [{ name: 'a', sha256: 'b', size: 1.5 }] },
      { to: [], cc: [], text: 'x', attachments: [{ name: 'a', sha256: 'b', size: -1 }] },
      { to: [], cc: [], text: 'x', attachments: [{ name: 'a', sha256: 'b', size: '1' }] },
      { to: [], cc: [], text: 'x', reply_all: true }, { to: [], cc: [], text: 'x', message_id: 7 }, { to: [], cc: [], text: 'x', mcp_op: ['forward'] },
      { to: [], cc: [], text: 'x', inline_images: {} }, { to: [], cc: [], text: 'x', inline_images: [{ cid: 'a', name: 'a', sha256: 'b' }] },
      { to: [], cc: [], text: 'x', inline_images: [{ cid: 'a', name: 'a', sha256: 'b', size: 1, path: '/x' }] },
      { to: [], cc: [], text: 'x', inline_images: [{ cid: 1, name: 'a', sha256: 'b', size: 1 }] },
      { to: [], cc: [], text: 'x', inline_images: [{ cid: 'a', name: 'a', sha256: 'b', size: 1, content_type: 7 }] },
      { to: [], cc: [], text: 'x', from: ['a'] }, { to: [], cc: [], text: 'x', mime_type: 1 }, { to: [], cc: [], text: 'x', thread_id: true },
      { to: [], cc: [], text: 'x', in_reply_to: null },
      // ENVSIGNATURE1218: only sender_check.py's {files: [{name, sha256}], old_address} shape.
      { to: [], cc: [], text: 'x', signature: 'abc' }, { to: [], cc: [], text: 'x', signature: [] }, { to: [], cc: [], text: 'x', signature: null },
      { to: [], cc: [], text: 'x', signature: { files: [{ name: 'a', sha256: 'b' }] } },
      { to: [], cc: [], text: 'x', signature: { files: [], old_address: '' } },
      { to: [], cc: [], text: 'x', signature: { files: {}, old_address: '' } },
      { to: [], cc: [], text: 'x', signature: { files: [{ name: 'a', sha256: 'b' }], old_address: '', extra: 1 } },
      { to: [], cc: [], text: 'x', signature: { files: [{ name: 'a', sha256: 'b' }], old_address: null } },
      { to: [], cc: [], text: 'x', signature: { files: [{ name: 'a' }], old_address: '' } },
      { to: [], cc: [], text: 'x', signature: { files: [{ name: 'a', sha256: 'b', size: 1 }], old_address: '' } },
      { to: [], cc: [], text: 'x', signature: { files: [{ name: 'a', sha256: 1 }], old_address: '' } },
      { to: [], cc: [], text: 'x', signature: { files: ['a'], old_address: '' } },
    ]
    for (const b of bad) expect(parseEnvelope(b), JSON.stringify(b)).toBeNull()
  })
})

describe('verifiedEnvelope: the letter only when its anchor is the request\'s hash', () => {
  const env = VECTORS.accents_emoji
  const payload = JSON.stringify({ envelope: env })
  const hash = contentAnchor(env)

  it('an email_send request whose envelope anchors to its content_hash', () => {
    expect(verifiedEnvelope({ category: 'email_send', action_payload: payload, content_hash: hash })).toEqual(env)
  })

  // Samu #3612: the gate's deny prints the payload line ASCII-only (ensure_ascii=True). The REAL hook's line, for every
  // shared vector (accents, emoji, control characters), verifies here against the REAL hook's anchor.
  it('the hook\'s own ASCII payload line verifies against the hook\'s own anchor, accents and emoji included', () => {
    const code = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("gate", sys.argv[1])',
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'envs = json.loads(sys.stdin.read())',
      'print(json.dumps({k: {"line": m.payload_recipe(v).split("\\n")[-1], "anchor": m.content_anchor(v)} for k, v in envs.items()}))',
    ].join('\n')
    const got = JSON.parse(execFileSync('python3', ['-I', '-c', code, HOOK], { input: JSON.stringify(VECTORS), encoding: 'utf-8', timeout: 20_000 })) as
      Record<string, { line: string; anchor: string }>
    for (const name of Object.keys(VECTORS)) {
      const { line, anchor } = got[name]
      expect(/^[\x20-\x7e]+$/.test(line), name).toBe(true)
      expect(verifiedEnvelope({ category: 'email_send', action_payload: line, content_hash: anchor }), name).not.toBeNull()
    }
    expect(got.accents_emoji.line).toContain('\\ud83d\\ude80')
    expect(verifiedEnvelope({ category: 'email_send', action_payload: got.accents_emoji.line, content_hash: got.accents_emoji.anchor })!.text)
      .toBe(VECTORS.accents_emoji.text)
  })

  it('no letter: another hash, no hash, no envelope, a broken payload, another category', () => {
    expect(verifiedEnvelope({ category: 'email_send', action_payload: payload, content_hash: 'f'.repeat(64) })).toBeNull()
    expect(verifiedEnvelope({ category: 'email_send', action_payload: payload, content_hash: null })).toBeNull()
    expect(verifiedEnvelope({ category: 'email_send', action_payload: JSON.stringify({ note: 'x' }), content_hash: hash })).toBeNull()
    expect(verifiedEnvelope({ category: 'email_send', action_payload: '{not json', content_hash: hash })).toBeNull()
    expect(verifiedEnvelope({ category: 'email_send', action_payload: null, content_hash: hash })).toBeNull()
    expect(verifiedEnvelope({ category: 'data_delete', action_payload: payload, content_hash: hash })).toBeNull()
    expect(envelopeOfPayload('[]')).toBeNull()
  })

  it('the owner\'s text shows every covered field and the whole body', () => {
    const t = envelopeText(VECTORS.html_and_attachments, 'h'.repeat(64))
    for (const s of ['Címzett: a@example.com', 'Másolat: c@example.com', 'Megjelenítés: html', `HTML sha256: ${'ab'.repeat(32)}`,
      `számla.pdf (sha256 ${'cd'.repeat(32)})`, 'Szöveg:\nx', `Horgony (sha256): ${'h'.repeat(64)}`]) expect(t).toContain(s)
    expect(envelopeText(VECTORS.with_bcc, 'h')).toContain('Titkos másolat: hidden@example.com')
    const c = envelopeText(VECTORS.connector_ops, 'h')
    for (const s of ['Művelet: forward', 'Eredeti levél (messageId): m2', 'Válasz mindenkinek: igen']) expect(c).toContain(s)
    expect(envelopeText(VECTORS.connector_ops, 'h', 'en')).toContain('Reply to all: yes')
    const raw = envelopeText({ ...VECTORS.connector_ops, reply_all: 'False' }, 'h')
    expect(raw).toContain('replyAll mező: False')
    expect(raw).not.toContain('Válasz mindenkinek')
    expect(envelopeText(VECTORS.plain, 'h')).not.toMatch(/Művelet|messageId|mindenkinek|replyAll/)
    const g = envelopeText(VECTORS.gmail_mcp, 'h')
    for (const s of [`Beágyazott kép: cid:logo1 logo.png (sha256 ${'ab'.repeat(32)}), cid:logo2 b.png`, 'Feladó (from): alias@example.com',
      'mimeType: text/html', 'Szál (threadId): t1', 'Válasz erre (inReplyTo): <m1@example.com>']) expect(g).toContain(s)
    expect(envelopeText(VECTORS.plain, 'h')).not.toMatch(/Beágyazott|from|mimeType|threadId|inReplyTo/)
    // MCPSENDANCHOR1218: the owner reads which granted server sends the letter, under its own label (not "Fiók").
    expect(envelopeText(VECTORS.mcp_send_grant, 'h')).toContain('Küldő eszköz: mcp__posta-info__send_email')
    expect(envelopeText(VECTORS.mcp_send_grant, 'h', 'en')).toContain('Sending tool: mcp__posta-info__send_email')
    expect(envelopeText(VECTORS.mcp_send_grant, 'h')).not.toContain('Fiók')
    expect(envelopeText(VECTORS.plain, 'h')).not.toContain('Küldő eszköz')
  })

  it('the owner\'s text names the signature files and the address swap (ENVSIGNATURE1218)', () => {
    const s = envelopeText(VECTORS.graph_signature, 'h')
    expect(s).toContain(`Aláírás: bekezdes-sablon.html (sha256 ${'ab'.repeat(32)}), signature.html (sha256 ${'cd'.repeat(32)}), `
      + `images.json (sha256 ${'ef'.repeat(32)}), logó.png (sha256 ${'01'.repeat(32)})`)
    // ONELINECONFUSE1218: an address token shows every non-ASCII character escaped, the é of régi@ too
    expect(s).toContain('Aláírás régi címe (a fiók címére cserélve): r\\u00e9gi@example.hu')
    expect(s).toContain('Megjelenítés: --signature')
    const en = envelopeText(VECTORS.graph_signature, 'h', 'en')
    expect(en).toContain(`Signature: bekezdes-sablon.html (sha256 ${'ab'.repeat(32)})`)
    expect(en).toContain('Signature old address (replaced by the account address): r\\u00e9gi@example.hu')
    expect(envelopeText(VECTORS.graph_signature_no_swap, 'h')).toContain(`Aláírás: signature.html (sha256 ${'cd'.repeat(32)})`)
    expect(envelopeText(VECTORS.graph_signature_no_swap, 'h')).not.toContain('régi címe')
    expect(envelopeText(VECTORS.plain, 'h')).not.toContain('Aláírás')
  })
})

// ENVTEXTONELINE1218 (Dani's #3617 review): a field value can add no line to the owner's text. Per field: a line break
// that would forge "Szöveg:"/"Text:" and a false line, and one control character; both languages. The letter's own
// text keeps its line breaks, and the anchor is the envelope's, not the text's.
describe('envelopeText: every field value is one line (ENVTEXTONELINE1218)', () => {
  const base: MailEnvelope = { to: ['a@example.com'], cc: [], text: 'Tárgy\n\nElső sor\nMásodik sor' }
  for (const lang of ['hu', 'en'] as const) {
    const textLabel = lang === 'hu' ? 'Szöveg:' : 'Text:'
    const lineCount = (env: MailEnvelope) => envelopeText(env, 'h', lang).split('\n').length
    for (const [name, make] of ONE_LINE_FIELDS) {
      it(`${lang}: ${name}: a line break adds no line, the break shows as \\n`, () => {
        const clean = { ...base, ...make('') }
        const forged = { ...base, ...make(BREAK) }
        const s = envelopeText(forged, 'h', lang)
        expect(lineCount(forged)).toBe(lineCount(clean))
        expect(s.split('\n').filter((l) => l === textLabel || l === 'Szöveg:')).toEqual([textLabel])
        expect(s.split('\n')).not.toContain('HAMIS SOR')
        expect(s).toContain(BREAK_IN_ADDRESS_TOKEN.has(name) ? '\\nSz\\u00f6veg:\\nHAMIS SOR' : '\\nSzöveg:\\nHAMIS SOR')
      })
      it(`${lang}: ${name}: a control character shows in a visible form`, () => {
        const clean = { ...base, ...make('') }
        const forged = { ...base, ...make(BELL) }
        const s = envelopeText(forged, 'h', lang)
        expect(lineCount(forged)).toBe(lineCount(clean))
        expect(s).not.toMatch(CONTROL_RX)
        expect(s).toContain('x\\u0007y\\u2028z\\u0085w')
      })
    }
    it(`${lang}: the letter's own text keeps its line breaks; the anchor line is the one given`, () => {
      const s = envelopeText(base, 'h', lang).split('\n')
      expect(s.slice(s.indexOf(textLabel) + 1, s.indexOf(textLabel) + 5)).toEqual(['Tárgy', '', 'Első sor', 'Második sor'])
      expect(s[s.length - 1]).toMatch(/: h$/)
    })
  }

  it('the anchor is unchanged: it is taken from the envelope, the display does not enter it', () => {
    for (const [, make] of ONE_LINE_FIELDS) {
      const env = { ...base, ...make(BREAK) }
      expect(contentAnchor(env)).toBe(contentAnchor(JSON.parse(JSON.stringify(env))))
      expect(contentAnchor(env)).not.toBe(contentAnchor({ ...base, ...make('\\nSzöveg:\\nHAMIS SOR') }))
    }
  })

  for (const [group, raw, shown] of BIDI_GROUPS) {
    it(`a text-direction control (${group}) in a field shows in a visible form (Samu 103355)`, () => {
      const env: MailEnvelope = { ...base, signature: { files: [{ name: 'sig.html', sha256: 'cd'.repeat(32) }], old_address: `x${raw}@example.hu` } }
      for (const lang of ['hu', 'en'] as const) {
        const s = envelopeText(env, 'h', lang)
        expect(s).not.toMatch(BIDI_RX)
        expect(s).toContain(`x${shown}@example.hu`)
      }
    })
  }

  for (const [group, raw, shown] of INVISIBLE_GROUPS) {
    for (const [name, make] of ONE_LINE_FIELDS) {
      it(`a zero-width/invisible character (${group}) in ${name} shows in a visible form (APPROVALAGENTID1218)`, () => {
        const env: MailEnvelope = { ...base, ...make(`x${raw}y`) }
        for (const lang of ['hu', 'en'] as const) {
          const s = envelopeText(env, 'h', lang)
          expect(s.slice(0, s.indexOf(lang === 'hu' ? 'Szöveg:' : 'Text:'))).not.toMatch(INVISIBLE_RX)
          expect(s).toContain(`x${shown}y`)
        }
      })
    }
  }

  for (const [group, raw, shown] of PROPERTY_GROUPS) {
    for (const [name, make] of ONE_LINE_FIELDS) {
      it(`a Default_Ignorable/Cf character (${group}) in ${name} shows in a visible form (ONELINEDEFIGN1218)`, () => {
        const env: MailEnvelope = { ...base, ...make(`x${raw}y`) }
        for (const lang of ['hu', 'en'] as const) {
          const s = envelopeText(env, 'h', lang)
          expect(s.slice(0, s.indexOf(lang === 'hu' ? 'Szöveg:' : 'Text:'))).not.toMatch(INVISIBLE_RX)
          expect(s).toContain(`x${shown}y`)
        }
      })
    }
  }

  for (const [group, raw, shown] of CONFUSE_GROUPS) {
    for (const [name, make] of ONE_LINE_FIELDS) {
      it(`a confusable character (${group}) in ${name} shows in a visible form (ONELINECONFUSE1218)`, () => {
        const env: MailEnvelope = { ...base, ...make(`x${raw}y`) }
        for (const lang of ['hu', 'en'] as const) {
          const s = envelopeText(env, 'h', lang)
          expect(s.slice(0, s.indexOf(lang === 'hu' ? 'Szöveg:' : 'Text:'))).not.toMatch(CONFUSE_RX)
          expect(s).toContain(`x${shown}y`)
        }
      })
    }
  }

  for (const [name, make] of ADDRESS_FIELDS) {
    for (const [what, raw, shown] of ADDRESS_CASES) {
      it(`${name}: ${what} (ONELINECONFUSE1218, the address token)`, () => {
        const env: MailEnvelope = { ...base, ...make(raw) }
        for (const lang of ['hu', 'en'] as const) expect(envelopeText(env, 'h', lang)).toContain(`: ${shown}`)
      })
    }
  }

  it('a field that is not an address keeps its non-ASCII characters readable (ONELINECONFUSE1218)', () => {
    const env: MailEnvelope = { ...base, message_id: 'béla@exámple.hu', attachments: [{ name: 'Árvíz@tűrő.pdf', sha256: 'cd'.repeat(32) }] }
    for (const lang of ['hu', 'en'] as const) {
      expect(envelopeText(env, 'h', lang)).toContain(': béla@exámple.hu')
      expect(envelopeText(env, 'h', lang)).toContain(': Árvíz@tűrő.pdf (sha256')
    }
  })

  it('a real U+200B and the six characters "\\u200b" never show alike, in any field (ONELINECONFUSE1218)', () => {
    for (const [name, make] of ONE_LINE_FIELDS) {
      const real = { ...base, ...make('x\u200by') }
      const literal = { ...base, ...make('x\\u200by') }
      for (const lang of ['hu', 'en'] as const) {
        expect(envelopeText(real, 'h', lang), name).not.toBe(envelopeText(literal, 'h', lang))
        expect(envelopeText(real, 'h', lang), name).toContain('x\\u200by')
        expect(envelopeText(literal, 'h', lang), name).toContain('x\\\\u200by')
      }
    }
  })

  it('the anchor is taken from the envelope, never from the displayed value: the Python hook agrees on every confusable (ONELINECONFUSE1218)', () => {
    // a lone surrogate has no UTF-8 form, so the hook cannot hash it: left out here
    const envs: Record<string, MailEnvelope> = {}
    for (const [group, raw] of CONFUSE_GROUPS) {
      if (/\p{Cs}/u.test(raw)) continue
      for (const [name, make] of ONE_LINE_FIELDS) envs[`${group} / ${name}`] = { ...base, ...make(`x${raw}y`) }
    }
    for (const [what, raw] of ADDRESS_CASES) {
      for (const [name, make] of ADDRESS_FIELDS) envs[`${what} / ${name}`] = { ...base, ...make(raw) }
    }
    const py = pythonAnchors(envs)
    expect(Object.keys(py).length).toBe(Object.keys(envs).length)
    for (const [key, env] of Object.entries(envs)) expect(contentAnchor(env), key).toBe(py[key])
  })

  it('oneLine escapes every C0, DEL, C1, line/paragraph separator, text-direction control, zero-width/invisible, Default_Ignorable, Cf, Zs (but U+0020), U+2800, Co and Cn character, a lone surrogate and the backslash, and nothing else', () => {
    // ONELINEDEFIGN1218: the hand list of #3624/#3627, kept as it was, and the two properties.
    const handList = (c: number) => c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029
      || c === 0x061c || c === 0x200e || c === 0x200f || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)
      || c === 0x00ad || (c >= 0x200b && c <= 0x200d) || c === 0x2060 || c === 0xfeff
    // ONELINECONFUSE1218: U+2800 and the backslash by hand; Zs, Co and Cn by property; U+0020 is the one space kept.
    const confuseHand = (c: number) => c === 0x2800 || c === 0x5c
    const property = /^[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zs}\p{Co}\p{Cn}]$/u
    let escaped = 0
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue // lone surrogates: below, one by one
      const ch = String.fromCodePoint(c)
      const control = c !== 0x20 && (handList(c) || confuseHand(c) || property.test(ch))
      const out = oneLine(ch)
      if ((out === ch) === control) expect(out === ch, `U+${c.toString(16).padStart(4, '0')}`).toBe(!control)
      if (control) {
        escaped++
        if (!/^\\(\\|n|r|t|u[0-9a-f]{4}|u\{[0-9a-f]{5,6}\})$/.test(out)) expect(out).toMatch(/^\\(\\|n|r|t|u[0-9a-f]{4}|u\{[0-9a-f]{5,6}\})$/)
      }
      // the new class is a superset of the #3627 one: every hand-list character is still escaped
      if (handList(c) && out === ch) expect(out, `U+${c.toString(16)} left the class`).not.toBe(ch)
    }
    // the unassigned code points alone are some hundred thousands: the class cannot have shrunk to the old one
    expect(escaped).toBeGreaterThan(700000)
    // a lone surrogate (Cs), each of the 2048, alone and next to a character; a valid pair stays as written
    for (let c = 0xd800; c <= 0xdfff; c++) {
      const shown = `\\u${c.toString(16)}`
      if (oneLine(String.fromCharCode(c)) !== shown) expect(oneLine(String.fromCharCode(c))).toBe(shown)
      if (oneLine(`a${String.fromCharCode(c)}b`) !== `a${shown}b`) expect(oneLine(`a${String.fromCharCode(c)}b`)).toBe(`a${shown}b`)
    }
    expect(oneLine('\ud83d\ude00')).toBe('\ud83d\ude00')
    expect(oneLine('a b')).toBe('a b')
    expect(oneLine('ékezet 😀 "q" <a> \\')).toBe('ékezet 😀 "q" <a> \\\\')
    // the other direction: plain text stays as written (Hungarian accents, Latin, digits, an emoji without a selector)
    expect(oneLine('Árvíztűrő tükörfúrógép ÁÉÍÓÖŐÚÜŰ áéíóöőúüű 0123456789 ❤ 👍 🏴 ⌛')).toBe('Árvíztűrő tükörfúrógép ÁÉÍÓÖŐÚÜŰ áéíóöőúüű 0123456789 ❤ 👍 🏴 ⌛')
    // the accepted cost, measured: a selector, a keycap or a tag flag in a value shows its escaped part
    expect(oneLine('Szerződés \u2764\ufe0f.pdf')).toBe('Szerződés \u2764\\ufe0f.pdf')
    expect(oneLine('1\ufe0f\u20e3')).toBe('1\\ufe0f\u20e3')
    expect(oneLine('\u{1f3f4}\u{e0067}\u{e007f}')).toBe('\u{1f3f4}\\u{e0067}\\u{e007f}')
    // APPROVALAGENTID1218: the zero-width characters no longer stay as they are (this assert was the opposite in #3624)
    expect(oneLine('a\u200bb\u200cc\u200dd\ufeffe\u2060f\u00adg')).toBe('a\\u200bb\\u200cc\\u200dd\\ufeffe\\u2060f\\u00adg')
  })

  it("the letter's own text is not a field value: a zero-width character in it stays as written", () => {
    const s = envelopeText({ ...base, text: 'Tárgy\n\nszó\u200bköz' }, 'h', 'hu')
    expect(s).toContain('szó\u200bköz')
  })
})
