// GROMZOPERMCHG1217: the permission_change card's only filter (Samu 45420, 1). GSHAREDFOLDERGATE1219: the filter is the
// sharing gate itself (scripts/hooks/calendar-invite-gate.py --render-block, run by gate-block-render.ts), no port.
// The PARITY part runs the real python (Samu 105586 S5): for every call of the table the server's render (the
// dashboard's own argv) gives the canonical JSON, anchor, block, category and public flag the gate's own functions give,
// byte for byte, and verifyGateFiling verifies a row filed as the gate says; every way a row can differ from what the
// gate would accept (an agent can file anything on POST /api/approvals) is refused with its own code. The rest (the
// requester, the agent's look-alike text, the error table, the card's body) runs on the renderer seam, fed with the
// gate's own answers for the same payloads. Nothing is executed but python; the DB is not used.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Approval } from '../db.js'
import { formatExpiry } from '../web/approval-texts.js'
import {
  PERMISSION_AGENT_TEXT_MAX, AGENT_LINE_MARK, AGENT_LINE_COLS, GATE_BLOCK_START, verifyGateFiling, verifyGateRow, mimicsGateBlock,
  renderPermissionChange, permissionChangeTitle, isRequesterName, GATE_WINDOW_MIN, calendarInviteTitle, type GateFilingResult,
} from '../web/permission-change-spec.js'
import { renderGateBlock, _setGateRendererForTest, type GateRenderResult } from '../web/gate-block-render.js'

const GATE_PY = join(__dirname, '..', '..', 'scripts', 'hooks', 'calendar-invite-gate.py')
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

// The calls of the parity table: every permission op, with and without the notification field, public and private,
// non-ASCII (Hungarian, an emoji, a line separator), nested values, booleans, null, extra fields.
const CALLS: Array<{ op: string; input: Record<string, unknown> }> = [
  { op: 'gdrive.shareFile', input: { fileId: '1AbC', emailAddress: 'konyvelo@example.com', role: 'reader', type: 'user' } },
  { op: 'gdrive.shareFile', input: { fileId: '1AbC', role: 'reader', type: 'anyone' } },
  { op: 'gdrive.shareFile', input: { fileId: '1AbC', role: 'writer', type: 'Domain', domain: 'example.com', sendNotificationEmail: false } },
  { op: 'gdrive.shareFile', input: { fileId: 'x', emailAddress: 'a@b.hu', role: 'commenter', type: 'user', emailMessage: 'Szia, Árvíztűrő tükörfúrógép 🙂\u2028vége', sendNotificationEmail: true } },
  { op: 'gdrive.addPermission', input: { fileId: '1', emailAddress: 'x@y.z', role: 'reader', type: 'group' } },
  { op: 'gdrive.addPermission', input: { fileId: '1', role: 'reader', type: 'anyone', allowFileDiscovery: true, expirationTime: null } },
  { op: 'gdrive.updatePermission', input: { fileId: '1', permissionId: 'p1', role: 'owner', transferOwnership: true } },
  { op: 'gdrive.removePermission', input: { fileId: '1', permissionId: 'anyoneWithLink' } },
  { op: 'drive.request_access', input: { fileId: '1', role: 'writer', message: 'Kérlek, adj hozzáférést.' } },
  { op: 'cocal.manage-accounts', input: { action: 'add', account_id: 'work', options: { scopes: ['a', 'b'], n: 3 } } },
  { op: 'gdrive.shareFile', input: { fileId: '1', emailAddress: ['a@b.c', 'd@e.f'], role: 'reader', type: 'user', zzz: [], aaa: {} } },
  { op: 'gdrive.addPermission', input: { fileId: 'a\u007fb', emailAddress: 'a@b.hu', role: 'reader', type: 'user', emailMessage: 'a\u007fb', extra: { k: 'a\u007fb' } } },
  // GCALGROMZOKIND1219: the calendar ops (with and without a notification field, a default and a schema without one);
  // an attendee object not in sorted key order (the gate shows it sorted, as NESTED_UNSORTED says)
  { op: 'cocal.create-event', input: { calendarId: 'primary', summary: 'Könyvelés 🙂', start: '2026-12-22T10:00:00+01:00', attendees: [{ email: 'a@b.hu', displayName: 'Á' }], visibility: 'public' } },
  { op: 'cocal.update-event', input: { calendarId: 'primary', eventId: 'e1', addedAttendeeEmails: ['x@y.z'], removedAttendeeEmails: [] } },
  { op: 'calendar.create_event', input: { summary: 'x', startTime: '10:00', attendeeEmails: ['a@b.c'], notificationLevel: 'NONE' } },
  { op: 'calendar.respond_to_event', input: { eventId: 'e2', responseStatus: 'accepted', responseComment: 'Ott leszek.\u2028' } },
  { op: 'gdrive.deleteCalendarEvent', input: { eventId: 'e3', sendUpdates: 'all' } },
  // a localImagePath on any other op stays a mezo line (the gate shows it under its own label on the three below only)
  { op: 'gdrive.shareFile', input: { fileId: '1', emailAddress: 'a@b.hu', role: 'reader', type: 'user', localImagePath: '/tmp/k.png' } },
  // GSHAREDFOLDERGATE1219 (Samu 105425): the gate's PUBLIC_LINK_TOOLS, one per tool; a non-ASCII local path, and the
  // localImagePath key on its own line, not a mezo line
  { op: 'gdrive.insertLocalImage', input: { documentId: 'd1', localImagePath: '/Users/x/work/ábra 1.png', makePublic: true, index: 5 } },
  { op: 'gdrive.insertSlidesLocalImage', input: { presentationId: 'p1', pageObjectId: 'g1', localImagePath: '/tmp/k.png' } },
  { op: 'gdrive.replaceSlideImage', input: { presentationId: 'p1', imageObjectId: 'i1', localImagePath: '/tmp/k.png' } },
]
/** The calls of the gate's PUBLIC_LINK_TOOLS (the last three). */
const PUBLIC_LINK_CALLS = [CALLS.length - 3, CALLS.length - 2, CALLS.length - 1]

