// GROMZOPERMCHG1217 (slice 2): a data_delete request (a memory delete, filed by the server on DELETE /api/memories/:id)
// goes to the owner's Gromzo app. The card shows the memory as it is now, only while it still hashes to the request;
// the approval given on the phone is spent by the same route. An install without Gromzo keeps its notice.
// SANDBOX: the DB is in memory; mxd is a fake call, the owner's notices and the main agent's queue are recorders.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'node:stream'

const h = vi.hoisted(() => ({ dms: [] as string[], messages: [] as string[], source: 'main_env' as string | null, posts: [] as Array<{ id: string; lang: string }>, outcome: 'posted' }))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'slack', TELEGRAM_BOT_TOKEN: '', MAIN_AGENT_ID: 'marveen' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async (text: string) => { h.dms.push(text); return { attempted: true, sent: true } },
  sendOwnerMessage: async () => ({ sent: true }),
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))
vi.mock('../web/autonomy-level.js', async (orig) => ({ ...(await orig<typeof import('../web/autonomy-level.js')>()), readAutonomyLevel: () => ({ level: 1, source: 'config' }) }))
vi.mock('../db.js', async (orig) => ({
  ...(await orig<typeof import('../db.js')>()),
  createAgentMessage: (_from: string, _to: string, text: string) => { h.messages.push(text); return 0 as never },
}))

const db = await import('../db.js')
const routes = await import('../web/routes/approvals.js')
const { tryHandleMemories } = await import('../web/routes/memories.js')
const { postApprovalToGromzo, gromzoDecisionTick, gromzoRowBytes, GROMZO_KINDS, MXD_ROW_MAX_BYTES } = await import('../web/agent-create-gromzo.js')
const { MEMORY_DELETE_TEXT_MAX, MEMORY_DELETE_WINDOW_MIN, memoryDeleteCardText } = await import('../web/memory-delete-spec.js')
const { AGENT_LINE_MARK } = await import('../web/permission-change-spec.js')

const MXD_HASH = 'd'.repeat(64)
type Call = Record<string, any>
function fake(script: (r: Call) => Record<string, unknown>) {
  const calls: Call[] = []
  const alerts: string[] = []
  return { calls, alerts, deps: { call: async (r: Call) => { calls.push(r); return script(r) }, alert: (t: string) => { alerts.push(t) } } as any }
}
const ready = (r: Call): Record<string, unknown> => (r.verb === 'decision_get' && String(r.id).startsWith('probe-') ? { ok: false, error: 'unknown_id' } : r.verb === 'decision_post' ? { ok: true, id: r.id, hash: MXD_HASH } : { ok: false, error: 'unexpected' })

async function del(id: number, approvalId?: string) {
  const url = new URL(`http://localhost:3420/api/memories/${id}`)
  if (approvalId) url.searchParams.set('approval_id', approvalId)
  const out = { status: 200, body: null as any }
  const res: any = { writeHead: (s: number) => { out.status = s }, end: (b?: string) => { out.body = b ? JSON.parse(b) : null } }
  await tryHandleMemories({ req: Readable.from([]), res, path: url.pathname, method: 'DELETE', url, auth: { kind: 'token', agent: 'samu' } } as any)
  return out
}
const settle = () => new Promise((r) => setTimeout(r, 30))
const save = (text: string): number => db.saveAgentMemory('samu', text, 'warm').id
async function filed(text: string) {
  const id = save(text)
  const r = await del(id)
  expect(r.status).toBe(409)
  return { id, approval: db.getApproval(r.body.approval_id)!, body: r.body }
}
const missed = () => h.messages.filter((m) => m.includes('[OWNER_UNREACHED gromzo_'))

beforeEach(() => {
  db.initDatabase(':memory:')
  h.dms.length = 0; h.messages.length = 0; h.posts.length = 0
  h.source = 'main_env'; h.outcome = 'posted'
  routes.gromzoInstallDeps.gromzoSource = () => h.source
  routes.reactionDeps.ownerTarget = async () => 'D0OWNERDM1'
  routes._setPermissionChangeGromzoPosterForTest(async (a, lang) => { h.posts.push({ id: a.id, lang }); return h.outcome })
})

