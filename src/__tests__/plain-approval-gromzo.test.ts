// GROMZOPERMCHG1217 (slice 3): a request of a category without a card or a path of its own goes to the owner's Gromzo app
// as the plain card: the agent's own words, marked as unverified. The approval is bound to the server's own hash of the
// request, counted again by the decision core from the row. No card: the requester reads why.
// SANDBOX: the DB is in memory, the store dir is a temp dir; mxd is a fake call, the owner's notices and the main agent's
// queue are recorders.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ store: '', source: 'main_env' as string | null, dms: [] as string[], messages: [] as string[], posts: [] as string[] }))

vi.mock('../config.js', async (orig) => {
  const { mkdtempSync: mk } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  h.store = mk(`${tmpdir()}/plain-card-`)
  return { ...(await orig<typeof import('../config.js')>()), STORE_DIR: h.store, CHANNEL_PROVIDER: 'slack', TELEGRAM_BOT_TOKEN: '', MAIN_AGENT_ID: 'marveen' }
})
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async (text: string) => { h.dms.push(text); return { attempted: true, sent: true } },
  sendOwnerMessage: async () => ({ sent: true }),
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))
vi.mock('../db.js', async (orig) => ({
  ...(await orig<typeof import('../db.js')>()),
  createAgentMessage: (_from: string, _to: string, text: string) => { h.messages.push(text); return 0 as never },
}))

const db = await import('../db.js')
const routes = await import('../web/routes/approvals.js')
const { GROMZO_KINDS, MXD_ROW_MAX_BYTES, gromzoDecisionTick, gromzoKindOf, gromzoRowBytes, plainCardRefusal, postApprovalToGromzo } = await import('../web/agent-create-gromzo.js')
const spec = await import('../web/plain-approval-spec.js')
const { autonomyConfigPath, categoryStanding } = await import('../web/autonomy-level.js')
const { AGENT_LINE_MARK } = await import('../web/permission-change-spec.js')

const SHARED = { kind: 'token', agent: 'samu' }
const OWNER = { kind: 'session', user: 'owner' }
const MXD_HASH = 'd'.repeat(64)
const now = () => Math.floor(Date.now() / 1000)
const rules = (categories: unknown) => writeFileSync(autonomyConfigPath(), JSON.stringify({ version: 1, categories }))
const RULES = [{ key: 'deploy_retry', level: 2 }, { key: 'skill_patch', level: 3 }, { key: 'publish_content', level: 1 }]