/** The call whose nested object is not in sorted key order (CALLS[9]). */
const NESTED_UNSORTED = 9
/** The call with DEL (0x7f) in shown, unshown and nested string values (CALLS[11]). */
const DEL_IN_VALUE = 11

type Row = { canon: string; anchor: string; block: string; category: string; public: boolean }
let py: { rows: Row[]; window: number; renders: Record<string, GateRenderResult> }
beforeAll(() => {
  // the gate's own functions on each call, and its --render-block answer on each call's canonical payload (the bytes
  // the CLI stores when the payload file holds the gate's "Kanonikus JSON")
  const out = execFileSync('python3', ['-I', '-c', `
import importlib.util, json, sys, hashlib
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
rows = []
renders = {}
for c in json.load(sys.stdin):
    op, ti, notes, gdrive = c["op"], c["input"], (), False
    if op in g.GDRIVE_ASK_OPS:  # as the hook's main() builds a google-drive call: its verdict's notes, its block lines
        notes, gdrive = g.gdrive_verdict(g.GDRIVE_ASK_OPS[op], ti)[1], True
    canon, anchor, block = g.recipe(op, ti, notes, gdrive)
    rows.append({"canon": canon, "anchor": anchor, "block": block,
                 "category": g.GATE_OPS[op], "public": g.is_public(block)})
    renders[canon] = g.render_block(canon.encode("utf-8"))
print(json.dumps({"rows": rows, "window": g.WINDOW_S, "renders": renders}))
`], { encoding: 'utf-8', input: JSON.stringify(CALLS) })
  py = JSON.parse(out.trim())
})
afterEach(() => { _setGateRendererForTest(null) })

/** The seam: the gate's own --render-block answers for the table's canonical payloads (computed above by python). */
let renderCalls = 0
function tableRenderer(): void {
  renderCalls = 0
  _setGateRendererForTest(async (payload) => {
    renderCalls++
    const r = py.renders[payload]
    if (!r) throw new Error(`no gate answer for this payload in the table: ${payload.slice(0, 60)}`)
    return r.ok ? { ok: true, category: r.category, anchor: r.anchor, block: r.block, canon: r.canon, public: r.public } : { ok: false, code: r.code }
  })
}

/** An approval exactly as the gate tells the agent to file it: the block verbatim in the description, the canonical
 *  call as the payload, its sha256 as the content hash. Built from the GATE's own output. */
function filed(i: number, opts: { before?: string; after?: string } = {}): Approval {
  const r = py.rows[i]
  return {
    id: `perm-${i}`, agent_id: 'marveen', category: r.category,
    action_description: `${opts.before ?? 'Megosztom a könyvelővel.'}\n${r.block}\n${opts.after ?? ''}`.trim(),
    action_payload: r.canon, content_hash: r.anchor, status: 'pending',
  } as unknown as Approval
}
const filing = (a: Approval, checkMimics = true) => verifyGateFiling({
  category: a.category, agentId: a.agent_id, description: a.action_description ?? '', payload: a.action_payload ?? '', contentHash: a.content_hash, checkMimics,
})
const code = (r: GateFilingResult) => (r.ok ? 'ok' : r.code)