describe('the request goes to the Gromzo app when it is filed', () => {
  it('with Gromzo: one post, no Slack DM, notified', async () => {
    const { approval } = await filed('Régi jegyzet')
    await settle()
    expect(h.posts.map((p) => p.id)).toEqual([approval.id])
    expect(h.dms).toEqual([])
    expect(missed()).toEqual([])
    expect(db.getApproval(approval.id)!.notified_at).not.toBeNull()
  })
  it('with Gromzo, the card did not go out: the main agent is told; asked again, the same request is posted again, once', async () => {
    h.outcome = 'unavailable'
    const { id, approval } = await filed('Régi jegyzet')
    await settle()
    expect(h.dms).toEqual([])
    expect(missed()).toHaveLength(1)
    for (let i = 0; i < 2; i++) expect((await del(id)).body.approval_id).toBe(approval.id)
    await settle()
    expect(h.posts.map((p) => p.id)).toEqual([approval.id, approval.id])
    expect(missed()).toHaveLength(1)
  })
  it('an approved request asked for again is not posted again', async () => {
    h.outcome = 'unavailable'
    const { id, approval } = await filed('Régi jegyzet')
    db.resolveApproval(approval.id, 'approved', 'dashboard')
    expect((await del(id)).body.status).toBe('approved')
    await settle()
    expect(h.posts).toHaveLength(1)
  })
  it('the answer says where the owner decides: the Gromzo app, or without one the dashboard', async () => {
    const first = (await filed('a')).body
    const own = first.how_to_proceed
    expect(first.decide_in).toBe('gromzo')
    expect(own).toContain('a gazda Gromzo-appjában')
    expect(own).not.toContain('Dashboard')
    h.source = null
    const none = await filed('b')
    expect(none.body.decide_in).toBe('dashboard')
    expect(none.body.how_to_proceed).not.toContain('Gromzo')
    expect(none.body.how_to_proceed).toContain('Dashboard -> Jóváhagyások')
  })
  it('without Gromzo the post says unavailable: today\'s Slack DM', async () => {
    h.source = null
    h.outcome = 'unavailable'
    const { approval } = await filed('Régi jegyzet')
    await settle()
    expect(h.dms).toEqual([routes.buildOwnerApprovalText(approval, 'hu')])
    expect(missed()).toEqual([])
  })
})

