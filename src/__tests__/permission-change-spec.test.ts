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
import { formatExpiry } from '../web/approval-texts.js'
import {
  PERMISSION_OPS, PUBLIC_LINK_OPS, PERMISSION_AGENT_TEXT_MAX, AGENT_LINE_MARK, AGENT_LINE_COLS, GATE_BLOCK_START, gateCanonical, gateShow, gateSummaryBlock, verifiedPermissionChange,
  renderPermissionChange, permissionChangeTitle, isRequesterName, GATE_WINDOW_MIN, CALENDAR_OPS, calendarInviteTitle, verifiedCalendarInvite,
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
  // GCALGROMZOKIND1219: the calendar ops (with and without a notification field, a default and a schema without one);
  // an attendee object in sorted key order, as NESTED_UNSORTED says why
  { op: 'cocal.create-event', input: { calendarId: 'primary', summary: 'Könyvelés 🙂', start: '2026-12-22T10:00:00+01:00', attendees: [{ displayName: 'Á', email: 'a@b.hu' }], visibility: 'public' } },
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
const opDefault = (op: string): string | null => (Object.prototype.hasOwnProperty.call(PERMISSION_OPS, op) ? PERMISSION_OPS[op] : CALENDAR_OPS[op])

/** The call whose nested object is not in sorted key order (CALLS[9]). */
const NESTED_UNSORTED = 9
/** The call with DEL (0x7f) in shown, unshown and nested string values (CALLS[11]). */
const DEL_IN_VALUE = 11

let py: { ops: Record<string, string | null>; cal_ops: Record<string, string | null>; public_ops: string[]; rows: Array<{ canon: string; anchor: string; block: string }>; window: number }
beforeAll(() => {
  const out = execFileSync('python3', ['-I', '-c', `
import importlib.util, json, sys, hashlib
spec = importlib.util.spec_from_file_location("gate", ${JSON.stringify(GATE_PY)})
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
ops = {op: g.NOTIFY_DEFAULT.get(op) for (op, cat) in g.WRITE_TOOLS.values() if cat == g.PERM}
ops.update({op: g.NOTIFY_DEFAULT.get(op) for (op, _) in g.PUBLIC_LINK_TOOLS.values()})
cal_ops = {op: g.NOTIFY_DEFAULT.get(op) for (op, cat) in g.WRITE_TOOLS.values() if cat == g.CAL}
rows = []
for c in json.load(sys.stdin):
    canon = g.canonical(c["op"], c["input"])
    anchor = hashlib.sha256(canon.encode("utf-8")).hexdigest()
    rows.append({"canon": canon, "anchor": anchor, "block": g.summary_block(c["op"], c["input"], anchor)})
print(json.dumps({"ops": ops, "cal_ops": cal_ops, "public_ops": sorted(g.PUBLIC_LINK_OPS), "rows": rows, "window": g.WINDOW_S}))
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
    expect(Object.keys(PERMISSION_OPS)).toHaveLength(9)
  })
  // GSHAREDFOLDERGATE1219 (Samu 105425, 2): the image uploads that make a public link, read from PUBLIC_LINK_TOOLS
  it('the public-link ops are the gate\'s, and each has a call in the parity table', () => {
    expect([...PUBLIC_LINK_OPS].sort()).toEqual(py.public_ops)
    expect(py.public_ops).toHaveLength(3)
    expect(PUBLIC_LINK_CALLS.map((i) => CALLS[i].op).sort()).toEqual(py.public_ops)
    for (const i of PUBLIC_LINK_CALLS) {
      expect(py.rows[i].block).toContain('\nNYILVANOS: a feltoltott kep')
      expect(py.rows[i].block).toContain(`\nhelyi fajl: ${gateShow(CALLS[i].input.localImagePath)}`)
      expect(py.rows[i].block).not.toContain('mezo.localImagePath')
    }
  })
  // GCALGROMZOKIND1219: the calendar ops too (calendar_invite's card goes out on the same filter)
  it('the calendar ops and their notification defaults are the gate\'s', () => {
    expect(CALENDAR_OPS).toEqual(py.cal_ops)
    expect(Object.keys(CALENDAR_OPS)).toHaveLength(11)
    expect(calendarInviteTitle('hu')).not.toBe(permissionChangeTitle('hu'))
  })
  CALLS.forEach((c, i) => {
    it(`${c.op} #${i}: canonical JSON, anchor and block are byte-equal`, () => {
      const canon = gateCanonical({ op: c.op, input: c.input })
      expect(canon).toBe(py.rows[i].canon)
      expect(sha(canon)).toBe(py.rows[i].anchor)
      expect(gateSummaryBlock(c.op, c.input, py.rows[i].anchor, opDefault(c.op))).toBe(py.rows[i].block)
    })
  })
})