describe('parity with the gate: the real python renderer (F3, Samu 105586 S2/S5)', () => {
  it('the table covers every public-link op, and the gate marks each public', () => {
    expect(PUBLIC_LINK_CALLS.map((i) => CALLS[i].op).sort()).toEqual(['gdrive.insertLocalImage', 'gdrive.insertSlidesLocalImage', 'gdrive.replaceSlideImage'])
    for (const i of PUBLIC_LINK_CALLS) {
      expect(py.rows[i].public).toBe(true)
      expect(py.rows[i].block).toContain('\nNYILVANOS: a feltoltott kep')
      expect(py.rows[i].block).not.toContain('mezo.localImagePath')
    }
    expect(calendarInviteTitle('hu')).not.toBe(permissionChangeTitle('hu'))
  })
  CALLS.forEach((c, i) => {
    it(`${c.op} #${i}: the server's render is the gate's canonical JSON, anchor, block, category and public flag, byte for byte`, async () => {
      // the payload as the call was written (JSON.stringify keeps the key order the gate's block shows)
      const r = await renderGateBlock(JSON.stringify({ op: c.op, input: c.input }), 'samu')
      expect(r).toEqual({ ok: true, ...py.rows[i] })
      // GISPUBLICONE1220: the public flag is true exactly when the block the owner reads has a NYILVANOS line
      expect(py.rows[i].public).toBe(/^NYILVANOS(:|$)/m.test(py.rows[i].block))
    })
  })
  it('a row filed as the gate says verifies, under its own category only; the block is the gate\'s, the agent\'s text is the rest', async () => {
    const v = await filing(filed(0, { before: 'Előtte.', after: 'Utána.' }))
    expect(v.ok && v.verified.block).toBe(py.rows[0].block)
    expect(v.ok && v.verified.agentText).toBe('Előtte.\n\n\nUtána.')
    for (const [i, c] of CALLS.entries()) {
      const row = filed(i)
      const other = row.category === 'calendar_invite' ? 'permission_change' : 'calendar_invite'
      expect(code(await filing(row)), `call #${i} ${c.op}`).toBe('ok')
      expect(await verifyGateRow(row), `call #${i}`).not.toBeNull()
      expect(code(await filing({ ...row, category: other } as Approval)), `call #${i} filed under the other category`).toBe('category_mismatch')
      expect(await verifyGateRow({ ...row, category: other } as Approval), `call #${i} as the other category`).toBeNull()
    }
  })
  it('a nested object whose keys the call did not send sorted: the gate shows it sorted, as the stored canonical payload renders it, so the filing verifies', async () => {
    expect(Object.keys(CALLS[NESTED_UNSORTED].input.options as object)).toEqual(['scopes', 'n'])
    expect(py.rows[NESTED_UNSORTED].block).toContain('mezo.options: {"n": 3, "scopes": ["a", "b"]}')
    expect(code(await filing(filed(NESTED_UNSORTED)))).toBe('ok')
  })
  it('a DEL (0x7f) in a string value, filed exactly as the gate says: verified (Samu 3600 review asked; measured)', async () => {
    expect(py.rows[DEL_IN_VALUE].block).toContain('"a\\u007fb"')
    expect(code(await filing(filed(DEL_IN_VALUE)))).toBe('ok')
  })
  // the plan's byte cases: the server never re-encodes the payload, so what python reads is what the gate hashes
  it('1.0, an integer past 2^53, -0.0 and accented text: the gate\'s own canonical form and anchor; filed with the recipe, verified', async () => {
    const raw = '{"op":"gdrive.addPermission","input":{"fileId":"1","role":"reader","type":"user","emailAddress":"a@b.hu","sendNotificationEmail":false,"f":1.0,"big":9007199254740993,"z":-0.0,"emailMessage":"Árvíztűrő"}}'
    const want = JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys,hashlib; p=json.loads(sys.stdin.read()); c=json.dumps(p, ensure_ascii=False, sort_keys=True, separators=(",", ":")); print(json.dumps({"canon": c, "anchor": hashlib.sha256(c.encode()).hexdigest()}))'], { encoding: 'utf-8', input: raw }))
    const r = await renderGateBlock(raw, 'samu')
    expect(r.ok && r.canon).toBe(want.canon)
    expect(r.ok && r.canon).toContain('"big":9007199254740993')
    expect(r.ok && r.canon).toContain('"f":1.0')
    expect(r.ok && r.canon).toContain('"z":-0.0')
    expect(r.ok && r.anchor).toBe(want.anchor)
    const first = await verifyGateFiling({ category: 'permission_change', agentId: 'samu', description: 'Megosztás.', payload: raw, contentHash: null, checkMimics: true })
    expect(code(first)).toBe('hash_mismatch')
    const recipe = !first.ok ? first.recipe! : null
    expect(code(await verifyGateFiling({ category: 'permission_change', agentId: 'samu', description: `Megosztás.\n${recipe!.block}`, payload: raw, contentHash: recipe!.anchor, checkMimics: true }))).toBe('ok')
  })
  it('a lone surrogate (escaped in the JSON): the gate cannot hash it, bad_payload', async () => {
    const raw = '{"op":"gdrive.shareFile","input":{"fileId":"1","role":"reader","type":"user","emailMessage":"\\ud800"}}'
    expect(await renderGateBlock(raw, 'samu')).toEqual({ ok: false, code: 'bad_payload' })
  })

  const variants: Array<[string, (a: Approval) => Partial<Approval>, string]> = [
    ['another category', () => ({ category: 'calendar_invite' }), 'category_mismatch'],
    ['no content hash', () => ({ content_hash: null as unknown as string }), 'hash_mismatch'],
    ['a content hash of another call', () => ({ content_hash: py.rows[1].anchor }), 'hash_mismatch'],
    ['a payload that is not JSON', () => ({ action_payload: '{op:' }), 'bad_payload'],
    ['a payload that is not an object', () => ({ action_payload: '["gdrive.shareFile"]' }), 'bad_payload'],
    ['a payload with one more key', (a) => ({ action_payload: JSON.stringify({ ...JSON.parse(a.action_payload!), note: 'x' }) }), 'bad_payload'],
    ['a NaN literal', (a) => ({ action_payload: a.action_payload!.replace('"fileId":"1AbC"', '"fileId":NaN') }), 'bad_payload'],
    ['a repeated key (Dani 47607 K2)', (a) => ({ action_payload: a.action_payload!.replace('{"emailAddress"', '{"role":"owner","emailAddress"') }), 'bad_payload'],
    ['an op outside the gate (an unknown op)', (a) => ({ action_payload: JSON.stringify({ op: 'gdrive.deleteFile', input: JSON.parse(a.action_payload!).input }) }), 'unknown_op'],
    ['the batch create the gate denies at every level', (a) => ({ action_payload: JSON.stringify({ op: 'cocal.create-events', input: JSON.parse(a.action_payload!).input }) }), 'unknown_op'],
    ['a calendar op filed as permission_change', (a) => ({ action_payload: JSON.stringify({ op: 'calendar.create_event', input: JSON.parse(a.action_payload!).input }) }), 'category_mismatch'],
    ['the Slack app scopes form', () => ({ action_payload: JSON.stringify({ op: 'slack_app_scope_add', agent: 'samu', scopes: ['chat:write'] }) }), 'bad_payload'],
    ['an input key the gate refuses (a line break)', (a) => ({ action_payload: JSON.stringify({ op: 'gdrive.shareFile', input: { ...JSON.parse(a.action_payload!).input, 'role\nszerep': 'owner' } }) }), 'bad_key'],
    ['an input key the gate refuses (a label look-alike)', (a) => ({ action_payload: JSON.stringify({ op: 'gdrive.shareFile', input: { ...JSON.parse(a.action_payload!).input, 'mezo.x': 1 } }) }), 'bad_key'],
    ['an input that is a list', () => ({ action_payload: JSON.stringify({ op: 'gdrive.shareFile', input: ['1'] }) }), 'bad_payload'],
    ['a google-drive reading call (the gate does not ask)', () => ({ action_payload: JSON.stringify({ op: 'gdrive.readGoogleDoc', input: { documentId: 'd' } }) }), 'not_gated'],
    ['a hand-written description without the block', () => ({ action_description: 'Megosztás olvasásra a könyvelővel. Kérlek, hagyd jóvá.' }), 'block_missing'],
    ['a hand-assembled block with one line changed', (a) => ({ action_description: a.action_description!.replace('szerep: "reader"', 'szerep: "writer"') }), 'block_missing'],
    ['a block of another call in the description', () => ({ action_description: py.rows[1].block }), 'block_missing'],
    ['the block cut short (its anchor line missing)', (a) => ({ action_description: a.action_description!.replace(/\nhorgony: [0-9a-f]+/, '') }), 'block_missing'],
  ]
  variants.forEach(([name, change, want]) => {
    it(`refused (${want}): ${name}; the stored row is not verifiable`, async () => {
      const a = { ...filed(0), ...change(filed(0)) } as Approval
      expect(code(await filing(a))).toBe(want)
      expect(await verifyGateRow(a)).toBeNull()
    })
  })
  it('a stored row without a payload, or without a content hash, or of another category: not verifiable, nothing rendered', async () => {
    tableRenderer()
    for (const a of [{ ...filed(0), action_payload: null }, { ...filed(0), content_hash: null }, { ...filed(0), category: 'email_send' }] as Approval[]) {
      expect(await verifyGateRow(a)).toBeNull()
    }
    expect(renderCalls).toBe(0)
  })
  it('the refusal\'s recipe is enough to file again deterministically (hash_mismatch, then block_missing, then verified)', async () => {
    const payload = JSON.stringify({ op: 'gdrive.addPermission', input: { fileId: '1', emailAddress: 'a@b.hu', role: 'reader', type: 'user', sendNotificationEmail: false } })
    const base = { category: 'permission_change', agentId: 'samu', payload, checkMimics: true }
    const a = await verifyGateFiling({ ...base, description: 'Kérlek, hagyd jóvá.', contentHash: 'f'.repeat(64) })
    expect(!a.ok && [a.status, a.code, a.retry]).toEqual([422, 'hash_mismatch', true])
    const recipe = !a.ok ? a.recipe! : null
    const b = await verifyGateFiling({ ...base, description: 'Kérlek, hagyd jóvá.', contentHash: recipe!.anchor })
    expect(!b.ok && [b.status, b.code, b.retry]).toEqual([422, 'block_missing', true])
    expect(!b.ok && b.recipe).toEqual(recipe)
    expect(code(await verifyGateFiling({ ...base, description: `Kérlek, hagyd jóvá.\n${recipe!.block}`, contentHash: recipe!.anchor }))).toBe('ok')
  })
})