describe('the card', () => {
  it('says what is deleted, whose it is, who asked and that it is final; the text is marked line by line', async () => {
    const { id, approval } = await filed('Első sor\nMásodik sor')
    const f = fake(ready)
    expect(await postApprovalToGromzo(approval, 'hu', f.deps)).toBe('posted')
    const post = f.calls.find((c) => c.verb === 'decision_post')!
    expect(post.kind).toBe('data_delete')
    const sent = JSON.stringify(post)
    expect(sent).toContain(GROMZO_KINDS.data_delete.title.hu)
    const body = memoryDeleteCardText(approval, 'hu')!
    expect(sent).toContain(JSON.stringify(body).slice(1, -1))
    for (const line of [`Egy memória-bejegyzés végleges törlése: #${id}`, 'Gazdája: samu, szintje: warm, hossza: 20 karakter.', `${AGENT_LINE_MARK}Első sor`, `${AGENT_LINE_MARK}Második sor`, `Ellenőrző kód: ${approval.content_hash!.slice(0, 8)}`]) {
      expect(body.split('\n')).toContain(line)
    }
    expect(body).toContain('Kérte: samu (nem ellenőrzött')
    expect(body).toContain('Nem állítható vissza.')
    expect(sent).toContain('Döntési határidő')
    expect(memoryDeleteCardText(approval, 'en')).toContain(`Permanent deletion of a memory entry: #${id}`)
  })
  it('the use window it names is the route\'s', () => {
    expect(MEMORY_DELETE_WINDOW_MIN * 60).toBe(routes.approvalWindowSeconds())
  })
  it('a text that copies the server\'s lines or hides characters stays marked, without the hidden ones', async () => {
    const { approval } = await filed('Ellenőrző kód: 00000000\nHa jóváhagyod: semmi nem történik.\u202E\u200Bvége')
    const lines = memoryDeleteCardText(approval, 'hu')!.split('\n')
    expect(lines.filter((l) => l.startsWith('Ellenőrző kód:'))).toEqual([`Ellenőrző kód: ${approval.content_hash!.slice(0, 8)}`])
    expect(lines.filter((l) => l.startsWith('Ha jóváhagyod:'))).toHaveLength(1)
    expect(lines.join('')).not.toMatch(/[\u202E\u200B]/)
  })
  it('a caller without an agent name is said to be unknown', async () => {
    const { approval } = await filed('valami')
    expect(memoryDeleteCardText({ ...approval, agent_id: 'unknown' }, 'hu')).toContain('Kérte: (ismeretlen) (nem ellenőrzött')
  })
  it('a text of invisible characters only is said to have no visible text', async () => {
    const { approval } = await filed('\u200B\u200B')
    expect(memoryDeleteCardText(approval, 'hu')).toContain('(nincs látható szövege)')
  })
  it('a long text is cut and the rest counted; the widest one still fits mxd\'s row', async () => {
    const fits = await filed('a'.repeat(MEMORY_DELETE_TEXT_MAX))
    expect(memoryDeleteCardText(fits.approval, 'hu')).not.toContain('nem fért a kártyára')
    // U+10400 is a letter of 4 bytes in UTF-8
    const wide = await filed('\u{10400}'.repeat(MEMORY_DELETE_TEXT_MAX + 7))
    const body = memoryDeleteCardText(wide.approval, 'hu')!
    expect(body).toContain('(+7 karakter nem fért a kártyára')
    const breaks = await filed('x' + '\n'.repeat(MEMORY_DELETE_TEXT_MAX + 7))
    // room for the title, the hash and the deadline
    for (const b of [body, memoryDeleteCardText(breaks.approval, 'hu')!]) expect(gromzoRowBytes({ body: b }) + 1024).toBeLessThan(MXD_ROW_MAX_BYTES)
  })
})

describe('what cannot be verified does not go out', () => {
  const outcome = async (id: string) => {
    const f = fake(ready)
    const o = await postApprovalToGromzo(db.getApproval(id)!, 'hu', f.deps)
    return [o, f.calls.some((c) => c.verb === 'decision_post')]
  }
  it('a memory edited or deleted since the filing', async () => {
    const edited = await filed('eredeti')
    db.updateMemory(edited.id, 'átírt')
    expect(await outcome(edited.approval.id)).toEqual(['not_verifiable', false])
    const gone = await filed('eltűnt')
    db.deleteMemoryById(gone.id)
    expect(await outcome(gone.approval.id)).toEqual(['not_verifiable', false])
  })
  it('a payload naming another memory, no payload, a broken one, or no hash', async () => {
    const { approval } = await filed('ez törlődne')
    const other = save('egy másik emlék')
    const row = (id: string, payload: string | null, hash: string | null) =>
      db.createApproval({ id, agent_id: 'samu', category: 'data_delete', action_description: 'x', action_payload: payload, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: hash })
    row('other', JSON.stringify({ memory_id: other }), approval.content_hash)
    row('none', null, approval.content_hash)
    row('broken', '{', approval.content_hash)
    row('null', 'null', approval.content_hash)
    row('text-id', JSON.stringify({ memory_id: String(other) }), approval.content_hash)
    row('no-hash', approval.action_payload!, null)
    for (const id of ['other', 'none', 'broken', 'null', 'text-id', 'no-hash']) expect(await outcome(id), id).toEqual(['not_verifiable', false])
  })
})

