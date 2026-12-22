// GSHAREDFOLDERGATE1219 (F2): POST /api/approvals checks a gate-shaped request (permission_change or calendar_invite
// with a payload that is not the Slack app scopes form) against the sharing gate's own render BEFORE it files a row, on
// an install that has Gromzo (Marveen 105560 D3). A refusal is the plan's error table, with the gate's recipe, and NO
// row; a request without a payload, the Slack scopes form, a chat-approved row and an install without Gromzo keep
// today's path. An open request of the same call is returned only when it is intact; otherwise it is closed as
// superseded (the system's close, no owner notice, Dani 47607 K4) and the new one is filed. The render is the seam here
// (Samu 105586 S5); the last describe files through the route with the REAL python renderer, approves the row and runs
// the real hook on the same call in a temp install root. SANDBOX: the DB is in memory (a temp file in the last
// describe), the owner's channel and the Gromzo post are recorders or fakes; nothing reaches mxd, Slack or Telegram.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ ownerTexts: [] as string[] }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: '', MAIN_AGENT_ID: 'marveen' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: false }),
  sendOwnerMessage: async (text: string) => { h.ownerTexts.push(text); return { sent: true } },
}))
vi.mock('../web/approval-telegram-bot.js', async (orig) => ({
  ...(await orig<typeof import('../web/approval-telegram-bot.js')>()),
  postAgentCreateToTelegramBot: async () => 'switch_off',
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))

const db = await import('../db.js')
const routes = await import('../web/routes/approvals.js')
const { postApprovalToGromzo, gromzoDecisionTick } = await import('../web/agent-create-gromzo.js')
const { _setGateRendererForTest } = await import('../web/gate-block-render.js')
const { GATE_BLOCK_START, GATE_BLOCK_END } = await import('../web/permission-change-spec.js')
const { scopeAddHash } = await import('../web/slack-app-scopes.js')
type GateRenderResult = import('../web/gate-block-render.js').GateRenderResult

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const OWNER = { kind: 'session', user: 'owner' }
async function call(body: unknown, auth: Record<string, unknown> = OWNER) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await routes.tryHandleApprovals({ req, res, path: '/api/approvals', method: 'POST', url: new URL('http://127.0.0.1:3420/api/approvals'), auth } as any)
  return out
}
const settle = () => new Promise((r) => setTimeout(r, 20))

// The seam: an answer in the gate's form ({op, input} only, a known op, a block naming the call and the anchor). A
// test may force the next answers' code (forced).
const CAL_OPS = ['cocal.create-event', 'calendar.create_event']
const PERM_OPS = ['gdrive.shareFile', 'gdrive.addPermission']
const sortedJson = (v: unknown): string => (v !== null && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${sortedJson((v as Record<string, unknown>)[k])}`).join(',')}}`
  : Array.isArray(v) ? `[${v.map(sortedJson).join(',')}]` : JSON.stringify(v))
function gateAnswer(payload: string): GateRenderResult {
  let p: unknown
  try { p = JSON.parse(payload) } catch { return { ok: false, code: 'bad_payload' } }
  if (p === null || typeof p !== 'object' || Object.keys(p).sort().join(',') !== 'input,op') return { ok: false, code: 'bad_payload' }
  const { op, input } = p as { op: string; input: Record<string, unknown> }
  const category = CAL_OPS.includes(op) ? 'calendar_invite' : PERM_OPS.includes(op) ? 'permission_change' : null
  if (!category) return { ok: false, code: 'unknown_op' }
  const canon = sortedJson({ op, input })
  const anchor = sha(canon)
  return { ok: true, category, anchor, canon, public: false, block: [GATE_BLOCK_START, `muvelet: ${op}`, `mezo: ${sortedJson(input)}`, `horgony: ${anchor}`, GATE_BLOCK_END].join('\n') }
}
let renders: string[] = []
let forced: GateRenderResult | null = null
const recipe = (op: string, input: Record<string, unknown>) => gateAnswer(JSON.stringify({ op, input })) as Extract<GateRenderResult, { ok: true }>