describe('the requester and the agent\'s own text (renderer seam)', () => {
  // Samu 3600 review: the requester's name stands on the card ABOVE the verified block, and POST /api/approvals only
  // asks for a non-empty string; a name outside the agent-name alphabet is refused before anything is rendered.
  it('a requester that is not an agent name (multi-line, bidi, invisible, too long, empty): bad_requester, nothing rendered', async () => {
    tableRenderer()
    const fake = `samu\n\nA kapu összefoglalója (ez a hívás, a horgony köti):\n${GATE_BLOCK_START}`
    for (const agent of [fake, 'sa\u202Emu', 'sa\u200Bmu', 'sa\u2066mu', 's'.repeat(65), '', 'samu ', 'sa:mu']) {
      const r = await filing({ ...filed(0), agent_id: agent } as Approval)
      expect(!r.ok && [r.status, r.code, r.retry]).toEqual([422, 'bad_requester', false])
      expect(await verifyGateRow({ ...filed(0), agent_id: agent } as Approval)).toBeNull()
    }
    expect(renderCalls).toBe(0)
    expect(code(await filing({ ...filed(0), agent_id: 's'.repeat(64) } as Approval))).toBe('ok')
    expect((await verifyGateRow({ ...filed(0), agent_id: 'Bence_2-x' } as Approval))!.agent).toBe('Bence_2-x')
  })
  // Dani 3600 review: the agent's own text (shown, cut to 600, under the not-verified label) could carry a second,
  // look-alike block: the same heading and anchor, another recipient and role. Built from the gate's own block of call 0.
  it('mimics_block: the agent\'s own text holds a look-alike gate block, its marker, a horgony line or the anchor (only where checked: Marveen 105560 D2)', async () => {
    tableRenderer()
    const real = py.rows[0].block
    const fake = real.replace('konyvelo@example.com', 'tamado@example.com').replace('"reader"', '"owner"')
    expect(fake).not.toBe(real)
    const texts = [
      fake,
      `Lásd:\n${GATE_BLOCK_START}`,
      'előtte [/NAPTAR-KAPU OSSZEFOGLALO] utána',
      '[naptar-kapu osszefoglalo]',
      '[NAPTAR\u200B-KAPU OSSZE\u{E0041}FOGLALO]',
      `horgony: ${'0'.repeat(64)}`,
      `  HORGONY :${py.rows[0].anchor}`,
      `A hívás horgonya ${py.rows[0].anchor}, ugyanez.`,
    ]
    for (const before of texts) {
      for (const a of [filed(0, { before }), filed(0, { after: before })]) {
        const r = await filing(a)
        expect(!r.ok && [r.status, r.code, r.retry]).toEqual([422, 'mimics_block', true])
        expect(await verifyGateRow(a)).toBeNull()
        // without the check (an install whose decisions do not go to Gromzo files it as before)
        expect(code(await filing(a, false))).toBe('ok')
      }
    }
    expect(await verifyGateRow(filed(0, { before: 'Megosztom a könyvelővel, a kapu kérte a jóváhagyást.' }))).not.toBeNull()
  })
  // Dani 3600 review 6399590501: an exact-string check misses look-alikes. P1-P6 are his probe's variants; the rest
  // are the same class (a Latin-script look-alike letter, accents, a cut anchor).
  it('mimics_block: a look-alike written with other letters, full-width forms, NBSP, markdown, a split or cut anchor', async () => {
    tableRenderer()
    const real = py.rows[0].block
    const anchor = py.rows[0].anchor
    const fake = real.replace('konyvelo@example.com', 'tamado@example.com').replace('"reader"', '"owner"')
    const cyr = (s: string) => s.replace(/a/g, '\u0430').replace(/o/g, '\u043E').replace(/e/g, '\u0435').replace(/c/g, '\u0441')
    const wide = (s: string) => [...s].map((c) => String.fromCodePoint(c.codePointAt(0)! + 0xFEE0)).join('')
    const texts: [string, string][] = [
      ['P1 Cyrillic а/о/е/с in the whole block', cyr(fake)],
      ['P2 the Cyrillic marker, no horgony line', cyr(GATE_BLOCK_START)],
      ['P3 **horgony:** and a full-width anchor', `**horgony:** ${wide(anchor)}`],
      ['P4 - horgony: and an anchor split by a space', `- horgony: ${anchor.slice(0, 30)} ${anchor.slice(30)}`],
      ['P5 a full-width colon, an anchor prefix and ...', `horgony\uFF1A ${anchor.slice(0, 12)}...`],
      ['P6 NBSP in the marker, > horgony: with 63 characters', `[NAPTAR-KAPU\u00A0OSSZEFOGLALO]\n> horgony: ${anchor.slice(0, 63)}`],
      ['a Latin-script look-alike letter (U+0261 script g)', 'hor\u0261ony: 1234'],
      ['an accented marker', '[NAPTÁR-KAPU ÖSSZEFOGLALÓ]'],
      ['the anchor\'s first 8 characters alone', `ref ${anchor.slice(0, 8)}`],
    ]
    // Full-width digits are no letters, so only NFKC brings them back into the compare.
    const wideDigits = (s: string) => s.replace(/[0-9]/g, (d) => String.fromCodePoint(d.codePointAt(0)! + 0xFEE0))
    const head = anchor.slice(0, 8)
    expect(wideDigits(head)).not.toBe(head)
    texts.push(['the anchor\'s first 8 characters with full-width digits', `ref ${wideDigits(head)}`])
    for (const [name, text] of texts) {
      expect(code(await filing(filed(0, { before: text }))), name).toBe('mimics_block')
      expect(code(await filing(filed(0, { after: text }))), name).toBe('mimics_block')
      expect(mimicsGateBlock(text, anchor), name).toBe(true)
    }
    // Hungarian and English reasoning with accents, digits and punctuation still verifies.
    for (const ok of ['Megosztom a könyvelővel (ŐŰ, 2026-12-17), mert kérte.', 'Sharing with the accountant: 3 files, read only.']) {
      expect(await verifyGateRow(filed(0, { after: ok })), ok).not.toBeNull()
    }
  })
  it('the requester rule is the dashboard\'s own isForAgentName (the copy cannot drift)', async () => {
    const { isForAgentName } = await import('../web/routes/approvals.js')
    for (const v of ['samu', 'Bence_2-x', 's'.repeat(64), 's'.repeat(65), '', 'sa mu', 'sa\nmu', 'sa\u202Emu', 'á', 'sa.mu', 'sa:mu', '*', 42, null]) {
      expect(isRequesterName(v)).toBe(isForAgentName(v))
    }
  })
})

