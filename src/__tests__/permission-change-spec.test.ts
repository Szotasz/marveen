// GROMZOPERMCHG1217: the permission_change card's only filter (Samu 45420, 1). The port of the sharing gate's owner
// summary is checked against the gate itself (scripts/hooks/calendar-invite-gate.py, loaded by python3) on the same
// calls: canonical JSON, anchor and block must be equal byte for byte, and the gate's permission ops and their
// notification defaults are the port's. Then every way a row can differ from what the gate would accept (an agent can
// file anything on POST /api/approvals) is not_verifiable, and the card's body: the public warning first, the verified
// block, the agent's own text labelled and cut. Nothing is executed; the DB is not used.
import { describe, it, expect, beforeAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Approval } from '../db.js'
import {
  PERMISSION_OPS, PERMISSION_AGENT_TEXT_MAX, AGENT_LINE_MARK, AGENT_LINE_COLS, GATE_BLOCK_START, gateCanonical, gateSummaryBlock, verifiedPermissionChange,
  renderPermissionChange, permissionChangeFields, permissionChangeTitle, isRequesterName, GATE_WINDOW_MIN,
} from '../web/permission-change-spec.js'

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
]

/** The call whose nested object is not in sorted key order (CALLS[9]). */
const NESTED_UNSORTED = 9
/** The call with DEL (0x7f) in shown, unshown and nested string values (CALLS[11]). */
const DEL_IN_VALUE = 11

let py: { ops: Record<string, string | null>; rows: Array<{ canon: string; anchor: string; block: string }>; window: number }
beforeAll(() => {
  const out = execFileSync('python3', ['-I', '-c', `
import importlib.util, json, sys, hashlib
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
ops = {op: g.NOTIFY_DEFAULT.get(op) for (op, cat) in g.WRITE_TOOLS.values() if cat == g.PERM}
rows = []
for c in json.load(sys.stdin):
    canon = g.canonical(c["op"], c["input"])
    anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    rows.append({"canon": canon, "anchor": anchor, "block": g.summary_block(c["op"], c["input"], anchor)})
print(json.dumps({"ops": ops, "rows": rows, "window": g.WINDOW_S}))
`], { encoding: 'utf-8', input: JSON.stringify(CALLS) })
  py = JSON.parse(out.trim())
})

/** An approval exactly as the gate tells the agent to file it: the block verbatim in the description, the canonical
 *  call as the payload, its sha256 as the content hash. Built from the GATE's own output, not the port's. */
function filed(i: number, opts: { before?: string; after?: string } = {}): Approval {
  const r = py.rows[i]
  return {
    id: `perm-${i}`, agent_id: 'marveen', category: 'permission_change',
    action_description: `${opts.before ?? 'Megosztom a könyvelővel.'}\n${r.block}\n${opts.after ?? ''}`.trim(),
    action_payload: r.canon, content_hash: r.anchor, status: 'pending',
  } as unknown as Approval
}

describe('the port is the gate (python3 runs the gate\'s own functions)', () => {
  it('the permission ops and their notification defaults are the gate\'s', () => {
    expect(PERMISSION_OPS).toEqual(py.ops)
    expect(Object.keys(PERMISSION_OPS)).toHaveLength(6)
  })
  CALLS.forEach((c, i) => {
    it(`${c.op} #${i}: canonical JSON, anchor and block are byte-equal`, () => {
      const canon = gateCanonical({ op: c.op, input: c.input })
      expect(canon).toBe(py.rows[i].canon)
      expect(sha(canon)).toBe(py.rows[i].anchor)
      expect(gateSummaryBlock(c.op, c.input, py.rows[i].anchor, PERMISSION_OPS[c.op])).toBe(py.rows[i].block)
    })
  })
})