const INPUT = { fileId: '1AbC', emailAddress: 'konyvelo@example.com', role: 'reader', type: 'user' }
/** The body an agent files from the gate's recipe; [over] changes one field. */
function gateBody(over: Record<string, unknown> = {}, op = 'gdrive.addPermission', input: Record<string, unknown> = INPUT, category = 'permission_change') {
  const r = recipe(op, input)
  return { agent_id: 'samu', category, action_description: `Megosztás a könyvelővel.\n${r.block}`, action_payload: r.canon, content_hash: r.anchor, ...over }
}
const rows = () => db.listApprovals({ limit: 100 })
const posts: Array<[string, string]> = []
const savedSource = routes.gromzoInstallDeps.gromzoSource

beforeEach(() => {
  db.initDatabase(':memory:')
  h.ownerTexts.length = 0
  posts.length = 0
  renders = []
  forced = null
  _setGateRendererForTest(async (payload) => { renders.push(payload); return forced ?? gateAnswer(payload) })
  routes.gromzoInstallDeps.gromzoSource = () => 'main_env'
  routes._setPermissionChangeGromzoPosterForTest(async (a) => { posts.push([a.id, a.category]); return 'posted' })
  routes._setGromzoNoticeWaitMsForTest(null)
})
afterEach(() => {
  _setGateRendererForTest(null)
  routes.gromzoInstallDeps.gromzoSource = savedSource
  routes._setPermissionChangeGromzoPosterForTest(null)
})

describe('which request is gate-shaped', () => {
  it('permission_change and calendar_invite (trimmed) with a non-empty payload that is not the Slack scopes form', () => {
    const p = JSON.stringify({ op: 'gdrive.shareFile', input: {} })
    expect(routes.isGateShapedRequest('permission_change', p)).toBe(true)
    expect(routes.isGateShapedRequest(' calendar_invite ', p)).toBe(true)
    expect(routes.isGateShapedRequest('permission_change', '{not json')).toBe(true)
    expect(routes.isGateShapedRequest('permission_change', '[1]')).toBe(true)
    expect(routes.isGateShapedRequest('permission_change', JSON.stringify({ op: 'slack_app_scope_add', agent: 'samu', scopes: ['a'] }))).toBe(false)
    // the Slack form is permission_change's: filed as calendar_invite it is the gate's to refuse
    expect(routes.isGateShapedRequest('calendar_invite', JSON.stringify({ op: 'slack_app_scope_add' }))).toBe(true)
    for (const payload of [undefined, null, '', 42]) expect(routes.isGateShapedRequest('permission_change', payload)).toBe(false)
    for (const cat of ['email_send', 'Permission_change', 'agent_create']) expect(routes.isGateShapedRequest(cat, p), cat).toBe(false)
  })
})