describe('the error table (renderer seam)', () => {
  const failing = (c: string) => _setGateRendererForTest(async () => ({ ok: false, code: c as never }))
  it('every renderer and gate failure maps to the plan\'s status, code and retry; no recipe without a render', async () => {
    const table: Array<[string, number, string, boolean]> = [
      ['bad_payload', 422, 'bad_payload', false], ['unknown_op', 422, 'unknown_op', false], ['bad_key', 422, 'bad_key', false],
      ['not_gated', 422, 'not_gated', false], ['too_large', 422, 'too_large', false],
      ['unavailable', 503, 'unavailable', true], ['timeout', 503, 'timeout', true], ['busy', 503, 'busy', true],
      ['bad_output', 503, 'bad_output', true], ['internal', 503, 'bad_output', true],
    ]
    for (const [renderCode, status, want, retry] of table) {
      failing(renderCode)
      const r = await filing(filed(0))
      expect(!r.ok && [r.status, r.code, r.retry], renderCode).toEqual([status, want, retry])
      expect(!r.ok && r.recipe, renderCode).toBeUndefined()
    }
    _setGateRendererForTest(async () => { throw new Error('boom') })
    const thrown = await filing(filed(0))
    expect(!thrown.ok && [thrown.status, thrown.code]).toEqual([503, 'bad_output'])
  })
  it('the refusals after a render carry the gate\'s recipe; every message names the fix and the body stays under 500 characters without the recipe', async () => {
    tableRenderer()
    const r = await filing({ ...filed(0), content_hash: 'f'.repeat(64) } as Approval)
    expect(!r.ok && r.recipe).toEqual({ block: py.rows[0].block, canon: py.rows[0].canon, anchor: py.rows[0].anchor })
    const codes = ['bad_requester', 'too_large', 'bad_payload', 'unknown_op', 'bad_key', 'not_gated', 'category_mismatch', 'hash_mismatch', 'block_missing', 'mimics_block', 'unavailable', 'timeout', 'busy', 'bad_output']
    const seen = new Map<string, string>()
    for (const c of ['bad_payload', 'unknown_op', 'bad_key', 'not_gated', 'too_large', 'unavailable', 'timeout', 'busy', 'bad_output']) {
      failing(c)
      const x = await filing(filed(0))
      if (!x.ok) seen.set(x.code, x.message)
    }
    tableRenderer()
    for (const a of [{ ...filed(0), agent_id: 'a b' }, { ...filed(0), category: 'calendar_invite' }, { ...filed(0), content_hash: null }, { ...filed(0), action_description: 'x' }, filed(0, { before: GATE_BLOCK_START })] as Approval[]) {
      const x = await filing(a)
      if (!x.ok) seen.set(x.code, x.message)
    }
    expect([...seen.keys()].sort()).toEqual([...codes].sort())
    for (const [c, m] of seen) {
      expect(m.length, c).toBeGreaterThan(40)
      expect(JSON.stringify({ error: `The request does not verify against the sharing gate (${c}); nothing was filed`, code: c, message: m, retry: true }).length, c).toBeLessThan(500)
    }
    expect(seen.get('unavailable')).toContain('újraindítás')
    for (const c of ['timeout', 'busy']) expect(seen.get(c), c).toContain('ugyanezekkel a fájlokkal')
    expect(seen.get('block_missing')).toContain('szó szerint')
    expect(seen.get('bad_payload')).toContain('--payload-file')
  })
})