describe('verifiedPermissionChange: only the gate\'s own form goes out', () => {
  it('a row filed as the gate says: verified, the block is the gate\'s, the agent\'s text is the rest', () => {
    const v = verifiedPermissionChange(filed(0, { before: 'Előtte.', after: 'Utána.' }))
    expect(v).not.toBeNull()
    expect(v!.block).toBe(py.rows[0].block)
    expect(v!.agentText).toBe('Előtte.\n\n\nUtána.')
    CALLS.forEach((_, i) => { if (i !== NESTED_UNSORTED) expect(verifiedPermissionChange(filed(i)), `call #${i}`).not.toBeNull() })
  })
  it('a nested object whose keys the call did not send sorted: not verifiable (the stored canonical payload lost the order the gate printed), so it stays on the dashboard', () => {
    expect(CALLS[NESTED_UNSORTED].input.options).toEqual({ scopes: ['a', 'b'], n: 3 })
    expect(verifiedPermissionChange(filed(NESTED_UNSORTED))).toBeNull()
  })
  it('a DEL (0x7f) in a string value, filed exactly as the gate says: the gate escapes it as the port does, so it is verified (Samu 3600 review asked; measured)', () => {
    expect(py.rows[DEL_IN_VALUE].block).toContain('"a\\u007fb"')
    expect(verifiedPermissionChange(filed(DEL_IN_VALUE))).not.toBeNull()
  })

  const variants: Array<[string, (a: Approval) => Partial<Approval>]> = [
    ['another category', () => ({ category: 'calendar_invite' })],
    ['no content hash', () => ({ content_hash: null as unknown as string })],
    ['a content hash of another call', () => ({ content_hash: py.rows[1].anchor })],
    ['no payload', () => ({ action_payload: null })],
    ['a payload that is not JSON', () => ({ action_payload: '{op:' })],
    ['a payload that is not an object', () => ({ action_payload: '["gdrive.shareFile"]' })],
    ['a payload with one more key (the gate re-dumps it: no match)', (a) => {
      const p = { ...JSON.parse(a.action_payload!), note: 'x' }
      return { action_payload: JSON.stringify(p), content_hash: sha(gateCanonical(p)) }
    }],
    ['an op outside the gate\'s six (an unknown op)', (a) => {
      const p = { op: 'gdrive.deleteFile', input: JSON.parse(a.action_payload!).input }
      return { action_payload: JSON.stringify(p), content_hash: sha(gateCanonical(p)) }
    }],
    ['a calendar op filed as permission_change', (a) => {
      const p = { op: 'calendar.create_event', input: JSON.parse(a.action_payload!).input }
      return { action_payload: JSON.stringify(p), content_hash: sha(gateCanonical(p)) }
    }],
    ['the Slack app scopes form', () => {
      const p = { op: 'slack.app_scopes', agent: 'samu', scopes: ['chat:write'] }
      return { action_payload: JSON.stringify(p), content_hash: sha(gateCanonical(p)) }
    }],
    ['an input key the gate refuses', (a) => {
      const p = { op: 'gdrive.shareFile', input: { ...JSON.parse(a.action_payload!).input, 'role\nszerep': 'owner' } }
      return { action_payload: JSON.stringify(p), content_hash: sha(gateCanonical(p)) }
    }],
    ['an input that is a list', () => {
      const p = { op: 'gdrive.shareFile', input: ['1'] }
      return { action_payload: JSON.stringify(p), content_hash: sha(JSON.stringify(p)) }
    }],
    ['a float (Python prints it otherwise)', () => {
      const raw = '{"input":{"fileId":"1","role":"reader","type":"user","n":1.5},"op":"gdrive.shareFile"}'
      return { action_payload: raw, content_hash: sha(raw) }
    }],
    ['a hand-written description without the block', () => ({ action_description: 'Megosztás olvasásra a könyvelővel. Kérlek, hagyd jóvá.' })],
    ['a hand-assembled block with one line changed', (a) => ({ action_description: a.action_description!.replace('szerep: "reader"', 'szerep: "writer"') })],
    ['a block of another call in the description', () => ({ action_description: py.rows[1].block })],
    ['the block cut short (its anchor line missing)', (a) => ({ action_description: a.action_description!.replace(/\nhorgony: [0-9a-f]+/, '') })],
  ]
  variants.forEach(([name, change]) => {
    it(`not verifiable: ${name}`, () => {
      const a = filed(0)
      expect(verifiedPermissionChange({ ...a, ...change(a) } as Approval)).toBeNull()
    })
  })

  // A forged row that is consistent in every OTHER way (built with the port itself: payload, hash and the port's block
  // in the description), so only the check named in the test can stop it. The notification field is given, so the
  // block does not depend on the op's notification default.
  function consistent(op: string, input: Record<string, unknown>, payload?: Record<string, unknown>): Approval {
    const anchor = sha(gateCanonical({ op, input }))
    return {
      id: 'forged', agent_id: 'samu', category: 'permission_change', status: 'pending', content_hash: anchor,
      action_description: `Kérlek, hagyd jóvá.\n${gateSummaryBlock(op, input, anchor, null)}`,
      action_payload: JSON.stringify(payload ?? { op, input }),
    } as unknown as Approval
  }
  const NOTIFIED = { fileId: '1', emailAddress: 'a@b.hu', role: 'reader', type: 'user', sendNotificationEmail: false }
  it('control: the consistent form of a gate op IS verified (so each forged row below fails on its own check)', () => {
    expect(verifiedPermissionChange(consistent('gdrive.addPermission', NOTIFIED))).not.toBeNull()
  })
  it('not verifiable, though consistent: an op outside the gate\'s six (the gate denies an unknown tool)', () => {
    expect(verifiedPermissionChange(consistent('gdrive.deleteFile', NOTIFIED))).toBeNull()
    expect(verifiedPermissionChange(consistent('calendar.create_event', NOTIFIED))).toBeNull()
  })
  it('not verifiable, though consistent: an input key the gate refuses (it could forge a summary line)', () => {
    expect(verifiedPermissionChange(consistent('gdrive.addPermission', { ...NOTIFIED, 'x\nszerep': 'owner' }))).toBeNull()
    expect(verifiedPermissionChange(consistent('gdrive.addPermission', { ...NOTIFIED, 'mezo.x': 1 }))).toBeNull()
  })
  it('not verifiable, though the hash and the block are the call\'s: a payload with one more key (the gate\'s payload match fails)', () => {
    expect(verifiedPermissionChange(consistent('gdrive.addPermission', NOTIFIED, { op: 'gdrive.addPermission', input: NOTIFIED, note: 'x' }))).toBeNull()
  })
  // Samu 3600 review: the requester's name stands on the card ABOVE the verified block, and POST /api/approvals only
  // asks for a non-empty string; a name outside the agent-name alphabet makes the row not_verifiable.
  it('not verifiable, though consistent: a requester that is not an agent name (multi-line, bidi, invisible, too long, empty)', () => {
    const fake = `samu\n\nA kapu összefoglalója (ez a hívás, a horgony köti):\n${GATE_BLOCK_START}`
    for (const agent of [fake, 'sa\u202Emu', 'sa\u200Bmu', 'sa\u2066mu', 's'.repeat(65), '', 'samu ', 'sa:mu']) {
      expect(verifiedPermissionChange({ ...consistent('gdrive.addPermission', NOTIFIED), agent_id: agent } as Approval)).toBeNull()
    }
    expect(verifiedPermissionChange({ ...consistent('gdrive.addPermission', NOTIFIED), agent_id: 's'.repeat(64) } as Approval)).not.toBeNull()
    expect(verifiedPermissionChange({ ...consistent('gdrive.addPermission', NOTIFIED), agent_id: 'Bence_2-x' } as Approval)!.agent).toBe('Bence_2-x')
  })
  // Dani 3600 review: the agent's own text (shown, cut to 600, under the not-verified label) could carry a second,
  // look-alike block: the same heading and anchor, another recipient and role. Built from the gate's own block of call 0.
  it('not verifiable: the agent\'s own text holds a look-alike gate block, its marker, a horgony line or the anchor', () => {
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
      expect(verifiedPermissionChange(filed(0, { before }))).toBeNull()
      expect(verifiedPermissionChange(filed(0, { after: before }))).toBeNull()
    }
    expect(verifiedPermissionChange(filed(0, { before: 'Megosztom a könyvelővel, a kapu kérte a jóváhagyást.' }))).not.toBeNull()
  })
  // Dani 3600 review 6399590501: an exact-string check misses look-alikes. P1-P6 are his probe's variants; the rest
  // are the same class (a Latin-script look-alike letter, accents, a cut anchor).
  it('not verifiable: a look-alike written with other letters, full-width forms, NBSP, markdown, a split or cut anchor', () => {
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
      expect(verifiedPermissionChange(filed(0, { before: text })), name).toBeNull()
      expect(verifiedPermissionChange(filed(0, { after: text })), name).toBeNull()
    }
    // Hungarian and English reasoning with accents, digits and punctuation still verifies.
    for (const ok of ['Megosztom a könyvelővel (ŐŰ, 2026-12-17), mert kérte.', 'Sharing with the accountant: 3 files, read only.']) {
      expect(verifiedPermissionChange(filed(0, { after: ok })), ok).not.toBeNull()
    }
  })
  it('the requester rule is the dashboard\'s own isForAgentName (the copy cannot drift)', async () => {
    const { isForAgentName } = await import('../web/routes/approvals.js')
    for (const v of ['samu', 'Bence_2-x', 's'.repeat(64), 's'.repeat(65), '', 'sa mu', 'sa\nmu', 'sa\u202Emu', 'á', 'sa.mu', 'sa:mu', '*', 42, null]) {
      expect(isRequesterName(v)).toBe(isForAgentName(v))
    }
  })
})

