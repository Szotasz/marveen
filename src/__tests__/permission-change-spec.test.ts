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
  PERMISSION_OPS, PERMISSION_AGENT_TEXT_MAX, GATE_BLOCK_START, gateCanonical, gateSummaryBlock, verifiedPermissionChange,
  renderPermissionChange, permissionChangeTitle,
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
]

/** The call whose nested object is not in sorted key order (CALLS[9]). */
const NESTED_UNSORTED = 9

let py: { ops: Record<string, string | null>; rows: Array<{ canon: string; anchor: string; block: string }> }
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
print(json.dumps({"ops": ops, "rows": rows}))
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
})

describe('the card\'s body', () => {
  const body = (i: number, lang: 'hu' | 'en' = 'hu', opts: { before?: string; after?: string } = {}) =>
    renderPermissionChange(verifiedPermissionChange(filed(i, opts))!, 'marveen', lang)

  it('a private share: no warning; the requester, the gate\'s block verbatim, the agent\'s text labelled not verified', () => {
    const b = body(0)
    expect(b.split('\n')[0]).toBe('Kérő ügynök: marveen')
    expect(b).toContain(`A kapu összefoglalója (ez a hívás, a horgony köti):\n${py.rows[0].block}`)
    expect(b).toContain('Az ügynök indoklása (nem ellenőrzött):\nMegosztom a könyvelővel.')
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
    expect(b).toContain('é'.repeat(PERMISSION_AGENT_TEXT_MAX) + '\n(+25 karakter: a teljes szöveg a dashboardon)')
    expect(b).not.toContain('é'.repeat(PERMISSION_AGENT_TEXT_MAX + 1))
    const dirty = body(0, 'hu', { before: 'a\u202Eb\u200Bc\u0007d\u2066e\u00ADf\tg' })
    expect(dirty).toContain('\nabcdefg')
  })
  it('no text of the agent besides the block: no not-verified part', () => {
    const b = body(0, 'hu', { before: ' ', after: '\u200B' })
    expect(b).not.toContain('nem ellenőrzött')
  })
  it('the title is fixed per language and not empty', () => {
    expect(permissionChangeTitle('hu').trim()).not.toBe('')
    expect(permissionChangeTitle('en').trim()).not.toBe('')
  })
})