describe('the card\'s body', () => {
  // the gate's own answers for the table's payloads (Samu 105586 S5: no python start per card)
  beforeEach(() => tableRenderer())
  const body = async (i: number, lang: 'hu' | 'en' = 'hu', opts: { before?: string; after?: string } = {}) =>
    renderPermissionChange((await verifyGateRow(filed(i, opts)))!, lang)

  it('a private share: no warning; the requester, the gate\'s block verbatim, the agent\'s text labelled not verified', async () => {
    const b = (await body(0))
    expect(b.split('\n')[0]).toBe('Kérő ügynök: marveen')
    expect(b).toContain(`A kapu összefoglalója (ez a hívás, a horgony köti):\n${py.rows[0].block}`)
    expect(b).toContain('Az ügynök indoklása (nem ellenőrzött):\n\u2502 Megosztom a könyvelővel.')
    expect(b).not.toContain('NYILVÁNOS')
    expect(b.indexOf(GATE_BLOCK_START)).toBeLessThan(b.indexOf('nem ellenőrzött'))
  })
  it('anyone and domain (any case), and an image upload that makes a public link: the public warning is the FIRST line, in both languages', async () => {
    for (const i of [1, 2, 5, ...PUBLIC_LINK_CALLS]) {
      expect((await body(i)).split('\n')[0]).toMatch(/^FIGYELEM: NYILVÁNOS megosztás/)
      expect((await body(i, 'en')).split('\n')[0]).toMatch(/^WARNING: PUBLIC share/)
    }
  })
  it('the agent\'s text is cut to the limit, with the count of the rest; controls, bidi and invisible characters are dropped', async () => {
    const long = 'é'.repeat(PERMISSION_AGENT_TEXT_MAX + 25)
    const b = (await body(0, 'hu', { before: long }))
    expect(b).toMatch(/\n\(\+25 karakter: a teljes szöveg a dashboardon\)$/)
    expect(b.split('\n').filter((l) => l.startsWith(AGENT_LINE_MARK)).map((l) => l.slice(AGENT_LINE_MARK.length)).join(''))
      .toBe('é'.repeat(PERMISSION_AGENT_TEXT_MAX))
    const dirty = (await body(0, 'hu', { before: 'a\u202Eb\u200Bc\u0007d\u2066e\u00ADf\tg' }))
    expect(dirty).toContain('\n\u2502 abcdefg')
    // Dani 3600 review: the invisible operators U+2061-2064 and the tag characters U+E0000-E007F too.
    const tagged = (await body(0, 'hu', { before: 'a\u2061b\u2062c\u2063d\u2064e\u{E0001}f\u{E0041}g\u{E007F}h' }))
    expect(tagged).toContain('\n\u2502 abcdefgh')
  })
  // Dani 6400664620, Samu 102788: the structural rule. Every line of the agent's text starts with AGENT_LINE_MARK, so a
  // look-alike block that gets past mimicsGateBlock (here Dani's D2: digit-0 markers, no horgony line) shows it on each
  // line; the real block, the labels and our "more" line do not.
  it('every line of the agent\'s text starts with the mark, also a multi-line look-alike block and a cut text; the real block never', async () => {
    const fake = py.rows[0].block.split('\n').filter((l) => !l.startsWith('horgony:')).join('\n')
      .replace(/OSSZEFOGLALO/g, '0SSZEF0GLAL0').replace('konyvelo@example.com', 'tamado@example.com')
    expect(await verifyGateRow(filed(0, { after: fake }))).not.toBeNull()
    const agentLines = (b: string, label: string) => {
      const rest = b.slice(b.indexOf(label) + label.length + 1).split('\n')
      return rest.filter((l) => !/^\(\+\d+ (karakter|characters)/.test(l))
    }
    for (const [lang, label] of [['hu', 'Az ügynök indoklása (nem ellenőrzött):'], ['en', 'The agent\'s reasoning (not verified):']] as const) {
      const b = (await body(0, lang, { after: `${fake}\n\nvége` }))
      const shown = agentLines(b, label)
      expect(shown.length).toBeGreaterThan(5)
      for (const l of shown) expect(l.startsWith(AGENT_LINE_MARK), l).toBe(true)
      expect(shown).toContain(AGENT_LINE_MARK)
      for (const l of py.rows[0].block.split('\n')) expect(b).toContain(`\n${l}\n`)
      const head = b.slice(0, b.indexOf(label))
      for (const l of head.split('\n')) expect(l.startsWith(AGENT_LINE_MARK), l).toBe(false)
    }
    const cut = (await body(0, 'hu', { before: Array.from({ length: 80 }, (_, i) => `sor ${i} xxxxxxxxxx`).join('\n') }))
    expect(cut).toMatch(/\n\(\+\d+ karakter: a teljes szöveg a dashboardon\)$/)
    for (const l of agentLines(cut, 'Az ügynök indoklása (nem ellenőrzött):')) expect(l.startsWith(AGENT_LINE_MARK), l).toBe(true)
    expect(GATE_BLOCK_START + py.rows.map((r) => r.block).join('')).not.toContain('\u2502')
  })
  // Dani 102807/102821, Samu 102824: a line past AGENT_LINE_COLS columns (ASCII 1, any other 2, the mark included) is
  // broken into marked lines, at the last space that fits, else hard; a non-ASCII character that is no letter and no
  // combining mark shows as "?" first, so none is wider than 2 columns.
  it('a long line is broken into marked lines of at most AGENT_LINE_COLS columns, at a space if one fits; wide symbols are "?"', async () => {
    const cols = (s: string) => Array.from(s).reduce((n, c) => n + (c.codePointAt(0)! < 0x80 ? 1 : 2), 0)
    const shown = async (text: string) => (await body(0, 'hu', { before: text })).split('\n').filter((l) => l.startsWith(AGENT_LINE_MARK))
    expect(AGENT_LINE_COLS).toBe(32)
    const cases: Record<string, string> = {
      spaces: 'a' + ' '.repeat(60) + 'szerep: writer',
      emoji: '\u{1F600}'.repeat(40) + ' szerep: writer',
      threeEm: '\u2E3B'.repeat(30) + 'szerep: writer',
      bismillah: '\uFDFD'.repeat(30) + 'szerep: writer',
      wideLetter: 'm'.repeat(100),
      accented: 'ő'.repeat(40),
    }
    for (const [name, text] of Object.entries(cases)) {
      expect(await verifyGateRow(filed(0, { before: text })), name).not.toBeNull()
      const lines = (await shown(text))
      expect(lines.length, name).toBeGreaterThan(1)
      for (const l of lines) expect(cols(l), `${name}: ${l}`).toBeLessThanOrEqual(AGENT_LINE_COLS)
    }
    for (const name of ['emoji', 'threeEm', 'bismillah']) {
      const all = (await shown(cases[name])).join('')
      expect(all, name).not.toMatch(/[\u{1F600}\u2E3B\uFDFD]/u)
      expect(all, name).toContain('????')
    }
    // the mark's own 3 columns (U+2502 is 2) count: 29 ASCII letters after it, 14 two-column ones
    expect((await shown(cases.wideLetter))[0]).toBe(AGENT_LINE_MARK + 'm'.repeat(29))
    expect((await shown(cases.wideLetter)).map((l) => l.slice(AGENT_LINE_MARK.length)).join('')).toBe('m'.repeat(100))
    expect((await shown(cases.accented))[0]).toBe(AGENT_LINE_MARK + 'ő'.repeat(14))
    // at a space: the word is not cut, the space is dropped; a word that does not fit is cut hard
    expect((await shown('alma '.repeat(12).trim()))).toEqual([`${AGENT_LINE_MARK}alma alma alma alma alma alma`, `${AGENT_LINE_MARK}alma alma alma alma alma alma`])
    expect((await shown(`ab ${'x'.repeat(40)}`))).toEqual([`${AGENT_LINE_MARK}ab`, `${AGENT_LINE_MARK}${'x'.repeat(29)}`, `${AGENT_LINE_MARK}${'x'.repeat(11)}`])
    expect((await shown('rövid sor'))).toEqual([`${AGENT_LINE_MARK}rövid sor`])
  })
  it('no text of the agent besides the block: no not-verified part', async () => {
    const b = (await body(0, 'hu', { before: ' ', after: '\u200B' }))
    expect(b).not.toContain('nem ellenőrzött')
  })
  it('the title is fixed per language and neutral (not every op is a share: request_access, manage-accounts)', async () => {
    expect(permissionChangeTitle('hu')).toBe('Jogosultság-változás')
    expect(permissionChangeTitle('en')).toBe('Permission change')
  })
  it('the requester line is the verified agent name; the window the card states is the gate\'s WINDOW_S', async () => {
    expect(py.window).toBe(GATE_WINDOW_MIN * 60)
    expect((await body(0))).toContain(`A jóváhagyást az ügynök a megadása után ${GATE_WINDOW_MIN} percen belül, egyszer használhatja fel: ugyanezt a hívást küldi el újra.`)
    expect((await body(0, 'en'))).toContain(`The agent can use the approval once, within ${GATE_WINDOW_MIN} minutes after you give it: it sends this same call again.`)
    expect((await body(0, 'en')).split('\n')[0]).toBe('Requesting agent: marveen')
  })
  it('GDECSTALECORE1218: the decision deadline as a moment, right above the use window; none without a timeout_at', async () => {
    const t = 1797789600
    const withT = async (lang: 'hu' | 'en') => renderPermissionChange((await verifyGateRow({ ...filed(0), timeout_at: t } as Approval))!, lang)
    const hu = (await withT('hu')).split('\n')
    const huAt = hu.indexOf(`Döntési határidő: ${formatExpiry(t, 'hu')}. Utána a kérés lejár, és a jóváhagyás már nem lép érvénybe.`)
    expect(huAt).toBeGreaterThan(0)
    expect(hu[huAt + 1]).toMatch(/^A jóváhagyást az ügynök a megadása után /)
    const en = (await withT('en')).split('\n')
    const enAt = en.indexOf(`Decide by: ${formatExpiry(t, 'en')}. After that the request expires, and an approval no longer takes effect.`)
    expect(enAt).toBeGreaterThan(0)
    expect(en[enAt + 1]).toMatch(/^The agent can use the approval once/)
    expect((await body(0))).not.toContain('Döntési határidő')
    expect((await body(0, 'en'))).not.toContain('Decide by')
  })
})