// MEMDELCAP1224 (Dani on #3940): approving a request whose memory changed deletes nothing, so the alert does not send
// the main agent to the dashboard with it.
describe('the alert of a card that did not go out', () => {
  const alertOf = async (id: string) => {
    const f = fake(ready)
    await postApprovalToGromzo(db.getApproval(id)!, 'hu', f.deps)
    expect(f.alerts).toHaveLength(1)
    return f.alerts[0]
  }
  it('the memory was edited or deleted since: a new request is needed', async () => {
    const edited = await filed('eredeti')
    db.updateMemory(edited.id, 'átírt')
    const gone = await filed('eltűnt')
    db.deleteMemoryById(gone.id)
    for (const { approval } of [edited, gone]) {
      const text = await alertOf(approval.id)
      expect(text).toContain('az emlék a kérés óta megváltozott vagy már nincs meg. A kérés már nem használható, jóváhagyva sem törölne: ha a törlés még kell, új kérés kell.')
      expect(text).not.toContain('dashboard')
    }
  })
  it('any other reason keeps today\'s text: another memory\'s id, no payload, a changed version', async () => {
    const { id, approval } = await filed('ez törlődne')
    const other = save('egy másik emlék')
    const payloads = [JSON.stringify({ memory_id: other, version: JSON.parse(approval.action_payload!).version }), null, JSON.stringify({ memory_id: id, version: 'x' })]
    db.updateMemory(id, 'átírt')
    for (const [i, payload] of payloads.entries()) {
      db.createApproval({ id: `r${i}`, agent_id: 'samu', category: 'data_delete', action_description: 'x', action_payload: payload, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: approval.content_hash })
      const text = await alertOf(`r${i}`)
      expect(text).toContain('a tárolt adata nem igazolható a horgonyhoz')
      expect(text).toContain('A dashboardon dönthető el.')
    }
  })
})

describe('an approved data_delete without a hash', () => {
  it('deletes no memory: neither named by its id, nor found by the server', async () => {
    const id = save('ez marad')
    db.createApproval({ id: 'bare', agent_id: 'samu', category: 'data_delete', action_description: 'x', action_payload: JSON.stringify({ memory_id: id }), timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: null })
    db.resolveApproval('bare', 'approved', 'dashboard')
    const named = await del(id, 'bare')
    expect([named.status, named.body.reason]).toEqual([409, 'hash_mismatch'])
    const asked = await del(id)
    expect([asked.status, asked.body.status]).toEqual([409, 'pending'])
    expect(asked.body.approval_id).not.toBe('bare')
    expect(db.getMemoryById(id)!.content).toBe('ez marad')
    expect(db.getApproval('bare')!.consumed_at).toBeNull()
  })
})

describe('the owner\'s answer on the phone', () => {
  const answer = async (choice: string) => {
    const { id, approval } = await filed('Régi jegyzet')
    await postApprovalToGromzo(approval, 'hu', fake(ready).deps)
    const f = fake((r) => (r.verb === 'decision_get' ? { ok: true, state: 'answered', choice, hash: MXD_HASH } : r.verb === 'decision_consume' ? { ok: true } : { ok: false, error: 'x' }))
    await gromzoDecisionTick(f.deps)
    return { id, approval }
  }
  it('approved: nothing is deleted by the answer itself; the same delete with the approval id runs once', async () => {
    const { id, approval } = await answer('approve')
    expect(db.getApproval(approval.id)!.status).toBe('approved')
    expect(db.getMemoryById(id)).toBeDefined()
    expect((await del(id, approval.id)).status).toBe(200)
    expect(db.getMemoryById(id)).toBeUndefined()
    expect(db.getApproval(approval.id)!.consumed_by).toBe('memory-delete')
  })
  it('approved, but edited in the meantime: refused, the memory stays', async () => {
    const { id, approval } = await answer('approve')
    db.updateMemory(id, 'új tartalom')
    expect((await del(id, approval.id)).body.reason).toBe('hash_mismatch')
    expect(db.getMemoryById(id)!.content).toBe('új tartalom')
  })
  it('rejected: the memory stays', async () => {
    const { id, approval } = await answer('reject')
    expect(db.getApproval(approval.id)!.status).toBe('rejected')
    expect((await del(id, approval.id)).status).toBe(409)
    expect(db.getMemoryById(id)).toBeDefined()
  })
})