describe('a gate-shaped request on an install with Gromzo', () => {
  it('verified: one row, filed as sent, and the Gromzo post carries the gate\'s block', async () => {
    const mxd: Array<Record<string, unknown>> = []
    routes._setPermissionChangeGromzoPosterForTest((a, lang, filed) => postApprovalToGromzo(a, lang, {
      call: async (r) => { mxd.push(r as Record<string, unknown>); return r.verb === 'decision_post' ? { ok: true, id: r.id, hash: 'd'.repeat(64) } : { ok: false, error: 'unknown_id' } },
      alert: () => {},
    }, filed))
    const body = gateBody()
    const r = await call(body)
    expect(r.status).toBe(201)
    expect(rows()).toHaveLength(1)
    expect(r.body).toMatchObject({ category: 'permission_change', action_payload: body.action_payload, content_hash: body.content_hash, status: 'pending' })
    await settle()
    const post = mxd.find((c) => c.verb === 'decision_post')!
    expect((post.fields as Record<string, string>).body).toContain(recipe('gdrive.addPermission', INPUT).block)
    // GGATEPOSTRETRY1220 (Samu 105620): one render in all: the post builds on the filing's own check
    expect(renders).toEqual([body.action_payload])
  })
  it('a renderer that fails after the filing does not keep the verified request\'s card off Gromzo (GGATEPOSTRETRY1220)', async () => {
    for (const code of ['busy', 'timeout', 'unavailable'] as const) {
      const mxd: Array<Record<string, unknown>> = []
      const alerts: string[] = []
      let n = 0
      _setGateRendererForTest(async (payload) => { renders.push(payload); return n++ === 0 ? gateAnswer(payload) : { ok: false, code } })
      routes._setPermissionChangeGromzoPosterForTest((a, lang, filed) => postApprovalToGromzo(a, lang, {
        call: async (r) => { mxd.push(r as Record<string, unknown>); return r.verb === 'decision_post' ? { ok: true, id: r.id, hash: 'd'.repeat(64) } : { ok: false, error: 'unknown_id' } },
        alert: (t) => { alerts.push(t) },
      }, filed))
      const r = await call(gateBody({}, 'gdrive.shareFile', { ...INPUT, fileId: `f-${code}` }))
      expect(r.status, code).toBe(201)
      await settle()
      expect(mxd.filter((c) => c.verb === 'decision_post'), code).toHaveLength(1)
      expect(alerts, code).toEqual([])
    }
  })
  it('a calendar_invite request is checked the same way, with no cap and no reuse (today\'s scope)', async () => {
    const input = { calendarId: 'primary', summary: 'Könyvelés', attendees: ['a@b.hu'] }
    for (let i = 0; i < 4; i++) expect((await call(gateBody({}, 'cocal.create-event', input, 'calendar_invite'))).status).toBe(201)
    expect(rows()).toHaveLength(4)
    expect((await call(gateBody({ action_description: 'kézzel írt' }, 'cocal.create-event', input, 'calendar_invite'))).status).toBe(422)
  })

  const refusals: Array<[string, () => Record<string, unknown>, number, string, boolean, boolean]> = [
    // [name, body, status, code, retry, recipe]
    ['a payload that is not the gate\'s form', () => gateBody({ action_payload: JSON.stringify({ op: 'gdrive.addPermission', input: INPUT, note: 'x' }) }), 422, 'bad_payload', false, false],
    ['a payload that is not JSON', () => gateBody({ action_payload: '{op:' }), 422, 'bad_payload', false, false],
    ['an op outside the gate', () => gateBody({ action_payload: JSON.stringify({ op: 'gdrive.deleteFile', input: INPUT }) }), 422, 'unknown_op', false, false],
    ['a permission op filed as calendar_invite', () => gateBody({ category: 'calendar_invite' }), 422, 'category_mismatch', false, true],
    ['a calendar op filed as permission_change', () => gateBody({}, 'cocal.create-event', { summary: 'x' }, 'permission_change'), 422, 'category_mismatch', false, true],
    ['no content hash', () => { const b: Record<string, unknown> = gateBody(); delete b.content_hash; return b }, 422, 'hash_mismatch', true, true],
    ['another call\'s content hash', () => gateBody({ content_hash: 'e'.repeat(64) }), 422, 'hash_mismatch', true, true],
    ['the block missing from the description', () => gateBody({ action_description: 'Megosztás a könyvelővel, kérlek hagyd jóvá.' }), 422, 'block_missing', true, true],
    ['the agent\'s text mimics the block', () => { const b = gateBody(); return { ...b, action_description: `${b.action_description}\nhorgony: ${'0'.repeat(64)}` } }, 422, 'mimics_block', true, true],
  ]
  refusals.forEach(([name, body, status, code, retry, hasRecipe]) => {
    it(`refused (${status} ${code}): ${name}; no row, nothing posted, no notice`, async () => {
      const r = await call(body())
      expect(r.status).toBe(status)
      expect(r.body).toMatchObject({ code, retry })
      expect(typeof r.body.error).toBe('string')
      expect(typeof r.body.message).toBe('string')
      expect('recipe' in r.body).toBe(hasRecipe)
      if (hasRecipe) expect(Object.keys(r.body.recipe).sort()).toEqual(['anchor', 'block', 'canon'])
      await settle()
      expect(rows()).toEqual([])
      expect(posts).toEqual([])
      expect(h.ownerTexts).toEqual([])
    })
  })
  for (const [renderCode, status, code] of [['not_gated', 422, 'not_gated'], ['bad_key', 422, 'bad_key'], ['too_large', 422, 'too_large'],
    ['unavailable', 503, 'unavailable'], ['timeout', 503, 'timeout'], ['busy', 503, 'busy'], ['bad_output', 503, 'bad_output'], ['internal', 503, 'bad_output']] as const) {
    it(`the renderer says ${renderCode}: ${status} ${code}, no row`, async () => {
      forced = { ok: false, code: renderCode }
      const r = await call(gateBody())
      expect(r.status).toBe(status)
      expect(r.body.code).toBe(code)
      expect(r.body.retry).toBe(status === 503)
      await settle()
      expect(rows()).toEqual([])
      expect(posts).toEqual([])
    })
  }
  it('a body past 256 KiB: 422 too_large before the render, no row; only for a gate-shaped request (Samu 105586 S3)', async () => {
    const big = 'x'.repeat(routes.GATE_REQUEST_MAX_BODY)
    const b = gateBody()
    const r = await call({ ...b, action_description: `${b.action_description}\n${big}` })
    expect(r.status).toBe(422)
    expect(r.body).toMatchObject({ code: 'too_large', retry: false })
    expect(renders).toEqual([])
    expect(rows()).toEqual([])
    // the same size elsewhere: today's limit
    expect((await call({ agent_id: 'samu', category: 'skill_patch', action_description: big })).status).toBe(201)
    expect((await call({ agent_id: 'samu', category: 'permission_change', action_description: big })).status).toBe(201)
    expect(renders).toEqual([])
  })
})