async function file(body: Record<string, unknown> = {}, auth: Record<string, unknown> = SHARED) {
  const req = Readable.from([Buffer.from(JSON.stringify({ agent_id: 'samu', category: 'deploy_retry', action_description: 'Újraindítom a tesztgépet.', ...body }))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  await routes.tryHandleApprovals({ req, res, path: '/api/approvals', method: 'POST', url: new URL('http://127.0.0.1:3420/api/approvals'), auth } as any)
  return out
}
const settle = () => new Promise((r) => setTimeout(r, 20))
const row = (id: string) => db.getApproval(id)!

type Call = Record<string, any>
/** An mxd that takes every post and answers every decision as the owner's [choice]. */
function mxd(choice: 'approve' | 'reject' | null = 'approve') {
  const calls: Call[] = []
  const alerts: string[] = []
  const call = async (r: Call): Promise<Record<string, unknown>> => {
    calls.push(r)
    if (r.verb === 'decision_post') return { ok: true, id: r.id, hash: MXD_HASH }
    if (r.verb === 'decision_consume') return { ok: true }
    if (r.verb === 'decision_get' && !String(r.id).startsWith('probe-')) return { ok: true, state: choice ? 'answered' : 'open', hash: MXD_HASH, ...(choice ? { choice } : {}) }
    return { ok: false, error: 'unknown_id' }
  }
  return { calls, alerts, deps: { call, alert: (t: string) => { alerts.push(t) } } as any }
}
const sent = (m: ReturnType<typeof mxd>) => m.calls.find((c) => c.verb === 'decision_post')!
/** Files a request and puts its card out through the real post. */
async function onTheApp(m: ReturnType<typeof mxd>, body: Record<string, unknown> = {}) {
  routes._setPermissionChangeGromzoPosterForTest((a, lang) => postApprovalToGromzo(a, lang, m.deps))
  const r = await file(body)
  await settle()
  expect(db.getApprovalGromzoPost(r.body.id)?.state).toBe('pending')
  return row(r.body.id)
}

beforeEach(() => {
  db.initDatabase(':memory:')
  rules(RULES)
  h.source = 'main_env'
  h.dms.length = 0; h.messages.length = 0; h.posts.length = 0
  routes.gromzoInstallDeps.gromzoSource = () => h.source
  routes.reactionDeps.ownerTarget = async () => 'D0OWNERDM1'
  routes.reactionDeps.lang = () => 'hu'
  // a poster that puts the card out, as the real one records it
  routes._setPermissionChangeGromzoPosterForTest(async (a) => { h.posts.push(a.id); db.recordApprovalGromzoPost(a.id, MXD_HASH, db.plainCardHash(a)); return 'posted' })
})
afterAll(() => { rmSync(h.store, { recursive: true, force: true }) })

describe('which categories get the plain card', () => {
  it('none that has a card, a path or a planned card of its own, whichever list names it', () => {
    const own = [...Object.keys(GROMZO_KINDS), ...db.OWN_CARD_CATEGORIES, ...db.SERVER_CONSUMED_CATEGORIES, ...db.STANDING_DECISION_CATEGORIES,
      ...db.HASH_BOUND_APPROVAL_CATEGORIES, ...db.GROMZO_ONLY_APPROVAL_CATEGORIES,
      'data_delete', 'email_standing_recipient', 'credential_alias', 'external_message', 'second_review', 'update_rebase']
    expect(own.filter((c) => db.isPlainCardCategory(c))).toEqual([])
    expect(Object.keys(GROMZO_KINDS).sort()).toEqual([...db.OWN_CARD_CATEGORIES].sort())
    for (const c of Object.keys(GROMZO_KINDS)) expect(gromzoKindOf(c)).toBe(GROMZO_KINDS[c])
  })
  it('only a category key: free text never stands on the card as a category', () => {
    for (const c of ['', 'Deploy', 'deploy retry', 'fizetés', '_x', 'a\nb', '__proto__', 'x'.repeat(65)]) expect([c, db.isPlainCardCategory(c), gromzoKindOf(c)]).toEqual([c, false, undefined])
    for (const c of ['deploy_retry', 'constructor', 'agent_x']) expect(gromzoKindOf(c)?.kind).toBe(spec.PLAIN_REQUEST_KIND)
  })
  it('a category of its own: filed as before, no plain card and the general note', async () => {
    for (const category of ['external_message', 'update_rebase', 'email_standing_recipient', 'credential_alias', 'Deploy']) {
      expect((await file({ category })).body).toMatchObject({ gromzo_card: 'not_supported', gromzo_note: routes.NO_GROMZO_CARD_NOTE })
    }
    expect(h.posts).toEqual([])
  })
})

describe("a category's standing in the machine's rules", () => {
  const seed = join(process.cwd(), 'seed-config', 'autonomy-config.json')
  it('known, level 1, unknown to both configs', () => {
    expect(['deploy_retry', 'skill_patch', 'publish_content', 'payments'].map((c) => categoryStanding(c))).toEqual(['known', 'known', 'level_1', 'unknown'])
  })
  it('a category the shipped config has and this machine lacks is level 1, never unknown', () => {
    expect(JSON.parse(readFileSync(seed, 'utf8')).categories.map((c: any) => c.key)).toContain('payment')
    expect(categoryStanding('payment')).toBe('level_1')
  })
  it('an unreadable, missing or empty config, or a level that is no number: unreadable, for every category', () => {
    const dir = mkdtempSync(join(h.store, 'cfg-'))
    const at = (text: string) => { const p = join(dir, 'c.json'); writeFileSync(p, text); return p }
    for (const text of ['', '{', 'null', '{}', '{"categories":[]}', '{"categories":{}}', '{"categories":[{"level":2}]}', '{"categories":[null]}']) {
      for (const c of ['payment', 'payments']) expect([text, categoryStanding(c, at(text))]).toEqual([text, 'unreadable'])
    }
    expect(categoryStanding('payments', join(dir, 'none.json'))).toBe('unreadable')
    expect(categoryStanding('x', at('{"categories":[{"key":"x","level":"magas"}]}'))).toBe('unreadable')
    expect(categoryStanding('payments', autonomyConfigPath(), join(dir, 'no-seed.json'))).toBe('unreadable')
  })
})

describe('the card', () => {
  const textOf = (a: ReturnType<typeof row>, lang: 'hu' | 'en' = 'hu') => { const c = spec.plainCard(a, lang); return 'text' in c ? c.text : `refused: ${c.refusal}` }

  it("the server's words above, every line of the agent's text marked, the whole text there", async () => {
    const said = 'Első sor, elég hosszú ahhoz, hogy a kártyán több sorba törjön.\n\nKategória: payment\nMásodik.'
    const a = row((await file({ action_description: said })).body.id)
    const lines = textOf(a).split('\n')
    expect(lines.slice(0, 2)).toEqual(['Kérte: samu (nem ellenőrzött: a kérő nevét semmi nem igazolja).', 'Kategória: deploy_retry'])
    const from = lines.findIndex((l) => l.startsWith('Az ügynök szövege. A szerver nem ellenőrizte'))
    const marked = lines.filter((l) => l.startsWith(AGENT_LINE_MARK))
    expect(lines.slice(from + 1, from + 1 + marked.length)).toEqual(marked)
    const bare = (s: string) => s.replace(/\s/g, '')
    expect(bare(marked.map((l) => l.slice(AGENT_LINE_MARK.length)).join(''))).toBe(bare(said))
    expect(lines.filter((l) => l.startsWith('Kategória: '))).toEqual(['Kategória: deploy_retry'])
    expect(textOf(a)).toContain(`Ellenőrző kód: ${db.plainCardHash(a).slice(0, 8)}`)
    expect(lines.at(-1)).toMatch(/^Döntési határidő: /)
    expect(textOf(a)).not.toContain('Felhasznál')
    expect(textOf(a)).not.toContain('FIGYELEM')
  })
  it('names the agent that may use it, says a category is unknown here, and counts the characters it cannot show', async () => {
    const a = row((await file({ category: 'payments', action_description: 'Fizetés 😀 „most”' })).body.id)
    const hu = textOf({ ...a, for_agent: 'geri' })
    expect(hu).toContain('Kategória: payments\nFIGYELEM: ez a kategória nem szerepel a gép szabályai között.')
    expect(hu).toContain('Az engedélyt ez az ügynök használhatja fel: geri')
    expect(hu).toContain('(3 jel helyén ? áll')
    // an amount in euros reads "500 ?" on the card: the line names the euro sign
    const euro = { ...a, action_description: 'Átutalok 500 €' }
    expect(textOf(euro)).toContain(`${AGENT_LINE_MARK}Átutalok 500 ?\n(1 jel helyén ? áll, mert a kártya nem tudja megmutatni, például hangulatjel, idézőjel vagy euró-jel)`)
    expect(textOf(euro, 'en')).toContain('a euro sign)')
    const en = textOf({ ...a, for_agent: 'geri' }, 'en')
    for (const s of ['Requested by: samu', "WARNING: this category is not among this machine's rules.", 'may use the approval: geri', '(3 characters are shown as ?', 'Check code: ', 'Decide by: ']) expect(en).toContain(s)
  })
  it("the post: the fixed kind and title, the card's text and the server's hash; the owner's notice is the card", async () => {
    const m = mxd()
    const a = await onTheApp(m, { content_hash: 'b'.repeat(64) })
    const post = sent(m)
    expect(post).toMatchObject({ id: a.id, row: 'approval', kind: 'plain_request', fields: { title: 'Egy ügynök kérése', spec_hash: db.plainCardHash(a) } })
    expect(post.fields.body).toBe(textOf(a))
    expect(JSON.stringify(post)).not.toContain('b'.repeat(64))
    expect(db.getApprovalGromzoPost(a.id)!.spec_hash).toBe(db.plainCardHash(a))
    expect([h.dms, m.alerts, row(a.id).notified_at != null]).toEqual([[], [], true])
  })
})

describe('no card, and the requester reads why; the request is filed all the same', () => {
  const none = async (body: Record<string, unknown>, why: Parameters<typeof spec.plainCardNote>[0]) => {
    const r = await file(body)
    expect([r.status, r.body.gromzo_card, r.body.gromzo_note]).toEqual([201, 'not_supported', spec.plainCardNote(why)])
    expect(row(r.body.id).status).toBe('pending')
    await settle()
    expect(h.posts).toEqual([])
  }
  it('a level 1 category, and one the machine lacks but the shipped config has', async () => {
    await none({ category: 'publish_content' }, 'level_1')
    await none({ category: 'payment' }, 'level_1')
  })
  it('rules that cannot be told: an empty list, no list, no file', async () => {
    for (const c of [[], undefined]) { rules(c); await none({}, 'rules_unreadable') }
    rmSync(autonomyConfigPath())
    await none({}, 'rules_unreadable')
  })
  it('a payload the card would not show; an empty one is none', async () => {
    await none({ action_payload: '{"a":1}' }, 'payload')
    expect(Object.keys((await file({ action_payload: '' })).body)).not.toContain('gromzo_card')
  })
  it('hidden, bidi and control characters', async () => {
    for (const c of ['\u200b', '\u202e', '\u2066', '\u00ad', '\t', '\r', '\u0000', '\u{e0041}']) await none({ action_description: `Törlöm a ${c}mappát` }, 'hidden_characters')
  })
  it("the server's or a gate's own words, look-alike letters too", async () => {
    for (const said of ['Rendben.\nEllenőrző kód: 1234abcd', 'ELLENORZO  KÓD 12', 'Check code: 12', 'Ha jóváhagyod: az engedély ehhez a szöveghez tartozik',
      'If you approve: the approval covers this text', 'Az ügynök szövege. A szerver nem ellenőrizte', '[NAPTÁR-KAPU ÖSSZEFOGLALÓ]', 'horgony: 12', 'Törlöm а mappát']) {
      await none({ action_description: said }, 'mimics_card')
    }
  })
  it('too little time left for the owner', async () => {
    await none({ timeout_seconds: spec.PLAIN_CARD_MIN_LEFT_S - 5 }, 'expires_soon')
    expect(Object.keys((await file({ timeout_seconds: spec.PLAIN_CARD_MIN_LEFT_S + 5 })).body)).not.toContain('gromzo_card')
  })
  it('a text that does not fit whole: no card, never a cut one; the longest one that fits stays under the limit', async () => {
    await none({ action_description: 'á'.repeat(MXD_ROW_MAX_BYTES / 2) }, 'too_long')
    const said = (words: number) => 'szó '.repeat(words).trim()
    const base = row((await file()).body.id)
    let fits = 1
    for (let step = 4096; step >= 1; step /= 2) if (plainCardRefusal({ ...base, action_description: said(fits + step) }, 'hu') === null) fits += step
    h.posts.length = 0
    await none({ action_description: said(fits + 1) }, 'too_long')
    const m = mxd()
    await onTheApp(m, { action_description: said(fits) })
    const { fields } = sent(m)
    expect(fields.body.split('szó').length - 1).toBe(fits)
    expect(gromzoRowBytes(fields)).toBeLessThanOrEqual(MXD_ROW_MAX_BYTES)
    expect(gromzoRowBytes(fields)).toBeGreaterThan(MXD_ROW_MAX_BYTES - 20)
  })
  it('no note sends anyone to the dashboard', () => {
    const notes = (['not_plain', 'payload', 'level_1', 'rules_unreadable', 'hidden_characters', 'mimics_card', 'expires_soon', 'too_long'] as const).map(spec.plainCardNote)
    for (const n of [...notes, spec.plainCapNote({ own: 3, all: 3 })!, spec.plainCapNote({ own: 0, all: 20 })!]) {
      expect(n).toContain('NEM jelenik meg')
      expect(n).not.toMatch(/dashboard/i)
    }
  })
})

describe('today’s path stays where the plain card does not apply', () => {
  it('without Gromzo: no post, no added field, the usual notice', async () => {
    h.source = null
    const r = await file()
    await settle()
    expect([r.status, h.posts, h.dms.length, Object.keys(r.body).includes('gromzo_card')]).toEqual([201, [], 1, false])
  })
  it('a request already approved in the chat is not asked again', async () => {
    const r = await file({ agent_id: 'marveen', owner_approved_message_id: 42 }, OWNER)
    await settle()
    expect([r.body.status, h.posts, Object.keys(r.body).includes('gromzo_card')]).toEqual(['approved', [], false])
  })
})

describe('the cap', () => {
  const card = async (body: Record<string, unknown> = {}) => { const r = await file(body); await settle(); return r.body }

  it('three per requester: the fourth is filed without a card, with the count, the cap and what to do', async () => {
    for (let i = 0; i < 3; i++) expect(Object.keys(await card())).not.toContain('gromzo_card')
    const fourth = await card()
    expect(row(fourth.id).status).toBe('pending')
    for (const s of ['már 3 kérésed', 'kérőnként 3', 'később sem megy ki magától', 'add be újra', 'a fő ügynök kérdezze meg a gazdát']) expect(fourth.gromzo_note).toContain(s)
    expect(Object.keys(await card({ agent_id: 'geri' }))).not.toContain('gromzo_card')
    expect(h.posts).toHaveLength(4)
  })
  it('twenty in all', async () => {
    for (let i = 0; i < 20; i++) expect(Object.keys(await card({ agent_id: `a${i}` }))).not.toContain('gromzo_card')
    expect((await card({ agent_id: 'b' })).gromzo_note).toContain('már 20 ilyen kártya vár ott (a korlát összesen 20)')
  })
  it('requests filed at once cannot pass it: a card still being posted counts', async () => {
    // as the real post: the card's row is written only when mxd has answered, after every filing here was counted
    let answer!: () => void
    const mxdAnswers = new Promise<void>((r) => { answer = r })
    routes._setPermissionChangeGromzoPosterForTest(async (a) => { h.posts.push(a.id); await mxdAnswers; db.recordApprovalGromzoPost(a.id, MXD_HASH, db.plainCardHash(a)); return 'posted' })
    const all = await Promise.all(Array.from({ length: 6 }, () => file()))
    expect(all.filter((r) => r.body.gromzo_card === undefined)).toHaveLength(3)
    expect(spec.openPlainCards('samu')).toEqual({ own: 3, all: 3 })
    answer()
    await settle()
    expect(h.posts).toHaveLength(3)
    expect(spec.openPlainCards('samu')).toEqual({ own: 3, all: 3 })
  })
  it('a request its requester timed out keeps its place, the card is still there; an answered card or one past its time frees it', async () => {
    const ids = [(await card()).id, (await card()).id, (await card()).id]
    db.resolveApproval(ids[0], 'timeout', 'samu')
    expect(await card()).toHaveProperty('gromzo_card')
    expect(db.moveApprovalGromzoPost(ids[0], 'pending', 'done')).toBe(true)
    expect(await card()).not.toHaveProperty('gromzo_card')
    expect(spec.openPlainCards('samu')).toEqual({ own: 3, all: 3 })
    expect(spec.openPlainCards('samu', row(ids[1]).timeout_at! + 1)).toEqual({ own: 0, all: 0 })
  })
  it('a card that did not go out holds no place; another kind of card is not counted', async () => {
    routes._setPermissionChangeGromzoPosterForTest(async () => 'unavailable')
    for (let i = 0; i < 4; i++) expect(await card()).not.toHaveProperty('gromzo_card')
    const other = db.createApproval({ id: 'e1', agent_id: 'samu', category: 'email_send', action_description: 'x', action_payload: null, timeout_at: now() + 900, content_hash: 'a'.repeat(64) })
    db.recordApprovalGromzoPost(other.id, MXD_HASH, 'a'.repeat(64))
    expect(spec.openPlainCards('samu')).toEqual({ own: 0, all: 0 })
  })
})

describe('the decision', () => {
  const gromzo = { channel: 'gromzo', mode: 'decision' }

  it("approved on the phone: decided; the requester's own hash is untouched, and its use takes exactly that", async () => {
    const m = mxd()
    const a = await onTheApp(m, { content_hash: 'b'.repeat(64) })
    expect(await gromzoDecisionTick(m.deps)).toEqual([{ approvalId: a.id, outcome: 'approved' }])
    expect(row(a.id)).toMatchObject({ status: 'approved', resolved_by: 'gromzo_decision', content_hash: 'b'.repeat(64) })
    const use = { id: a.id, category: 'deploy_retry', consumer: 'samu', windowSeconds: 1800 }
    expect(db.consumeCategoryApproval({ ...use, contentHash: db.plainCardHash(a) })).toMatchObject({ ok: false, reason: 'hash_mismatch' })
    expect(db.consumeCategoryApproval({ ...use, contentHash: 'b'.repeat(64) }).ok).toBe(true)
    expect(m.alerts).toEqual([])
  })
  it('a request without a hash is approved the same way', async () => {
    const m = mxd()
    const a = await onTheApp(m)
    expect(a.content_hash).toBeNull()
    await gromzoDecisionTick(m.deps)
    expect(row(a.id)).toMatchObject({ status: 'approved', content_hash: null })
  })
  it('refused on the phone: rejected, no hash needed', async () => {
    const m = mxd('reject')
    const a = await onTheApp(m)
    await gromzoDecisionTick(m.deps)
    expect(row(a.id).status).toBe('rejected')
  })
  for (const [field, value] of [['action_description', 'Mást csinálok.'], ['for_agent', 'geri'], ['action_payload', '{}'], ['content_hash', 'c'.repeat(64)], ['agent_id', 'geri']] as const) {
    it(`${field} changed after the card went out: content_changed, nothing approved, the main agent told`, async () => {
      const m = mxd()
      const a = await onTheApp(m)
      db.getDb().prepare(`UPDATE approvals SET ${field} = ? WHERE id = ?`).run(value, a.id)
      expect(await gromzoDecisionTick(m.deps)).toEqual([{ approvalId: a.id, outcome: 'commit_content_changed' }])
      expect(row(a.id).status).toBe('pending')
      expect(m.alerts).toHaveLength(1)
    })
  }
  it('two requests with the same text are two decisions', async () => {
    const m = mxd()
    const [a, b] = [await onTheApp(m), await onTheApp(m)]
    expect(db.plainCardHash(a)).not.toBe(db.plainCardHash(b))
    db.moveApprovalGromzoPost(b.id, 'pending', 'consuming')
    expect(db.decideApproval({ approvalId: b.id, status: 'approved', evidence: gromzo, expectedContentHash: db.plainCardHash(a) }).outcome).toBe('channel_refused')
    await gromzoDecisionTick(m.deps)
    expect([row(a.id).status, row(b.id).status]).toEqual(['approved', 'pending'])
  })
  it('the hash tells a null from an empty text', async () => {
    const a = await onTheApp(mxd())
    expect(db.plainCardHash({ ...a, action_payload: '' })).not.toBe(db.plainCardHash({ ...a, action_payload: null }))
  })
  it('the Gromzo branch needs the posted row in "consuming" and its own hash', async () => {
    const a = await onTheApp(mxd())
    const decide = (hash?: string) => db.decideApproval({ approvalId: a.id, status: 'approved', evidence: gromzo, expectedContentHash: hash }).outcome
    expect(decide(db.plainCardHash(a))).toBe('channel_refused')
    db.moveApprovalGromzoPost(a.id, 'pending', 'consuming')
    expect([decide(undefined), decide('e'.repeat(64)), decide(null as never)]).toEqual(['channel_refused', 'channel_refused', 'channel_refused'])
    expect(decide(db.plainCardHash(a))).toBe('decided')
  })
  it('an expired request is not approved', async () => {
    const a = await onTheApp(mxd())
    db.moveApprovalGromzoPost(a.id, 'pending', 'consuming')
    db.getDb().prepare('UPDATE approvals SET timeout_at = ? WHERE id = ?').run(now() - 1, a.id)
    expect(db.decideApproval({ approvalId: a.id, status: 'approved', evidence: gromzo, expectedContentHash: db.plainCardHash(a) }).outcome).toBe('expired')
  })
  it('another channel never reaches the branch: it compares the content_hash, as before', async () => {
    const a = await onTheApp(mxd(), { content_hash: 'b'.repeat(64) })
    db.moveApprovalGromzoPost(a.id, 'pending', 'consuming')
    for (const channel of ['slack', 'teams', 'telegram']) {
      expect(db.decideApproval({ approvalId: a.id, status: 'approved', evidence: { channel, mode: 'card' }, expectedContentHash: db.plainCardHash(a) }).outcome).toBe('content_changed')
    }
    expect(db.decideApproval({ approvalId: a.id, status: 'approved', evidence: { channel: 'slack', mode: 'reply' }, expectedContentHash: 'b'.repeat(64) }).outcome).toBe('decided')
  })
  it('a hash-bound category without a hash is still never approved, on Gromzo either', () => {
    for (const category of db.HASH_BOUND_APPROVAL_CATEGORIES) {
      const a = db.createApproval({ id: `hb-${category}`, agent_id: 'samu', category, action_description: 'x', action_payload: null, timeout_at: now() + 900, content_hash: null })
      db.recordApprovalGromzoPost(a.id, MXD_HASH, db.plainCardHash(a))
      db.moveApprovalGromzoPost(a.id, 'pending', 'consuming')
      for (const hash of [undefined, db.plainCardHash(a)]) expect(db.decideApproval({ approvalId: a.id, status: 'approved', evidence: gromzo, expectedContentHash: hash }).outcome).toBe('content_changed')
    }
  })
})