describe('verifiedPermissionChange: only the gate\'s own form goes out', () => {
  it('a row filed as the gate says: verified, the block is the gate\'s, the agent\'s text is the rest', () => {
    const v = verifiedPermissionChange(filed(0, { before: 'Előtte.', after: 'Utána.' }))
    expect(v).not.toBeNull()
    expect(v!.block).toBe(py.rows[0].block)
    expect(v!.agentText).toBe('Előtte.\n\n\nUtána.')
    CALLS.forEach((c, i) => {
      if (i === NESTED_UNSORTED) return
      // GCALGROMZOKIND1219: a calendar op is verified as calendar_invite only, a permission op as permission_change only
      const cal = Object.prototype.hasOwnProperty.call(CALENDAR_OPS, c.op)
      const row = { ...filed(i), category: cal ? 'calendar_invite' : 'permission_change' } as Approval
      expect((cal ? verifiedCalendarInvite : verifiedPermissionChange)(row), `call #${i}`).not.toBeNull()
      expect((cal ? verifiedPermissionChange : verifiedCalendarInvite)(row), `call #${i} as the other category`).toBeNull()
      expect((cal ? verifiedPermissionChange : verifiedCalendarInvite)({ ...row, category: cal ? 'permission_change' : 'calendar_invite' } as Approval), `call #${i} filed under the other category`).toBeNull()
    })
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
  it('anyone and domain (any case), and an image upload that makes a public link: the public warning is the FIRST line, in both languages', () => {
    for (const i of [1, 2, 5, ...PUBLIC_LINK_CALLS]) {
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
    expect(body(0)).toContain(`A jóváhagyást az ügynök a megadása után ${GATE_WINDOW_MIN} percen belül, egyszer használhatja fel: ugyanezt a hívást küldi el újra.`)
    expect(body(0, 'en')).toContain(`The agent can use the approval once, within ${GATE_WINDOW_MIN} minutes after you give it: it sends this same call again.`)
    expect(body(0, 'en').split('\n')[0]).toBe('Requesting agent: marveen')
  })
  it('GDECSTALECORE1218: the decision deadline as a moment, right above the use window; none without a timeout_at', () => {
    const t = 1797789600
    const withT = (lang: 'hu' | 'en') => renderPermissionChange(verifiedPermissionChange({ ...filed(0), timeout_at: t } as Approval)!, lang)
    const hu = withT('hu').split('\n')
    const huAt = hu.indexOf(`Döntési határidő: ${formatExpiry(t, 'hu')}. Utána a kérés lejár, és a jóváhagyás már nem lép érvénybe.`)
    expect(huAt).toBeGreaterThan(0)
    expect(hu[huAt + 1]).toMatch(/^A jóváhagyást az ügynök a megadása után /)
    const en = withT('en').split('\n')
    const enAt = en.indexOf(`Decide by: ${formatExpiry(t, 'en')}. After that the request expires, and an approval no longer takes effect.`)
    expect(enAt).toBeGreaterThan(0)
    expect(en[enAt + 1]).toMatch(/^The agent can use the approval once/)
    expect(body(0)).not.toContain('Döntési határidő')
    expect(body(0, 'en')).not.toContain('Decide by')
  })
})