describe('today\'s path stays where the plan keeps it', () => {
  it('the Slack app scopes request (permission_change, its own anchor): 201, nothing rendered', async () => {
    const scopes = ['chat:write']
    const r = await call({ agent_id: 'samu', category: 'permission_change', action_description: 'Slack scope: chat:write', action_payload: JSON.stringify({ op: 'slack_app_scope_add', agent: 'samu', scopes }), content_hash: scopeAddHash('samu', scopes) })
    expect(r.status).toBe(201)
    expect(renders).toEqual([])
  })
  it('a request without a payload (Marveen 105560 D1(a)): 201, nothing rendered at filing', async () => {
    const r = await call({ agent_id: 'samu', category: 'permission_change', action_description: 'Kérlek, hagyd jóvá.', content_hash: 'a'.repeat(64) })
    expect(r.status).toBe(201)
    expect(renders).toEqual([])
  })
  it('an install without Gromzo (D3): even a bad block is filed as today, nothing rendered at filing, no 422', async () => {
    routes.gromzoInstallDeps.gromzoSource = () => null
    const r = await call(gateBody({ action_description: 'kézzel írt, blokk nélkül', content_hash: 'e'.repeat(64) }))
    expect(r.status).toBe(201)
    expect(renders).toEqual([])
  })
  it('a row born approved in the chat: today\'s path, nothing rendered, not posted', async () => {
    const r = await call(gateBody({ agent_id: 'marveen', action_description: 'kézzel írt', owner_approved_message_id: 4242 }))
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('approved')
    await settle()
    expect(renders).toEqual([])
    expect(posts).toEqual([])
  })
})