describe('the card\'s body', () => {
  const body = (i: number, lang: 'hu' | 'en' = 'hu', opts: { before?: string; after?: string } = {}) =>
    renderPermissionChange(verifiedPermissionChange(filed(i, opts))!, lang)

  it('a private share: no warning; the requester, the gate\'s block verbatim, the agent\'s text labelled not verified', () => {
    const b = body(0)
    expect(b.split('\n')[0]).toBe('Kérő ügynök: marveen')
    expect(b).toContain(`A kapu összefoglalója (ez a hívás, a horgony köti):\n${py.rows[0].block}`)
    expect(b).toContain('Az ügynök indoklása (nem ellenőrzött):\n\u2502 Megosztom a könyvelővel.')
    expect(b).not.toContain('NYILVÁNOS')
    expect(b.indexOf(GATE_BLOCK_START)).toBeLessThan(b.indexOf('nem ellenőrzött'))
  })
  it('anyone and domain (any case): the public warning is the FIRST line, in both languages', () => {
    for (const i of [1, 2, 5]) {
      expect(body(i).split('\n')[0]).toMatch(/^FIGYELEM: NYILVÁNOS megosztás/)
      expect(body(i, 'en').split('\n')[0]).toMatch(/^WARNING: PUBLIC share/)
    }
  })
  it('the agent\'s text is cut to the limit, with the count of the rest; controls, bidi and invisible characters are dropped', () => {
    const long = 'é'.repeat(PERMISSION_AGENT_TEXT_MAX + 25)
    const b = body(0, 'hu', { before: long })
    expect(b).toMatch(/\n\(\+25 karakter: a teljes szöveg a dashboardon\)$/)
    expect(b.split('\n').filter((l) => l.startsWith(AGENT_LINE_MARK)).map((l) => l.slice(AGENT_LINE_MARK.length)).join(''))
      .toBe('é'.repeat(PERMISSION_AGENT_TEXT_MAX))
    const dirty = body(0, 'hu', { before: 'a\u202Eb\u200Bc\u0007d\u2066e\u00ADf\tg' })
    expect(dirty).toContain('\n\u2502 abcdefg')
    // Dani 3600 review: the invisible operators U+2061-2064 and the tag characters U+E0000-E007F too.
    const tagged = body(0, 'hu', { before: 'a\u2061b\u2062c\u2063d\u2064e\u{E0001}f\u{E0041}g\u{E007F}h' })
    expect(tagged).toContain('\n\u2502 abcdefgh')
  })
  // Dani 6400664620, Samu 102788: the structural rule. Every line of the agent's text starts with AGENT_LINE_MARK, so a
  // look-alike block that gets past mimicsGateBlock (here Dani's D2: digit-0 markers, no horgony line) shows it on each
  // line; the real block, the labels and our "more" line do not.
  it('every line of the agent\'s text starts with the mark, also a multi-line look-alike block and a cut text; the real block never', () => {
    const fake = py.rows[0].block.split('\n').filter((l) => !l.startsWith('horgony:')).join('\n')
      .replace(/OSSZEFOGLALO/g, '0SSZEF0GLAL0').replace('konyvelo@example.com', 'tamado@example.com')
    expect(verifiedPermissionChange(filed(0, { after: fake }))).not.toBeNull()
    const agentLines = (b: string, label: string) => {
      const rest = b.slice(b.indexOf(label) + label.length + 1).split('\n')
      return rest.filter((l) => !/^\(\+\d+ (karakter|characters)/.test(l))
    }
    for (const [lang, label] of [['hu', 'Az ügynök indoklása (nem ellenőrzött):'], ['en', 'The agent\'s reasoning (not verified):']] as const) {
      const b = body(0, lang, { after: `${fake}\n\nvége` })
      const shown = agentLines(b, label)
      expect(shown.length).toBeGreaterThan(5)
      for (const l of shown) expect(l.startsWith(AGENT_LINE_MARK), l).toBe(true)
      expect(shown).toContain(AGENT_LINE_MARK)
      for (const l of py.rows[0].block.split('\n')) expect(b).toContain(`\n${l}\n`)
      const head = b.slice(0, b.indexOf(label))
      for (const l of head.split('\n')) expect(l.startsWith(AGENT_LINE_MARK), l).toBe(false)
    }
    const cut = body(0, 'hu', { before: Array.from({ length: 80 }, (_, i) => `sor ${i} xxxxxxxxxx`).join('\n') })
    expect(cut).toMatch(/\n\(\+\d+ karakter: a teljes szöveg a dashboardon\)$/)
    for (const l of agentLines(cut, 'Az ügynök indoklása (nem ellenőrzött):')) expect(l.startsWith(AGENT_LINE_MARK), l).toBe(true)
    expect(GATE_BLOCK_START + py.rows.map((r) => r.block).join('')).not.toContain('\u2502')
  })
  // Dani 102807/102821, Samu 102824: a line past AGENT_LINE_COLS columns (ASCII 1, any other 2, the mark included) is
  // broken into marked lines, at the last space that fits, else hard; a non-ASCII character that is no letter and no
  // combining mark shows as "?" first, so none is wider than 2 columns.
  it('a long line is broken into marked lines of at most AGENT_LINE_COLS columns, at a space if one fits; wide symbols are "?"', () => {
    const cols = (s: string) => Array.from(s).reduce((n, c) => n + (c.codePointAt(0)! < 0x80 ? 1 : 2), 0)
    const shown = (text: string) => body(0, 'hu', { before: text }).split('\n').filter((l) => l.startsWith(AGENT_LINE_MARK))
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
      expect(verifiedPermissionChange(filed(0, { before: text })), name).not.toBeNull()
      const lines = shown(text)
      expect(lines.length, name).toBeGreaterThan(1)
      for (const l of lines) expect(cols(l), `${name}: ${l}`).toBeLessThanOrEqual(AGENT_LINE_COLS)
    }
    for (const name of ['emoji', 'threeEm', 'bismillah']) {
      const all = shown(cases[name]).join('')
      expect(all, name).not.toMatch(/[\u{1F600}\u2E3B\uFDFD]/u)
      expect(all, name).toContain('????')
    }
    // the mark's own 3 columns (U+2502 is 2) count: 29 ASCII letters after it, 14 two-column ones
    expect(shown(cases.wideLetter)[0]).toBe(AGENT_LINE_MARK + 'm'.repeat(29))
    expect(shown(cases.wideLetter).map((l) => l.slice(AGENT_LINE_MARK.length)).join('')).toBe('m'.repeat(100))
    expect(shown(cases.accented)[0]).toBe(AGENT_LINE_MARK + 'ő'.repeat(14))
    // at a space: the word is not cut, the space is dropped; a word that does not fit is cut hard
    expect(shown('alma '.repeat(12).trim())).toEqual([`${AGENT_LINE_MARK}alma alma alma alma alma alma`, `${AGENT_LINE_MARK}alma alma alma alma alma alma`])
    expect(shown(`ab ${'x'.repeat(40)}`)).toEqual([`${AGENT_LINE_MARK}ab`, `${AGENT_LINE_MARK}${'x'.repeat(29)}`, `${AGENT_LINE_MARK}${'x'.repeat(11)}`])
    expect(shown('rövid sor')).toEqual([`${AGENT_LINE_MARK}rövid sor`])
  })
  it('no text of the agent besides the block: no not-verified part', () => {
    const b = body(0, 'hu', { before: ' ', after: '\u200B' })
    expect(b).not.toContain('nem ellenőrzött')
  })
  it('the title is fixed per language and neutral (not every op is a share: request_access, manage-accounts)', () => {
    expect(permissionChangeTitle('hu')).toBe('Jogosultság-változás')
    expect(permissionChangeTitle('en')).toBe('Permission change')
  })
  it('the requester line is the verified agent name; the window the card states is the gate\'s WINDOW_S', () => {
    expect(py.window).toBe(GATE_WINDOW_MIN * 60)
    expect(body(0)).toContain(`utána ${GATE_WINDOW_MIN} percig érvényes`)
    expect(body(0, 'en')).toContain(`in the ${GATE_WINDOW_MIN} minutes after it is given`)
    expect(body(0, 'en').split('\n')[0]).toBe('Requesting agent: marveen')
  })
})

// GPERMCHGQUOTESRV1218: the two extra fields of the row (Samu's plan on GPERMCHGQUOTE1217). The body stays the card an
// older app draws, byte for byte (the hashes below were taken from the renderer before this change).
describe('the quote fields: body_verified and agent_text', () => {
  const A = 'a'.repeat(64)
  const v = (input: Record<string, unknown>, agentText: string, op = 'gdrive.shareFile') =>
    ({ op, input, block: gateSummaryBlock(op, input, A, PERMISSION_OPS[op]), agentText, agent: 'marveen' })
  const CASES = [
    v({ fileId: '1AbC', emailAddress: 'konyvelo@example.com', role: 'reader', type: 'user' }, 'Megosztás a könyvelővel.'),
    v({ fileId: '1AbC', role: 'reader', type: 'anyone' }, 'é'.repeat(PERMISSION_AGENT_TEXT_MAX + 25)),
    v({ fileId: '1AbC', role: 'reader', type: 'user' }, ''),
    v({ fileId: '1AbC', role: 'writer', type: 'domain', domain: 'example.com' }, 'első sor\n' + 'alma '.repeat(20) + '\u{1F600}\u202Ex\u200By\n\nharmadik ' + 'm'.repeat(70)),
  ]
  const label = { hu: 'Az ügynök indoklása (nem ellenőrzött):', en: 'The agent\'s reasoning (not verified):' }

  it('the body is today\'s, byte for byte', () => {
    const pinned = {
      hu: ['57419274967cc0ead787b04cd5333b0cc65ed830dd32840fbb328ef548100b56', 'dd0d9f3aee80c9641c60b0e49c4a69893ddc1b82611c7b3e518f2542c86a5df7', '2b225a39d2145a46575dad91da8bfb37c5d666d3b168fb4799b1849c8374c368', '9912807780fe2b4e63e7cf41f7bfd3fe400f0ea8cfbae75b636cd70af37b32de'],
      en: ['fb3e6c1bc494f4a76889c83300ccdacd171fc17fe00ece2c58c795bc4f7299b2', 'df85e2ed7ce981875a6851a4b0f56b25a13c9f7e7460ff52d95060f765b22922', '702971bca126746aa4e9a7e9dbbcf9039315545f7ab33a26202d35794532d205', 'bb635103c36a250d1fb88d075b45302cfb4f913fa4b17061f305c6422b8811c4'],
    }
    for (const lang of ['hu', 'en'] as const) expect(CASES.map((c) => sha(renderPermissionChange(c, lang)))).toEqual(pinned[lang])
  })
  it('body_verified is the body up to the agent\'s part: the warning, the requester, the block, the window; no label, no text', () => {
    for (const lang of ['hu', 'en'] as const) {
      for (const c of CASES) {
        const body = renderPermissionChange(c, lang)
        const f = permissionChangeFields(c, lang)
        expect(f.body_verified).toContain(c.block)
        expect(f.body_verified).not.toContain(label[lang])
        expect(f.body_verified).not.toContain(AGENT_LINE_MARK)
        expect(body.startsWith(f.body_verified)).toBe(true)
        expect(body === f.body_verified).toBe(f.agent_text === undefined)
        if (f.agent_text !== undefined) expect(body.slice(f.body_verified.length).startsWith(`\n\n${label[lang]}\n`)).toBe(true)
      }
      expect(permissionChangeFields(CASES[0], lang).body_verified).not.toContain('könyvelővel')
      expect(permissionChangeFields(CASES[1], lang).body_verified.split('\n')[0]).toMatch(lang === 'hu' ? /^FIGYELEM: NYILVÁNOS/ : /^WARNING: PUBLIC/)
    }
  })
  it('agent_text: filtered as on the card, cut with the "more" line, no mark and no break of ours; absent without text', () => {
    expect(permissionChangeFields(CASES[0], 'hu').agent_text).toBe('Megosztás a könyvelővel.')
    expect(permissionChangeFields(CASES[1], 'hu').agent_text).toBe(`${'é'.repeat(PERMISSION_AGENT_TEXT_MAX)}\n(+25 karakter: a teljes szöveg a dashboardon)`)
    expect(permissionChangeFields(CASES[1], 'en').agent_text).toBe(`${'é'.repeat(PERMISSION_AGENT_TEXT_MAX)}\n(+25 characters: the full text is on the dashboard)`)
    // the agent's own line breaks stay; a line past AGENT_LINE_COLS is not broken; the emoji is "?", bidi and ZWSP dropped
    expect(permissionChangeFields(CASES[3], 'hu').agent_text).toBe('első sor\n' + 'alma '.repeat(20) + '?xy\n\nharmadik ' + 'm'.repeat(70))
    for (const c of CASES) for (const lang of ['hu', 'en'] as const) expect(permissionChangeFields(c, lang).agent_text ?? '').not.toContain(AGENT_LINE_MARK)
    expect('m'.repeat(70).length).toBeGreaterThan(AGENT_LINE_COLS)
    expect(Object.keys(permissionChangeFields(CASES[2], 'hu'))).toEqual(['body_verified'])
    expect(Object.keys(permissionChangeFields(v({ fileId: '1' }, ' \u200B\n'), 'hu'))).toEqual(['body_verified'])
  })
})