describe('the same call filed again, and the cap', () => {
  const superseded = () => db.getDb().prepare("SELECT id FROM approvals WHERE status = 'timeout' AND resolved_by = ?").all(routes.SUPERSEDED_GATE_BLOCK) as Array<{ id: string }>
  const decisionPush = (id: string) => (db.getDb().prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE content LIKE ?").get(`[APPROVAL_DECISION] id=${id} %`) as { n: number }).n
  const oldRow = (over: Partial<Parameters<typeof db.createApproval>[0]> = {}) => {
    const b = gateBody()
    return db.createApproval({ id: `old-${Math.random().toString(36).slice(2)}`, agent_id: 'samu', category: 'permission_change', action_description: 'régi blokk:\n[NAPTAR-KAPU OSSZEFOGLALO]\nmuvelet: gdrive.addPermission\n[/NAPTAR-KAPU OSSZEFOGLALO]', action_payload: b.action_payload as string, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: b.content_hash as string, ...over })
  }

  it('an intact open request of the same call: 200, the same row, nothing closed', async () => {
    const first = await call(gateBody())
    expect(first.status).toBe(201)
    const again = await call(gateBody({ action_description: `Más indoklás.\n${recipe('gdrive.addPermission', INPUT).block}` }))
    expect(again.status).toBe(200)
    expect(again.body.id).toBe(first.body.id)
    expect(rows()).toHaveLength(1)
    expect(superseded()).toEqual([])
  })
  for (const [name, over] of [['an older block', {}], ['a row filed before this check (no payload)', { action_payload: null }], ['another stored payload of the same hash', { action_payload: JSON.stringify({ input: INPUT, op: 'gdrive.addPermission' }) }]] as const) {
    it(`an open request of the same call with ${name}: closed as superseded (the system's, no owner notice, no decision push), a new row`, async () => {
      const old = oldRow(over as Partial<Parameters<typeof db.createApproval>[0]>)
      const r = await call(gateBody())
      expect(r.status).toBe(201)
      expect(r.body.id).not.toBe(old.id)
      const closed = db.getApproval(old.id)!
      expect([closed.status, closed.resolved_by]).toEqual(['timeout', 'superseded_gate_block'])
      await settle()
      expect(decisionPush(old.id)).toBe(0)
      // the owner hears of the new request only
      expect(h.ownerTexts).toHaveLength(1)
      expect(h.ownerTexts[0]).toContain(r.body.id)
      expect(h.ownerTexts[0]).not.toContain(old.id)
      expect(posts.map((p) => p[0])).toEqual([r.body.id])
    })
  }
  it('a FAILED filing never closes the old row', async () => {
    const old = oldRow()
    for (const body of [gateBody({ action_description: 'blokk nélkül' }), gateBody({ action_payload: '{op:' })]) {
      expect((await call(body)).status).toBe(422)
    }
    forced = { ok: false, code: 'timeout' }
    expect((await call(gateBody())).status).toBe(503)
    expect(db.getApproval(old.id)!.status).toBe('pending')
    expect(rows()).toHaveLength(1)
  })
  it('a requester at its cap: today\'s 429 without a render; the same call still reaches its own open row', async () => {
    for (const c of ['1', '2', '3']) db.createApproval({ id: `cap-${c}`, agent_id: 'samu', category: 'permission_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: c.repeat(64) })
    const r = await call(gateBody())
    expect(r.status).toBe(429)
    expect(renders).toEqual([])
    expect(rows()).toHaveLength(3)
  })
  it('a superseding filing at the cap: the old row is replaced one for one, not refused', async () => {
    for (const c of ['1', '2']) db.createApproval({ id: `cap-${c}`, agent_id: 'samu', category: 'permission_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: c.repeat(64) })
    const old = oldRow()
    const r = await call(gateBody())
    expect(r.status).toBe(201)
    expect(db.getApproval(old.id)!.status).toBe('timeout')
    expect(db.listApprovals({ status: 'pending', limit: 50 })).toHaveLength(3)
  })
  // GROMZOWITHDRAW1220 (Marveen 105560, Dani K5): the closed request's card is not withdrawn in this change. Pinned:
  // the owner sees two cards; an approval on the old one is read as an expired request's, nothing runs.
  it('the old request\'s card was already on Gromzo: two cards; the owner approving the old one decides nothing', async () => {
    const old = oldRow()
    db.recordApprovalGromzoPost(old.id, 'd'.repeat(64), old.content_hash!)
    const r = await call(gateBody())
    expect(r.status).toBe(201)
    await settle()
    expect(posts.map((p) => p[0])).toEqual([r.body.id])
    db.recordApprovalGromzoPost(r.body.id, 'f'.repeat(64), r.body.content_hash)
    const alerts: string[] = []
    const out = await gromzoDecisionTick({
      call: async (q) => (q.verb === 'decision_get' && q.id === old.id
        ? { ok: true, state: 'answered', choice: 'approve', note: '', hash: 'd'.repeat(64), consumed: false }
        : q.verb === 'decision_get' ? { ok: true, state: 'open', hash: 'f'.repeat(64) } : { ok: false, error: 'unexpected' }),
      alert: (t) => { alerts.push(t) },
    })
    expect(out).toEqual(expect.arrayContaining([{ approvalId: old.id, outcome: 'expired_approved' }, { approvalId: r.body.id, outcome: 'open' }]))
    expect(db.getApproval(old.id)!.status).toBe('timeout')
    expect(db.getApproval(r.body.id)!.status).toBe('pending')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain(old.id)
    // the alert names the replacement, not an expiry (Samu 105620 3)
    expect(alerts[0]).toContain('lecserélt kérés')
    expect(alerts[0]).not.toContain('lejárt')
  })
})

describe('end to end: the real python renderer, the owner\'s approval, the real hook', () => {
  let root = ''
  afterAll(() => { if (root.includes('gate-filing-e2e-')) rmSync(root, { recursive: true, force: true }) })
  it('filed from the refusal\'s recipe, approved, and the gate lets exactly this call through once', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-filing-e2e-')))
    mkdirSync(join(root, 'scripts', 'hooks'), { recursive: true })
    mkdirSync(join(root, 'store'), { recursive: true })
    const gate = join(root, 'scripts', 'hooks', 'calendar-invite-gate.py')
    copyFileSync(join(__dirname, '..', '..', 'scripts', 'hooks', 'calendar-invite-gate.py'), gate)
    db.initDatabase(join(root, 'store', 'claudeclaw.db'))
    _setGateRendererForTest(null)
    const input = { fileId: '1AbC', emailAddress: 'konyvelo@example.com', role: 'reader', type: 'user', sendNotificationEmail: false, emailMessage: 'Szia, Árvíztűrő!' }
    // the payload as the agent's payload file holds it (the CLI keeps its key order)
    const payload = JSON.stringify({ op: 'gdrive.addPermission', input })
    const first = await call({ agent_id: 'samu', category: 'permission_change', action_description: 'Megosztás a könyvelővel.', action_payload: payload })
    expect(first.status).toBe(422)
    expect(first.body.code).toBe('hash_mismatch')
    const { block, anchor } = first.body.recipe
    const second = await call({ agent_id: 'samu', category: 'permission_change', action_description: `Megosztás a könyvelővel.\n${block}`, action_payload: payload, content_hash: anchor })
    expect(second.status).toBe(201)
    expect(db.decideApproval({ approvalId: second.body.id, status: 'approved', evidence: { channel: 'test', mode: 'e2e' } }).outcome).toBe('decided')
    const hook = () => spawnSync('python3', ['-I', '-S', gate], { encoding: 'utf-8', input: JSON.stringify({ tool_name: 'mcp__google-drive__addPermission', tool_input: input, cwd: root }) })
    const allowed = hook()
    expect(allowed.stderr).toBe('')
    expect(allowed.status).toBe(0)
    expect(allowed.stdout).toContain(`jovahagyas ${second.body.id} felhasznalva`)
    expect(db.getApproval(second.body.id)!.consumed_at).not.toBeNull()
    // one-shot: the same call again is denied
    expect(hook().status).toBe(2)
  }, 30_000)
})
