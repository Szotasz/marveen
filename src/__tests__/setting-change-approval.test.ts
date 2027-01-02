// GSETTINGGROMZO1220: the owner's work folder (OWNER_DRIVE_FOLDER) set or cleared on a Gromzo approval card, and written
// by the server. Covered: the filing (the main agent only, one key, a folder ID or '', Gromzo required, one open
// proposal per key), the Gromzo-only rule on EVERY path that can approve (dashboard, a forged Gromzo resolver, Slack,
// Telegram, Teams, a delegated approver, the plain status write), the consumer (applied, cleared, once, the F1 content
// check, unreadable file, a value changed since the filing, a failed write, a failed audit row, the 24-hour window from
// the approval), the start-up sweep, the owner's card, and the folder-ID pattern's parity with the gate and the helper.
// SANDBOX: the store is a tmp dir (STORE_DIR is mocked before settings-store loads), the DB is in memory, every message
// to the main agent is recorded, the owner's channels are recorders, the Gromzo post is a seam.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'setting-change-'))
const STORE = join(SANDBOX, 'store')
const h = vi.hoisted(() => ({
  messages: [] as Array<{ from: string; to: string; text: string }>, slack: [] as string[], owner: [] as string[], posts: [] as string[],
  postOutcome: 'posted' as string, env: {} as Record<string, string>, agents: [] as string[], remote: [] as string[],
  tasks: [] as unknown[], gromzoReady: true,
}))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE, CHANNEL_PROVIDER: 'slack', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../env.js', async (orig) => ({
  ...(await orig<typeof import('../env.js')>()),
  readEnvFile: (keys?: string[]) => (keys ? Object.fromEntries(keys.filter((k) => k in h.env).map((k) => [k, h.env[k]])) : { ...h.env }),
}))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async (text: string) => { h.slack.push(text); return { attempted: true, sent: true } },
  sendOwnerMessage: async (text: string) => { h.owner.push(text); return { sent: true } },
}))
vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return { ...real, createAgentMessage: (from: string, to: string, text: string) => { h.messages.push({ from, to, text }); return 0 as never } }
})
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  isKnownAgent: (name: string) => name === 'marveen' || name === 'samu',
  listAgentNames: () => h.agents,
  readAgentRemoteHost: (name: string) => (h.remote.includes(name) ? 'masik-gep' : null),
}))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-create-gromzo.js')>()),
  postApprovalToGromzo: async (a: { id: string }) => { h.posts.push(a.id); return h.postOutcome },
}))

// the install's own task files and its mxd are never read
vi.mock('../web/scheduled-tasks-io.js', async (orig) => ({ ...(await orig<typeof import('../web/scheduled-tasks-io.js')>()), listScheduledTasks: () => h.tasks }))
vi.mock('../web/main-gromzo-launch.js', async (orig) => ({ ...(await orig<typeof import('../web/main-gromzo-launch.js')>()), mainGromzoPrimaryReady: () => h.gromzoReady }))

const db = await import('../db.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const store = await import('../settings-store.js')
const routes = await import('../web/routes/approvals.js')
const { agentScopeDenial } = await import('../web/auth-gate.js')
const { canonicalJson } = await import('../web/agent-create-spec.js')
const { DRIVE_FOLDER_ID_RX, SETTINGS_REGISTRY, validateSettingValue } = await import('../config-registry.js')
const { reactionRoute, REPLY_EXCLUDED_CATEGORIES } = await import('../web/approval-slack-route.js')
const { DELEGABLE_APPROVAL_CATEGORIES } = await import('../web/approver-access.js')
const realGromzo = await vi.importActual<typeof import('../web/agent-create-gromzo.js')>('../web/agent-create-gromzo.js')
const { decisionDeadline } = await import('../web/approval-texts.js')
const sc = await import('../web/setting-change-approval.js')
const { renderSettingChange, settingChangeTitle, verifiedSettingChange, settingChangeSpecProblem, driveFolderUrl } = await import('../web/setting-change-spec.js')
sc.registerSettingChangeConsumer()

afterAll(() => { try { chmodSync(STORE, 0o755) } catch { /* gone */ } rmSync(SANDBOX, { recursive: true, force: true }) })

const KEY = 'OWNER_DRIVE_FOLDER' as const
const AGENTS = ['samu', 'orsi', 'qwen', 'Tavoli']
const A = '1AaaaFolder_-00001'
const B = '1BbbbFolder_-00002'
const MXD_HASH = 'd'.repeat(64)
const MAIN = { kind: 'token', agent: 'marveen' }
const SUB = { kind: 'token', agent: 'samu', tokenAgent: 'samu' }
const OWNER = { kind: 'session', user: 'owner' }
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const OVERRIDES = join(STORE, 'config-overrides.json')

async function call(method: string, path: string, body: unknown, auth: Record<string, unknown> = MAIN) {
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await routes.tryHandleApprovals({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
const propose = (value: string, extra: Record<string, unknown> = {}, auth: Record<string, unknown> = MAIN) =>
  call('POST', '/api/setting-proposals', { key: KEY, value, requested_by: 'marveen', ...extra }, auth)
const file = (value: string, gromzo: string | null = 'main_env') => sc.fileSettingChange('marveen', { key: KEY, value }, gromzo, 'hu', async () => 'posted')
const specRow = (id: string) => db.getDb().prepare('SELECT * FROM setting_change_specs WHERE approval_id = ?').get(id) as Record<string, any>
const overrides = (): Record<string, unknown> => (existsSync(OVERRIDES) ? JSON.parse(readFileSync(OVERRIDES, 'utf-8')) : {})
const toMain = () => h.messages.filter((m) => m.from === 'system' && m.to === MAIN_AGENT_ID).map((m) => m.text)
/** What the Gromzo watcher does after mxd answered "approve" on the row it posted (agent-create-gromzo.ts gromzoDecisionTick). */
function gromzoApprove(id: string) {
  const a = db.getApproval(id)!
  db.recordApprovalGromzoPost(id, MXD_HASH, a.content_hash!)
  db.moveApprovalGromzoPost(id, 'pending', 'consuming')
  return db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: a.content_hash! })
}
function filed(value: string): string {
  const r = file(value)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.approvalId as string
}

beforeEach(() => {
  db.initDatabase(':memory:')
  try { chmodSync(STORE, 0o755) } catch { /* not there yet */ }
  rmSync(STORE, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  store.reloadOverridesForTest()
  h.messages.length = 0; h.slack.length = 0; h.owner.length = 0; h.posts.length = 0
  h.tasks = []; h.gromzoReady = true; h.postOutcome = 'posted'; h.env = {}; h.agents = [...AGENTS]; h.remote = ['Tavoli']
  routes.gromzoInstallDeps.gromzoSource = () => 'main_env'
})

describe('the sandbox', () => {
  it('the overrides file is in the tmp store, never the install', () => {
    expect(store.OVERRIDES_PATH).toBe(OVERRIDES)
  })
})

describe('filing (POST /api/setting-proposals; the main agent only, nothing written)', () => {
  it('a sub-agent token: the gate has no row for it, and the route refuses it too (D4)', async () => {
    expect(agentScopeDenial(SUB as any, '/api/setting-proposals', 'POST', 'marveen')).not.toBeNull()
    const r = await propose(A, {}, SUB)
    expect(r.status).toBe(403)
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('requested_by must be a registered agent name', async () => {
    for (const who of ['idegen', '', 'szabolcs', '../x']) expect((await propose(A, { requested_by: who })).status, who).toBe(400)
    expect((await call('POST', '/api/setting-proposals', { key: KEY, value: A })).status).toBe(400)
  })

  it('filed: 201, a pending hash-bound setting_change of the canonical spec, the card text from it, posted to Gromzo', async () => {
    const r = await propose(` ${A} `)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const a = db.getApproval(r.body.approvalId)!
    const spec = { key: KEY, from: '', to: A, requested_by: 'marveen' }
    const hash = sha(canonicalJson(spec))
    expect([a.status, a.category, a.agent_id, a.content_hash, r.body.contentHash]).toEqual(['pending', 'setting_change', 'marveen', hash, hash])
    expect(a.timeout_at! - Math.floor(Date.now() / 1000)).toBeGreaterThan(24 * 3600 - 60)
    expect(a.action_description).toBe(renderSettingChange(spec, hash, 'hu'))
    const row = specRow(a.id)
    expect([row.setting_key, row.spec_json, row.content_hash, row.requested_by, row.consumed_at, row.outcome]).toEqual([KEY, canonicalJson(spec), hash, 'marveen', null, null])
    expect(h.posts).toEqual([a.id])
    expect(overrides()).toEqual({})
  })

  it('another key, or a value that is not one folder ID: 400, nothing filed', async () => {
    expect((await call('POST', '/api/setting-proposals', { key: 'NOTIFY_SLACK_TARGET', value: A, requested_by: 'marveen' })).status).toBe(400)
    for (const v of [`https://drive.google.com/drive/folders/${A}`, 'short', `${A} ${B}`, '1Aaaa Folder_-00001', 'x'.repeat(101), `${A}/`, 'ő'.repeat(12)]) {
      expect((await propose(v)).status, v).toBe(400)
    }
    for (const body of [null, [], { key: KEY }, { key: KEY, value: 5, requested_by: 'marveen' }]) {
      expect((await call('POST', '/api/setting-proposals', body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('no Gromzo on this install: 409 gromzo_required (D2)', async () => {
    routes.gromzoInstallDeps.gromzoSource = () => null
    const r = await propose(A)
    expect([r.status, r.body.error]).toEqual([409, 'gromzo_required'])
    expect(file(A, null).status).toBe(409)
  })

  it('an unreadable overrides file: 409 overrides_unreadable', () => {
    writeFileSync(OVERRIDES, '{not json')
    store.reloadOverridesForTest()
    const r = file(A)
    expect([r.status, r.body.error]).toEqual([409, 'overrides_unreadable'])
  })

  it('the current value again: 409 no_change (set, and clearing what is not set)', () => {
    expect(store.setOverride(KEY, A).ok).toBe(true)
    expect([file(A).status, file(A).body.error]).toEqual([409, 'no_change'])
    expect(store.clearOverride(KEY).ok).toBe(true)
    expect(file('').body.error).toBe('no_change')
  })

  it('Samu F5: one open proposal per key: pending and approved-not-applied are open; expired, rejected and applied are not', () => {
    const id = filed(A)
    const again = file(B)
    expect([again.status, again.body.error, again.body.approvalId]).toEqual([409, 'open_proposal_exists', id])
    // expired
    db.getDb().prepare('UPDATE approvals SET timeout_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 1, id)
    const id2 = filed(B)
    // rejected
    expect(db.resolveApproval(id2, 'rejected', 'dashboard')).toBe(true)
    const id3 = filed(B)
    // approved, not consumed (a status write the consumer never saw): open
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'gromzo_decision' WHERE id = ?").run(Math.floor(Date.now() / 1000), id3)
    expect(file(B).body).toMatchObject({ error: 'open_proposal_exists', approvalId: id3 })
    // ... until its window is over
    db.getDb().prepare('UPDATE approvals SET resolved_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 24 * 3600 - 5, id3)
    const id4 = filed(B)
    // applied
    expect(gromzoApprove(id4).outcome).toBe('decided')
    expect(sc.settingChangeOutcome(id4)).toBe('applied')
    expect(file(A).status).toBe(201)
  })

  it('Samu F6: from is the effective value, "" when unset; an .env line never becomes from', () => {
    h.env[KEY] = B
    const unset = file(A)
    expect(JSON.parse(specRow(unset.body.approvalId as string).spec_json).from).toBe('')
    expect(gromzoApprove(unset.body.approvalId as string).outcome).toBe('decided')
    expect(overrides()[KEY]).toBe(A)
    const clear = file('')
    expect(JSON.parse(specRow(clear.body.approvalId as string).spec_json)).toMatchObject({ from: A, to: '' })
    expect(gromzoApprove(clear.body.approvalId as string).outcome).toBe('decided')
    expect(KEY in overrides()).toBe(false)
    expect(store.setOverride(KEY, A).ok).toBe(true)
    const other = file(B)
    expect(JSON.parse(specRow(other.body.approvalId as string).spec_json)).toMatchObject({ from: A, to: B })
  })
})

describe('Gromzo only (Samu F2): every path that can approve, refused unless it is the Gromzo watcher', () => {
  it('the generic POST /api/approvals cannot file the category (reserved for the server)', async () => {
    const r = await call('POST', '/api/approvals', { agent_id: 'marveen', category: 'setting_change', action_description: 'x', content_hash: 'a'.repeat(64) })
    expect(r.status).toBe(403)
  })

  it('the dashboard: the owner session and the shared token claiming the Gromzo resolver get 409 gromzo_only; a rejection goes', async () => {
    const id = filed(A)
    const hash = db.getApproval(id)!.content_hash
    for (const auth of [OWNER, MAIN]) {
      const r = await call('PATCH', `/api/approvals/${id}`, { status: 'approved', resolved_by: 'gromzo_decision', content_hash: hash }, auth)
      expect([r.status, r.body.error]).toEqual([409, 'gromzo_only'])
    }
    expect(db.getApproval(id)!.status).toBe('pending')
    expect((await call('PATCH', `/api/approvals/${id}`, { status: 'rejected', resolved_by: 'dashboard' }, OWNER)).status).toBe(200)
    expect([db.getApproval(id)!.status, overrides()]).toEqual(['rejected', {}])
  })

  it('GSETTINGFOLLOW1220: the list marks a pending Gromzo-only request, so the dashboard offers no Approve; another category has no mark', async () => {
    const id = filed(A)
    db.createApproval({ id: 'other', agent_id: 'marveen', category: 'permission_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 60 } as any)
    const { body } = await call('GET', '/api/approvals', '', OWNER)
    expect(body.find((a: any) => a.id === id).gromzo_only).toBe(true)
    expect(body.find((a: any) => a.id === 'other')).not.toHaveProperty('gromzo_only')
  })

  it('GSETTINGFOLLOW1220: a generic consume call cannot burn the approval (SERVER_CONSUMED_CATEGORIES)', () => {
    const id = filed(A)
    const hash = db.getApproval(id)!.content_hash!
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'x' WHERE id = ?").run(Math.floor(Date.now() / 1000), id)
    const r = db.consumeCategoryApproval({ id, category: 'setting_change', contentHash: hash, consumer: 'marveen', windowSeconds: 1800 })
    expect([r.ok, (r as any).reason]).toEqual([false, 'wrong_category'])
    expect(db.getApproval(id)!.consumed_at).toBeNull()
  })

  it('the plain status write (resolveApproval) never approves it, whatever resolver it names', () => {
    const id = filed(A)
    for (const by of ['gromzo_decision', 'dashboard', 'slack_text', 'owner:x']) expect(db.resolveApproval(id, 'approved', by)).toBe(false)
    expect(db.getApproval(id)!.status).toBe('pending')
  })

  it('the core: the dashboard owner, a delegated approver, a Gromzo resolver without the watcher\'s row, a row not in consuming, another hash', () => {
    const id = filed(A)
    const hash = db.getApproval(id)!.content_hash!
    const core = (evidence: any, expected = hash) => db.decideApproval({ approvalId: id, status: 'approved', evidence, expectedContentHash: expected }).outcome
    expect(core({ channel: 'dashboard', mode: 'owner' })).toBe('channel_refused')
    expect(core({ channel: 'dashboard', mode: 'approver', trail: ['anna'] })).toBe('channel_refused')
    expect(core({ channel: 'gromzo', mode: 'decision' })).toBe('channel_refused')  // no posts row
    db.recordApprovalGromzoPost(id, MXD_HASH, hash)
    expect(core({ channel: 'gromzo', mode: 'decision' })).toBe('channel_refused')  // pending, not consuming
    db.moveApprovalGromzoPost(id, 'pending', 'consuming')
    expect(core({ channel: 'gromzo', mode: 'decision', trail: ['x'] })).toBe('channel_refused')  // another resolver
    expect(core({ channel: 'gromzo', mode: 'decision' }, 'e'.repeat(64))).toBe('content_changed')
    expect([db.getApproval(id)!.status, overrides()]).toEqual(['pending', {}])
    expect(DELEGABLE_APPROVAL_CATEGORIES.includes('setting_change')).toBe(false)
    expect(core({ channel: 'gromzo', mode: 'decision' })).toBe('decided')
    expect(overrides()[KEY]).toBe(A)
  })

  it('Samu 6430191578 (3): the core: the watcher\'s consuming row must carry the very spec hash the decision is bound to', () => {
    const id = filed(A)
    const hash = db.getApproval(id)!.content_hash!
    db.recordApprovalGromzoPost(id, MXD_HASH, 'f'.repeat(64))
    db.moveApprovalGromzoPost(id, 'pending', 'consuming')
    expect(db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: hash }).outcome).toBe('channel_refused')
    expect([db.getApproval(id)!.status, overrides()]).toEqual(['pending', {}])
  })

  it('Slack (reaction or reply), Telegram and Teams adapters: the core refuses, nothing written', () => {
    const id = filed(A)
    const hash = db.getApproval(id)!.content_hash!
    db.recordApprovalSlackPost({ approvalId: id, channel: 'D1', ts: '1.1', textSha256: 'f'.repeat(64), ownerUserId: 'U1', botUserId: 'B1', contentHash: hash })
    expect(db.decideApprovalFromSlack({ approvalId: id, decision: 'approve', status: 'approved', resolvedBy: 'slack_reaction:U1:1.1' })).toEqual({ outcome: 'recorded', changed: false })
    db.recordApprovalTelegramPost({ approvalId: id, chatId: '1', messageId: 1, botId: '9', ownerUserId: '1', textSha256: 'f'.repeat(64), contentHash: hash, approveNonceSha256: 'a'.repeat(64), rejectNonceSha256: 'b'.repeat(64), markupSha256: 'c'.repeat(64), lang: 'hu' })
    expect(db.decideApprovalFromTelegram({ approvalId: id, status: 'approved', updateId: 7, ownerUserId: '1' }).outcome).toBe('channel_refused')
    db.recordApprovalTeamsCard({ approvalId: id, conversationId: 'c', activityId: 'a', ownerAad: 'o', contentHash: hash, nonceSha256: 'n'.repeat(64), cardSha256: 'k'.repeat(64), lang: 'hu' })
    expect(db.decideApprovalFromTeams({ approvalId: id, status: 'approved', activityId: 'a2', ownerAad: 'o' }).outcome).toBe('channel_refused')
    expect([db.getApproval(id)!.status, overrides()]).toEqual(['pending', {}])
  })

  it('D2: no Slack prompt is ever built, and a typed reply never decides it', async () => {
    const id = filed(A)
    const deps = { setting: (k: string) => (k === 'APPROVAL_SLACK_REACTIONS' || k === 'APPROVAL_SLACK_REPLIES' ? 'on' : 'U0123456'), ownerTarget: async () => 'D1', token: () => 'xoxb', chunk: 4000 } as any
    expect(await reactionRoute(db.getApproval(id)!, true, deps, 'x', 'http://x', 'hu')).toEqual({ ok: false, reason: 'category_not_for_slack_reply' })
    expect(REPLY_EXCLUDED_CATEGORIES.has('setting_change')).toBe(true)
  })

  it('D2: the owner is told only by the Gromzo card; a card that did not go out goes to the main agent, never to Slack', async () => {
    const r = await propose(A)
    await new Promise((res) => setTimeout(res, 50))
    expect([h.slack, h.owner]).toEqual([[], []])
    expect(toMain()).toEqual([])
    expect(db.getApproval(r.body.approvalId)!.notified_at).not.toBeNull()
    db.initDatabase(':memory:')
    h.postOutcome = 'unavailable'
    const m = await propose(B)
    await new Promise((res) => setTimeout(res, 50))
    expect([h.slack, h.owner]).toEqual([[], []])
    expect(toMain()).toHaveLength(1)
    expect(toMain()[0]).toContain('[OWNER_UNREACHED gromzo_unavailable]')
    expect(toMain()[0]).toContain(m.body.approvalId)
  })

  it('Samu 6430191578 (2): filed again while the open request\'s card never went out: 409 with the open id, and its card is posted again; a card that went out is not', async () => {
    h.postOutcome = 'unavailable'
    const first = await propose(A)
    const id = first.body.approvalId as string
    await new Promise((res) => setTimeout(res, 50))
    expect(h.posts).toEqual([id])
    const again = await propose(B)
    expect([again.status, again.body.error, again.body.approvalId]).toEqual([409, 'open_proposal_exists', id])
    await new Promise((res) => setTimeout(res, 50))
    expect(h.posts).toEqual([id, id])
    expect(db.getApproval(id)!.status).toBe('pending')
    db.initDatabase(':memory:')
    h.posts.length = 0
    h.postOutcome = 'posted'
    const posted = await propose(A)
    const pid = posted.body.approvalId as string
    db.recordApprovalGromzoPost(pid, MXD_HASH, db.getApproval(pid)!.content_hash!)
    await new Promise((res) => setTimeout(res, 50))
    expect((await propose(B)).status).toBe(409)
    await new Promise((res) => setTimeout(res, 50))
    expect(h.posts).toEqual([pid])
  })
})

describe('the consumer (after the Gromzo approval)', () => {
  it('applied: the value written, the audit row with the approval as actor, outcome applied, one fixed message to the main agent', () => {
    const id = filed(A)
    expect(gromzoApprove(id).outcome).toBe('decided')
    expect(overrides()).toEqual({ [KEY]: A })
    expect(sc.settingChangeOutcome(id)).toBe('applied')
    const log = db.getDb().prepare('SELECT key, old_value, new_value, actor FROM config_change_log').all()
    expect(log).toEqual([{ key: KEY, old_value: '', new_value: A, actor: `approval:${id}:gromzo_decision` }])
    expect(db.getApproval(id)!.consumed_by).toBe('setting_change')
    expect(toMain()).toEqual([sc.settingChangeAppliedMessage(db.getApproval(id)!, { key: KEY, from: '', to: A, requested_by: 'marveen' })])
    expect(toMain()[0]).toContain('A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a munkamappa beállítását, és a szerver beírta.')
    expect(toMain()[0]).toContain('újraindulásukig')
    expect(toMain()[0]).not.toContain(A)
  })

  it('cleared: the key removed, other overrides kept', () => {
    expect(store.setOverride(KEY, A).ok).toBe(true)
    expect(store.setOverride('KANBAN_WIP_WARN_PCT', 50).ok).toBe(true)
    const id = filed('')
    expect(gromzoApprove(id).outcome).toBe('decided')
    expect(overrides()).toEqual({ KANBAN_WIP_WARN_PCT: 50 })
    expect(sc.settingChangeOutcome(id)).toBe('applied')
    expect(toMain()).toHaveLength(1)
    expect(toMain()[0]).toContain('A gazda egy ellenőrzött Gromzo-eszközén jóváhagyta a munkamappa-beállítás törlését, és a szerver törölte.')
    expect(toMain()[0]).not.toContain('beírta')
    expect(toMain()[0]).not.toContain(A)
  })

  it('once: a second run of the step is refused and writes nothing', () => {
    const id = filed(A)
    gromzoApprove(id)
    expect(store.setOverride(KEY, B).ok).toBe(true)
    expect(sc.consumeSettingChangeStep(id)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    expect(overrides()[KEY]).toBe(B)
  })

  it('a stored JSON changed after the filing: refused:spec_changed, nothing written', () => {
    const id = filed(A)
    db.getDb().prepare('UPDATE setting_change_specs SET spec_json = ? WHERE approval_id = ?').run(canonicalJson({ key: KEY, from: '', to: B, requested_by: 'marveen' }), id)
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), overrides()]).toEqual(['refused:spec_changed', {}])
    expect(toMain()[0]).toContain('spec_changed')
  })

  it('Samu F1: a row whose hash is right but whose content is not one key to a folder ID is refused after the hash', () => {
    const bad = [
      { key: 'NOTIFY_SLACK_TARGET', from: '', to: A, requested_by: 'marveen' },
      { key: KEY, from: '', to: 'https://evil.example/x', requested_by: 'marveen' },
      { key: KEY, from: '', to: A, requested_by: 'marveen', extra: 1 },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec)
      const id = `sc-bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, KEY, json, sha(json), 'marveen', 1)
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect(sc.settingChangeOutcome(id), JSON.stringify(spec)).toBe('refused:spec_invalid')
    }
    expect(overrides()).toEqual({})
  })

  it('an overrides file unreadable at approval: refused, the file untouched', () => {
    const id = filed(A)
    writeFileSync(OVERRIDES, '{broken')
    store.reloadOverridesForTest()
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), readFileSync(OVERRIDES, 'utf-8')]).toEqual(['refused:overrides_unreadable', '{broken'])
  })

  it('a value changed since the filing: refused:changed_since_filing, the newer value kept', () => {
    const id = filed(A)
    expect(store.setOverride(KEY, B).ok).toBe(true)
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), overrides()[KEY]]).toEqual(['refused:changed_since_filing', B])
    expect(toMain()[0]).toContain('changed_since_filing')
  })

  it('a write that fails: failed:*, alerted, not applied', () => {
    const id = filed(A)
    chmodSync(STORE, 0o555)
    try { gromzoApprove(id) } finally { chmodSync(STORE, 0o755) }
    expect(sc.settingChangeOutcome(id)).toMatch(/^failed:/)
    expect(overrides()).toEqual({})
    expect(toMain().at(-1)).toContain(id)
  })

  it('applied means the write: a failing audit row is told apart, the outcome stays applied', () => {
    const id = filed(A)
    db.getDb().exec('DROP TABLE config_change_log')
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), overrides()[KEY]]).toEqual(['applied', A])
    expect(toMain().some((t) => t.includes('változás-napló'))).toBe(true)
    expect(toMain().at(-1)).toContain('[setting_change alkalmazva]')
  })

  it('Samu F4: the window is 24 hours from the APPROVAL: past it, the sweep refuses and writes nothing', () => {
    const id = filed(A)
    const hash = db.getApproval(id)!.content_hash
    const old = Math.floor(Date.now() / 1000) - 24 * 3600 - 10
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'gromzo_decision' WHERE id = ?").run(old, id)
    expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 1, interrupted: 0 })
    expect(overrides()).toEqual({})
    expect(toMain()[0]).toContain('consume_refused:expired')
    expect(hash).toBeTruthy()
    // Samu 6430191578 (1): the refusal is the outcome, so the next start does not take it again (one alert, not one per start)
    expect(sc.settingChangeOutcome(id)).toBe('refused:consume_expired')
    expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 0, interrupted: 0 })
    expect(toMain()).toHaveLength(1)
  })
})

describe('the start-up sweep (the same step as the live path)', () => {
  it('an approved request the consumer never ran on is applied now', () => {
    const id = filed(A)
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'gromzo_decision' WHERE id = ?").run(Math.floor(Date.now() / 1000) - 60, id)
    expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 1, interrupted: 0 })
    expect([sc.settingChangeOutcome(id), overrides()[KEY]]).toEqual(['applied', A])
  })

  it('one consumed without an outcome: interrupted, alerted with whether the write happened, never re-run', () => {
    const done = filed(A)
    db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(done)
    expect(store.setOverride(KEY, A).ok).toBe(true)
    db.initDatabase(':memory:')
    const id1 = filed(B)
    db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(id1)
    expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 0, interrupted: 1 })
    expect(sc.settingChangeOutcome(id1)).toBe('interrupted')
    expect(toMain().at(-1)).toContain('NEM a kért érték')
    expect(overrides()[KEY]).toBe(A)
    expect(store.setOverride(KEY, B).ok).toBe(true)
    db.getDb().prepare('UPDATE setting_change_specs SET outcome = NULL WHERE approval_id = ?').run(id1)
    sc.sweepSettingChangeOnStart()
    expect(toMain().at(-1)).toContain('az írás megtörtént')
  })
})

describe('the owner\'s card', () => {
  const ready = (r: any) => (r.verb === 'decision_get' ? { ok: false, error: 'unknown_id' } : r.verb === 'decision_post' ? { ok: true, id: r.id, hash: MXD_HASH } : { ok: false, error: 'x' })
  const deps = () => { const calls: any[] = []; return { calls, deps: { call: async (r: any) => { calls.push(r); return ready(r) as any }, alert: () => {} } } }

  it('set: posted with the kind, the title, the new and the current folder with links, the requester not verified, the effect, the deadline', async () => {
    expect(store.setOverride(KEY, B).ok).toBe(true)
    const a = db.getApproval(filed(A))!
    const f = deps()
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', f.deps)).toBe('posted')
    const post = f.calls.find((c) => c.verb === 'decision_post')
    const spec = verifiedSettingChange(a)!
    expect(post).toEqual({ verb: 'decision_post', id: a.id, row: 'approval', kind: 'setting_change', fields: { title: 'Munkamappa módosítása', body: `${renderSettingChange(spec, a.content_hash!, 'hu')}\n\n${decisionDeadline(a.timeout_at, 'hu')}`, spec_hash: a.content_hash } })
    const body: string = post.fields.body
    for (const s of [`Új mappa: ${A}`, driveFolderUrl(A), `Mostani mappa: ${B}`, driveFolderUrl(B), 'Kérte: marveen (nem ellenőrzött', 'külön kérdés nélkül hozhatnak létre új fájlt', 'aki a mappát látja, ezeket a fájlokat is látni fogja', 'Az új és az újrainduló ügynökök ezt a mappát kapják meg', `Ellenőrző kód: ${a.content_hash!.slice(0, 8)}`]) {
      expect(body, s).toContain(s)
    }
  })

  it('clear: its own title line and effect, no new folder; an unset current value says so', () => {
    const clear = renderSettingChange({ key: KEY, from: A, to: '', requested_by: 'marveen' }, 'a'.repeat(64), 'hu')
    expect(clear).toContain('A munkamappa-beállítás törlése')
    expect(clear).not.toContain('Új mappa')
    expect(clear).toContain(`Mostani mappa: ${A}`)
    expect(clear).toContain('csak külön jóváhagyással kerül új fájl, és az új és az újrainduló ügynökök nem kapnak munkamappát')
    expect(renderSettingChange({ key: KEY, from: '', to: A, requested_by: 'marveen' }, 'a'.repeat(64), 'en')).toContain('Current folder: not set')
    // a stored value of another shape is named, never printed
    expect(renderSettingChange({ key: KEY, from: 'zz <b>', to: A, requested_by: 'marveen' }, 'a'.repeat(64), 'hu')).not.toContain('<b>')
  })

  it('a changed stored spec: not verifiable, never posted', async () => {
    const a = db.getApproval(filed(A))!
    db.getDb().prepare('UPDATE setting_change_specs SET spec_json = ? WHERE approval_id = ?').run('{}', a.id)
    const f = deps()
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', f.deps)).toBe('not_verifiable')
    expect(f.calls.some((c) => c.verb === 'decision_post')).toBe(false)
  })

  it('GSETTINGFOLLOW1220: verifiedSettingChange refuses a valid spec of another hash, and a matching hash of a bad spec', () => {
    const a = db.getApproval(filed(A))!
    expect(verifiedSettingChange(a)).toEqual({ key: KEY, from: '', to: A, requested_by: 'marveen' })
    const store = (json: string) => db.getDb().prepare('UPDATE setting_change_specs SET spec_json = ? WHERE approval_id = ?').run(json, a.id)
    // well-formed, but not what the approval is bound to: only the hash check can refuse it
    const other = canonicalJson({ key: KEY, from: '', to: B, requested_by: 'marveen' })
    store(other)
    expect(settingChangeSpecProblem(JSON.parse(other))).toBeNull()
    expect(verifiedSettingChange(a)).toBeNull()
    // the hash matches, the content is another key: only the content check can refuse it
    const bad = canonicalJson({ key: 'WEB_PORT', from: '', to: B, requested_by: 'marveen' })
    store(bad)
    expect(verifiedSettingChange({ ...a, content_hash: sha(bad) })).toBeNull()
  })

  it('end to end: the watcher reads the owner\'s approve, mxd spends it, the core decides, the setting is written', async () => {
    const a = db.getApproval(filed(A))!
    const f = deps()
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', f.deps)).toBe('posted')
    const tick = await realGromzo.gromzoDecisionTick({
      call: async (r: any) => (r.verb === 'decision_get' ? { ok: true, state: 'answered', choice: 'approve', note: '', hash: MXD_HASH, consumed: false } : { ok: true }) as any,
      alert: () => {},
    })
    expect(tick).toEqual([{ approvalId: a.id, outcome: 'approved' }])
    expect([sc.settingChangeOutcome(a.id), overrides()[KEY]]).toEqual(['applied', A])
  })

  it('Samu 6430191578 (4): the watcher\'s alerts never send a Gromzo-only request to the dashboard for a decision', async () => {
    const NO_DASHBOARD = 'csak a Gromzo-appban hagyható jóvá, a dashboardon nem'
    const alerts: string[] = []
    const alert = (t: string) => { alerts.push(t) }
    // the post refused by mxd: the card did not go out, filing again posts it again
    const a = db.getApproval(filed(A))!
    const refused = async (r: any) => (r.verb === 'decision_post' ? { ok: false, error: 'bad_request' } : ready(r)) as any
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', { call: refused, alert })).toBe('refused')
    // GROMZOWATCHROT1224: no room at mxd (full, and only then): nothing can approve it until there is
    const NO_ROOM = 'amíg nem szabadul fel, ez a kérés sehol nem hagyható jóvá, és újra beadni is csak utána érdemes'
    const full: string[] = []
    const noRoom = async (r: any) => (r.verb === 'decision_post' ? { ok: false, error: 'full' } : ready(r)) as any
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', { call: noRoom, alert: (t) => { full.push(t) } })).toBe('refused')
    expect(full).toEqual([expect.stringContaining(NO_ROOM)])
    expect(full[0]).toContain(NO_DASHBOARD)
    expect(alerts[0]).not.toContain(NO_ROOM)
    // not verifiable: the card did not go out either
    db.initDatabase(':memory:')
    const b = db.getApproval(filed(A))!
    db.getDb().prepare('UPDATE setting_change_specs SET spec_json = ? WHERE approval_id = ?').run('{}', b.id)
    expect(await realGromzo.postApprovalToGromzo(b, 'hu', { call: async (r: any) => ready(r) as any, alert })).toBe('not_verifiable')
    // mxd did not spend the owner's approve: the card went out, the dashboard may reject, then file again
    db.initDatabase(':memory:')
    const c = db.getApproval(filed(A))!
    expect(await realGromzo.postApprovalToGromzo(c, 'hu', deps().deps)).toBe('posted')
    const notSpent = await realGromzo.gromzoDecisionTick({
      call: async (r: any) => (r.verb === 'decision_get' ? { ok: true, state: 'answered', choice: 'approve', note: '', hash: MXD_HASH, consumed: false } : { ok: false, error: 'expired' }) as any,
      alert,
    })
    expect(notSpent).toEqual([{ approvalId: c.id, outcome: 'consume_expired' }])
    // GDASHREPOSTEXPIRED1220: the row expired at mxd while the request is open: the card went out, reject, then file again
    db.initDatabase(':memory:')
    const d = db.getApproval(filed(A))!
    expect(await realGromzo.postApprovalToGromzo(d, 'hu', deps().deps)).toBe('posted')
    const mxdExpired = await realGromzo.gromzoDecisionTick({
      call: async (r: any) => (r.verb === 'decision_get' ? { ok: true, state: 'expired', hash: MXD_HASH } : { ok: false, error: 'x' }) as any,
      alert,
    })
    expect(mxdExpired).toEqual([{ approvalId: d.id, outcome: 'mxd_expired' }])
    expect(alerts).toHaveLength(4)
    for (const t of alerts) {
      expect(t, t).toContain(NO_DASHBOARD)
      expect(t, t).not.toContain('A dashboardon dönthető el')
      expect(t, t).not.toContain('döntsd el ott')
    }
    expect(alerts[0]).toContain('add be újra, és a nyitott kérés kártyája újra megpróbál kimenni')
    expect(alerts[2]).toContain('a dashboardon utasítsd el, és add be újra')
    expect(alerts[3]).toContain('a dashboardon utasítsd el, és add be újra')
    expect(alerts[3]).toContain('lejárt az mxd-ben')
  })
})

describe('AGENTTOKENS1104: one agent put on AGENT_TOKENS_FOR or taken off it', () => {
  const TOK = 'AGENT_TOKENS_FOR'
  const ask = (op: unknown, agent: unknown, extra: Record<string, unknown> = {}, auth: Record<string, unknown> = MAIN) =>
    call('POST', '/api/setting-proposals', { key: TOK, op, agent, requested_by: 'marveen', ...extra }, auth)
  const askFile = (op: string, agent: string) => sc.fileSettingChange('marveen', { key: TOK, op, agent }, 'main_env', 'hu', async () => 'posted')
  const askId = (op: string, agent: string): string => {
    const r = askFile(op, agent)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body.approvalId as string
  }
  const count = () => (db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n
  const deps = () => {
    const calls: any[] = []
    return { calls, deps: { call: async (r: any) => { calls.push(r); return (r.verb === 'decision_get' ? { ok: false, error: 'unknown_id' } : r.verb === 'decision_post' ? { ok: true, id: r.id, hash: MXD_HASH } : { ok: false, error: 'x' }) as any }, alert: () => {} } }
  }

  it('filed: the spec names the one agent and no list, hash-bound, nothing written; the sub-agent token is refused', async () => {
    expect((await ask('add', 'qwen', {}, SUB)).status).toBe(403)
    expect(store.setOverride(TOK, 'orsi').ok).toBe(true)
    const r = await ask('add', ' Qwen ')
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const spec = { key: TOK, op: 'add', agent: 'qwen', requested_by: 'marveen' } as const
    const a = db.getApproval(r.body.approvalId)!
    const row = specRow(a.id)
    expect([a.status, a.category, a.content_hash]).toEqual(['pending', 'setting_change', sha(canonicalJson(spec))])
    expect([row.setting_key, row.spec_json]).toEqual([TOK, canonicalJson(spec)])
    expect(a.action_description).toBe(renderSettingChange(spec, a.content_hash!, 'hu'))
    expect(overrides()).toEqual({ [TOK]: 'orsi' })
  })

  it('refused at the filing: the main agent, the heartbeat, a remote agent, an unknown one, a bad op, a list, a whole value', async () => {
    for (const [name, code] of [['marveen', 'agent_refused'], ['heartbeat', 'agent_refused'], ['tavoli', 'agent_refused'], ['nincs', 'unknown_agent']]) {
      const r = await ask('add', name)
      expect([r.status, r.body.error], name).toEqual([400, code])
      expect(r.body.message, name).toContain(name)
    }
    for (const [op, agent] of [['set', 'qwen'], [undefined, 'qwen'], ['add', 'qwen, orsi'], ['add', 'qwen orsi'], ['add', '../qwen'], ['add', ''], ['add', 5], ['add', undefined], ['add', 'qwen\norsi']]) {
      expect((await ask(op, agent)).status, JSON.stringify([op, agent])).toBe(400)
    }
    expect((await call('POST', '/api/setting-proposals', { key: TOK, value: 'qwen', requested_by: 'marveen' })).status).toBe(400)
    expect((await call('POST', '/api/setting-proposals', { key: 'AGENT_TOKENS', op: 'add', agent: 'qwen', requested_by: 'marveen' })).status).toBe(400)
    expect(count()).toBe(0)
  })

  it('nothing to change: 409 (on the list already, not on it), and 409 under the fleet-wide AGENT_TOKENS', () => {
    expect(askFile('remove', 'qwen').body.error).toBe('no_change')
    expect(store.setOverride(TOK, 'orsi QWEN').ok).toBe(true)
    expect([askFile('add', 'qwen').status, askFile('add', 'qwen').body.error]).toEqual([409, 'no_change'])
    expect(store.setOverride('AGENT_TOKENS', '1').ok).toBe(true)
    for (const [op, name] of [['add', 'samu'], ['remove', 'qwen']]) expect([askFile(op, name).status, askFile(op, name).body.error], op).toEqual([409, 'fleet_tokens_on'])
    expect(count()).toBe(0)
  })

  it('an unreadable overrides file: nothing filed, and at the approval nothing written', () => {
    const id = askId('add', 'qwen')
    writeFileSync(OVERRIDES, '{broken')
    store.reloadOverridesForTest()
    expect(askFile('add', 'orsi').body.error).toBe('overrides_unreadable')
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), readFileSync(OVERRIDES, 'utf-8')]).toEqual(['refused:overrides_unreadable', '{broken'])
  })

  it('one open proposal on the list; one on the work folder does not hold it up', () => {
    filed(A)
    const id = askId('add', 'qwen')
    expect(askFile('add', 'orsi').body).toMatchObject({ error: 'open_proposal_exists', approvalId: id })
  })

  it('approved: only this agent is added, once, with the audit row and one message; the dashboard cannot approve it', async () => {
    expect(store.setOverride(TOK, 'orsi').ok).toBe(true)
    const id = askId('add', 'qwen')
    const hash = db.getApproval(id)!.content_hash
    expect((await call('PATCH', `/api/approvals/${id}`, { status: 'approved', resolved_by: 'dashboard', content_hash: hash }, OWNER)).status).toBe(409)
    expect(overrides()).toEqual({ [TOK]: 'orsi' })
    expect(gromzoApprove(id).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(id)]).toEqual([{ [TOK]: 'orsi, qwen' }, 'applied'])
    expect(db.getDb().prepare('SELECT key, old_value, new_value, actor FROM config_change_log').all()).toEqual([{ key: TOK, old_value: 'orsi', new_value: 'orsi, qwen', actor: `approval:${id}:gromzo_decision` }])
    expect(toMain()).toHaveLength(1)
    expect(toMain()[0]).toContain('hogy qwen saját dashboard-tokent kapjon')
    expect(sc.consumeSettingChangeStep(id)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
  })

  it('the list changed since the filing: the change is made on the list as it is now, the other names kept as written', () => {
    const add = askId('add', 'qwen')
    expect(store.setOverride(TOK, 'Orsi samu').ok).toBe(true)
    gromzoApprove(add)
    expect(overrides()[TOK]).toBe('Orsi, samu, qwen')
    const off = askId('remove', 'orsi')
    expect(store.setOverride(TOK, 'qwen,Orsi,ORSI,kesobb').ok).toBe(true)
    gromzoApprove(off)
    expect(overrides()[TOK]).toBe('qwen, kesobb')
    expect(toMain().at(-1)).toContain('hogy orsi visszakapja a közös tokent')
  })

  it('the last name taken off: the setting is removed, other settings kept', () => {
    expect(store.setOverride(TOK, 'qwen').ok).toBe(true)
    expect(store.setOverride('KANBAN_WIP_WARN_PCT', 50).ok).toBe(true)
    gromzoApprove(askId('remove', 'qwen'))
    expect(overrides()).toEqual({ KANBAN_WIP_WARN_PCT: 50 })
  })

  it('an agent that is gone or remote, and a name that never belonged there, can still be taken off', () => {
    for (const name of ['nincs', 'tavoli', 'heartbeat']) {
      expect(store.setOverride(TOK, `tavoli, nincs, heartbeat, qwen`).ok).toBe(true)
      gromzoApprove(askId('remove', name))
      expect(String(overrides()[TOK]).split(', '), name).toEqual(['tavoli', 'nincs', 'heartbeat', 'qwen'].filter((n) => n !== name))
    }
  })

  it('the checks run again at the approval: gone, made remote, already there, the fleet-wide switch turned on; nothing written', () => {
    const cases: Array<[string, () => void]> = [
      ['unknown_agent', () => { h.agents = ['orsi'] }],
      ['agent_refused', () => { h.remote = ['qwen'] }],
      ['no_change', () => { store.setOverride(TOK, 'qwen') }],
      ['fleet_tokens_on', () => { store.setOverride('AGENT_TOKENS', '1') }],
    ]
    for (const [reason, change] of cases) {
      const id = askId('add', 'qwen')
      change()
      const before = overrides()
      gromzoApprove(id)
      expect([sc.settingChangeOutcome(id), overrides()], reason).toEqual([`refused:${reason}`, before])
      expect(toMain().at(-1)).toContain(reason)
      h.agents = [...AGENTS]; h.remote = ['Tavoli']
      store.clearOverride(TOK); store.clearOverride('AGENT_TOKENS')
    }
  })

  it('a stored row with a right hash and a wrong content is refused after the hash', () => {
    const bad = [
      { key: TOK, op: 'add', agent: 'qwen, orsi', requested_by: 'marveen' },
      { key: TOK, op: 'set', agent: 'qwen', requested_by: 'marveen' },
      { key: TOK, op: 'add', agent: 'qwen', requested_by: 'marveen', to: 'orsi' },
      { key: TOK, from: '', to: A, requested_by: 'marveen' },
      { key: KEY, op: 'add', agent: 'qwen', requested_by: 'marveen' },
      { key: 'AGENT_TOKENS', op: 'add', agent: 'qwen', requested_by: 'marveen' },
      { key: TOK, op: 'add', agent: 'qwen', requested_by: 'a b' },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec)
      const id = `tok-bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, TOK, json, sha(json), 'marveen', 1)
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect(sc.settingChangeOutcome(id), json).toBe('refused:spec_invalid')
    }
    expect(overrides()).toEqual({})
  })

  it('the sweep says whether an interrupted change was written', () => {
    const run = (op: string, list: string) => {
      const id = askId(op, 'qwen')
      db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(id)
      if (list) store.setOverride(TOK, list); else store.clearOverride(TOK)
      sc.sweepSettingChangeOnStart()
      expect(sc.settingChangeOutcome(id)).toBe('interrupted')
      db.getDb().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(id)
      return toMain().at(-1)!
    }
    expect(run('add', 'orsi, qwen')).toContain('az írás megtörtént')
    expect(run('remove', 'orsi, qwen')).toContain('nem történt meg')
    expect(run('remove', 'orsi')).toContain('az írás megtörtént')
    expect(run('add', '')).toContain('nem történt meg')
  })

  it('the card: its own title, the agent, when it takes effect, the gain, the risk, the way back; in both languages', async () => {
    const a = db.getApproval(askId('add', 'qwen'))!
    const f = deps()
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', f.deps)).toBe('posted')
    const { fields } = f.calls.find((c) => c.verb === 'decision_post')
    expect(fields.title).toBe('Ügynök saját kulcsa')
    expect(fields.body).toBe(`${renderSettingChange(verifiedSettingChange(a)!, a.content_hash!, 'hu')}\n\n${decisionDeadline(a.timeout_at, 'hu')}`)
    for (const s of ['bekapcsolása egy ügynöknek: qwen', 'Kérte: marveen (nem ellenőrzött', 'a következő indulásától', 'A többi ügynököt nem érinti', 'Mit nyersz:', 'Mit kockáztatsz:', 'qwen nem indul el', 'nem teljes védelem', 'Visszavonás: bármikor', `Beállítás: ${TOK}`, `Ellenőrző kód: ${a.content_hash!.slice(0, 8)}`]) {
      expect(fields.body, s).toContain(s)
    }
    const text = (op: 'add' | 'remove', lang: 'hu' | 'en') => renderSettingChange({ key: TOK, op, agent: 'qwen', requested_by: 'marveen' }, 'a'.repeat(64), lang)
    expect(text('remove', 'hu')).toContain('kikapcsolása egy ügynöknél: qwen')
    expect(text('remove', 'hu')).toContain('visszakapja a közös kulcsot')
    for (const s of ['Turn on an own key for one agent: qwen', 'from its next start', 'What you gain:', 'What you risk:', 'To undo:']) expect(text('add', 'en'), s).toContain(s)
    for (const s of ['Turn off the own key of one agent: qwen', 'gets the shared key back', 'What you gain:', 'What you risk:', 'To undo:']) expect(text('remove', 'en'), s).toContain(s)
    const en = deps()
    expect(await realGromzo.postApprovalToGromzo(a, 'en', en.deps)).toBe('posted')
    expect(en.calls.find((c) => c.verb === 'decision_post').fields.title).toBe("An agent's own key")
  })

  it('what the card says the own key may and may not do is what the server does with it', () => {
    const own = { kind: 'token', agent: 'qwen', tokenAgent: 'qwen' } as any
    const denied = (path: string, method: string) => agentScopeDenial(own, path, method, 'marveen', () => ({}) as any) !== null
    expect([denied('/api/messages', 'POST'), denied('/api/kanban', 'POST'), denied('/api/memories', 'POST')]).toEqual([false, false, false])
    expect([denied('/api/schedules', 'POST'), denied('/api/settings', 'POST'), denied('/api/memories/1', 'DELETE'), denied('/api/vault/x', 'GET'), denied('/api/notes', 'POST'), denied('/api/pdf/render', 'POST')]).toEqual([true, true, true, true, true, true])
  })
})

describe('NOTIFYGROMZOPROPOSE1224: the Gromzo route of the owner\'s alerts, between off, fallback and on', () => {
  const NG = 'NOTIFY_GROMZO'
  const ask = (value: unknown, extra: Record<string, unknown> = {}, auth: Record<string, unknown> = MAIN) =>
    call('POST', '/api/setting-proposals', { key: NG, value, requested_by: 'marveen', ...extra }, auth)
  const askFile = (value: string) => sc.fileSettingChange('marveen', { key: NG, value }, 'main_env', 'hu', async () => 'posted')
  const askId = (value: string): string => {
    const r = askFile(value)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body.approvalId as string
  }
  const count = () => (db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n
  const logRows = () => db.getDb().prepare('SELECT key, old_value, new_value, actor FROM config_change_log ORDER BY rowid').all()

  it('filed: the spec names both values, hash-bound, posted to Gromzo, nothing written; a sub-agent\'s own token is refused', async () => {
    expect((await ask('fallback', {}, SUB)).status).toBe(403)
    const r = await ask(' fallback ')
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const spec = { key: NG, from: 'off', to: 'fallback', requested_by: 'marveen' } as const
    const a = db.getApproval(r.body.approvalId)!
    const row = specRow(a.id)
    expect([a.status, a.category, a.content_hash]).toEqual(['pending', 'setting_change', sha(canonicalJson(spec))])
    expect([row.setting_key, row.spec_json]).toEqual([NG, canonicalJson(spec)])
    expect(a.action_description).toBe(renderSettingChange(spec, a.content_hash!, 'hu'))
    expect(h.posts).toEqual([a.id])
    expect(overrides()).toEqual({})
  })

  it('off -> fallback -> off: written after the Gromzo approval only, once, with the audit row and one message each', async () => {
    const on = askId('fallback')
    const hash = db.getApproval(on)!.content_hash
    expect((await call('PATCH', `/api/approvals/${on}`, { status: 'approved', resolved_by: 'dashboard', content_hash: hash }, OWNER)).status).toBe(409)
    expect(overrides()).toEqual({})
    expect(gromzoApprove(on).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(on)]).toEqual([{ [NG]: 'fallback' }, 'applied'])
    expect(store.getEffectiveSettingValue(NG)).toBe('fallback')
    expect(toMain()).toHaveLength(1)
    expect(toMain()[0]).toContain('a szerver bekapcsolta')
    expect(sc.consumeSettingChangeStep(on)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    const off = askId('off')
    expect(JSON.parse(specRow(off).spec_json)).toMatchObject({ from: 'fallback', to: 'off' })
    expect(gromzoApprove(off).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(off)]).toEqual([{ [NG]: 'off' }, 'applied'])
    expect(toMain()).toHaveLength(2)
    expect(toMain()[1]).toContain('a szerver kikapcsolta')
    expect(logRows()).toEqual([
      { key: NG, old_value: 'off', new_value: 'fallback', actor: `approval:${on}:gromzo_decision` },
      { key: NG, old_value: 'fallback', new_value: 'off', actor: `approval:${off}:gromzo_decision` },
    ])
  })

  it('any other value: 400, nothing filed; the empty value and the other keys\' shapes too', async () => {
    for (const v of ['ON', '', ' ', 'OFF', 'Fallback', 'fallback on', '1', A, 5, true, null, undefined, ['fallback']]) {
      expect((await ask(v)).status, JSON.stringify(v)).toBe(400)
    }
    expect((await call('POST', '/api/setting-proposals', { key: NG, op: 'add', agent: 'qwen', requested_by: 'marveen' })).status).toBe(400)
    // another key does not take these values, and a key beside it cannot be proposed at all
    expect((await propose('fallback')).status).toBe(400)
    for (const key of ['NOTIFY_SLACK_TARGET', 'NOTIFY_TELEGRAM_FALLBACK', 'NOTIFY_TELEGRAM', 'notify_gromzo', ' NOTIFY_GROMZO']) {
      expect((await ask('fallback', { key })).status, key).toBe(400)
    }
    expect(count()).toBe(0)
  })

  it('SLACKNOTIFYON1228: to "on" and back, from and to either other value, each after the Gromzo approval only', () => {
    for (const [from, to, said] of [['off', 'on', 'elsőként a Gromzóra'], ['on', 'fallback', 'a szerver bekapcsolta'], ['fallback', 'on', 'elsőként a Gromzóra'], ['on', 'off', 'a szerver kikapcsolta']]) {
      expect(store.setOverride(NG, from).ok).toBe(true)
      const id = askId(to)
      expect(JSON.parse(specRow(id).spec_json)).toMatchObject({ from, to })
      expect(overrides()).toEqual({ [NG]: from })
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect([overrides(), sc.settingChangeOutcome(id)], `${from} -> ${to}`).toEqual([{ [NG]: to }, 'applied'])
      expect(toMain().at(-1)).toContain(said)
    }
  })

  it('now a value the registry does not know: 409 owner_session_only, nothing filed', async () => {
    for (const now of ['ON', 'Fallback']) {
      writeFileSync(OVERRIDES, JSON.stringify({ [NG]: now }))
      store.reloadOverridesForTest()
      for (const v of ['off', 'fallback', 'on']) {
        const r = await ask(v)
        expect([r.status, r.body.error], `${now} -> ${v}`).toEqual([409, 'owner_session_only'])
      }
      expect(overrides()).toEqual({ [NG]: now })
    }
    expect(count()).toBe(0)
  })

  it('missing and empty count as off; an .env line does not count; the current value again: 409 no_change', () => {
    h.env[NG] = 'fallback'
    expect(askFile('off').body.error).toBe('no_change')
    writeFileSync(OVERRIDES, JSON.stringify({ [NG]: '' }))
    store.reloadOverridesForTest()
    expect(askFile('off').body.error).toBe('no_change')
    expect(JSON.parse(specRow(askId('fallback')).spec_json).from).toBe('off')
    expect(store.setOverride(NG, 'fallback').ok).toBe(true)
    expect([askFile('fallback').status, askFile('fallback').body.error]).toEqual([409, 'no_change'])
  })

  it('an empty value saved between the filing and the approval is still off: applied', () => {
    const id = askId('fallback')
    expect(store.setOverride(NG, '').ok).toBe(true)
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), overrides()[NG]]).toEqual(['applied', 'fallback'])
  })

  it('a value written by hand with spaces around it is read as the switch reads it', () => {
    writeFileSync(OVERRIDES, JSON.stringify({ [NG]: ' off ' }))
    store.reloadOverridesForTest()
    expect(askFile('off')).toMatchObject({ status: 409, body: { error: 'no_change' } })
    expect(gromzoApprove(askId('fallback')).outcome).toBe('decided')
    expect(overrides()).toEqual({ [NG]: 'fallback' })
  })

  it('changed since the filing, to "on" or to what was asked: refused, the newer value kept', () => {
    for (const [asked, before, later] of [['fallback', 'off', 'on'], ['fallback', 'off', 'fallback'], ['off', 'fallback', 'on'], ['off', 'fallback', 'off']]) {
      expect(store.setOverride(NG, before).ok).toBe(true)
      const id = askId(asked)
      expect(store.setOverride(NG, later).ok).toBe(true)
      gromzoApprove(id)
      expect([sc.settingChangeOutcome(id), overrides()[NG]], `${asked} ${later}`).toEqual(['refused:changed_since_filing', later])
      expect(toMain().at(-1)).toContain('changed_since_filing')
    }
  })

  it('an unreadable overrides file: nothing filed, and at the approval nothing written', () => {
    const id = askId('fallback')
    writeFileSync(OVERRIDES, '{broken')
    store.reloadOverridesForTest()
    expect(askFile('fallback').body.error).toBe('overrides_unreadable')
    gromzoApprove(id)
    expect([sc.settingChangeOutcome(id), readFileSync(OVERRIDES, 'utf-8')]).toEqual(['refused:overrides_unreadable', '{broken'])
  })

  it('one open proposal on this key; one on another key does not hold it up', () => {
    filed(A)
    const id = askId('fallback')
    expect(askFile('fallback').body).toMatchObject({ error: 'open_proposal_exists', approvalId: id })
  })

  it('a stored row with a right hash and a wrong content is refused after the hash', () => {
    const bad = [
      { key: NG, from: 'off', to: 'ON', requested_by: 'marveen' },
      { key: NG, from: 'on', to: 'on', requested_by: 'marveen' },
      { key: NG, from: 'off', to: 'off', requested_by: 'marveen' },
      { key: NG, from: '', to: 'fallback', requested_by: 'marveen' },
      { key: NG, from: 'off', to: 'fallback', requested_by: 'a b' },
      { key: NG, from: 'off', to: 'fallback', requested_by: 'marveen', extra: 1 },
      { key: NG, from: '', to: A, requested_by: 'marveen' },
      { key: KEY, from: 'off', to: 'fallback', requested_by: 'marveen' },
      { key: 'NOTIFY_TELEGRAM', from: 'off', to: 'fallback', requested_by: 'marveen' },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec)
      const id = `ng-bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, NG, json, sha(json), 'marveen', 1)
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect(sc.settingChangeOutcome(id), json).toBe('refused:spec_invalid')
    }
    expect(overrides()).toEqual({})
  })

  it('the sweep says whether an interrupted change was written; an empty value is the off that was asked', () => {
    const run = (asked: string, before: string, now: string) => {
      expect(store.setOverride(NG, before).ok).toBe(true)
      const id = askId(asked)
      db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(id)
      expect(store.setOverride(NG, now).ok).toBe(true)
      sc.sweepSettingChangeOnStart()
      expect(sc.settingChangeOutcome(id)).toBe('interrupted')
      db.getDb().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(id)
      return toMain().at(-1)!
    }
    expect(run('fallback', 'off', 'fallback')).toContain('az írás megtörtént')
    expect(run('fallback', 'off', 'off')).toContain('nem történt meg')
    expect(run('off', 'fallback', '')).toContain('az írás megtörtént')
  })

  it('the card: its own title, what is gained and risked, the way back; both directions, both languages', async () => {
    const a = db.getApproval(askId('fallback'))!
    const calls: any[] = []
    const post = async (r: any) => { calls.push(r); return (r.verb === 'decision_get' ? { ok: false, error: 'unknown_id' } : r.verb === 'decision_post' ? { ok: true, id: r.id, hash: MXD_HASH } : { ok: false, error: 'x' }) as any }
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', { call: post, alert: () => {} })).toBe('posted')
    const { fields } = calls.find((c) => c.verb === 'decision_post')
    expect(fields.title).toBe('Riasztások tartalék útja')
    expect(fields.body).toBe(`${renderSettingChange(verifiedSettingChange(a)!, a.content_hash!, 'hu')}\n\n${decisionDeadline(a.timeout_at, 'hu')}`)
    const text = (to: 'off' | 'fallback', lang: 'hu' | 'en') => renderSettingChange({ key: NG, from: to === 'off' ? 'fallback' : 'off', to, requested_by: 'marveen' }, 'a'.repeat(64), lang)
    for (const s of ['ha a Slack nem viszi ki a riasztásodat, a Gromzóban kapod meg', 'Kérte: marveen (nem ellenőrzött', 'Mit kockáztatsz:', 'Visszavonás: bármikor', `Beállítás: ${NG} (off -> fallback)`, 'Ellenőrző kód: aaaaaaaa']) expect(text('fallback', 'hu'), s).toContain(s)
    for (const s of ['kikapcsolása', 'a riasztás elveszhet', 'Ami éppen a Gromzóra vár, az sem megy ki, amíg vissza nem kapcsolod.', `Beállítás: ${NG} (fallback -> off)`]) expect(text('off', 'hu'), s).toContain(s)
    expect(text('off', 'hu')).not.toContain('a Gromzóban kapod meg')
    for (const s of ['you get it in Gromzo', 'What you risk:', 'To undo:', `Setting: ${NG} (off -> fallback)`]) expect(text('fallback', 'en'), s).toContain(s)
    expect(text('off', 'en')).toContain('the alert may be lost')
    expect(text('off', 'en')).toContain('What is waiting for Gromzo right now does not go out either')
    for (const lang of ['hu', 'en'] as const) expect(text('fallback', lang)).not.toMatch(/éppen a Gromzóra vár|waiting for Gromzo right now/)
    expect(settingChangeTitle({ key: NG, from: 'off', to: 'fallback', requested_by: 'marveen' }, 'en')).toBe('The fallback route of your alerts')
    // SLACKNOTIFYON1228: "on", and the way back from it, in the owner's words
    const on = (from: 'off' | 'fallback' | 'on', to: 'off' | 'fallback' | 'on', lang: 'hu' | 'en') => renderSettingChange({ key: NG, from, to, requested_by: 'marveen' }, 'a'.repeat(64), lang)
    for (const s of ['a Slackre nem mennek', 'a riasztás sorban vár', 'Mit kockáztatsz:', 'Visszavonás: bármikor', `Beállítás: ${NG} (fallback -> on)`]) expect(on('fallback', 'on', 'hu'), s).toContain(s)
    for (const s of ['they do not go to Slack', 'an alert waits', 'What you risk:', 'To undo:', `Setting: ${NG} (off -> on)`]) expect(on('off', 'on', 'en'), s).toContain(s)
    expect(on('on', 'fallback', 'hu')).toContain('A Slack lesz újra az első.')
    expect(on('on', 'fallback', 'en')).toContain('Slack is first again.')
    for (const s of ['A riasztásaid újra a Slackre mennek.', 'Ami éppen a Gromzóra vár, az sem megy ki, amíg vissza nem kapcsolod.']) expect(on('on', 'off', 'hu'), s).toContain(s)
    expect(on('on', 'off', 'en')).toContain('Your alerts go to Slack again.')
    for (const [from, to] of [['off', 'on'], ['on', 'fallback']] as const) {
      expect(settingChangeTitle({ key: NG, from, to, requested_by: 'marveen' }, 'hu')).toBe('Riasztások útja')
      expect(settingChangeTitle({ key: NG, from, to, requested_by: 'marveen' }, 'en')).toBe('The route of your alerts')
    }
    expect(settingChangeTitle({ key: KEY, from: '', to: A, requested_by: 'marveen' }, 'hu')).toBe('Munkamappa módosítása')
  })

  it('the three values are ones the registry takes, so an approved change is one the switch reads', () => {
    const def = SETTINGS_REGISTRY.find((d) => d.key === NG)!
    for (const v of ['off', 'fallback', 'on']) expect(validateSettingValue(def, v).ok, v).toBe(true)
  })
})

describe('DRIVEALTALANOS1229: agents work in the owner\'s allowed Drive folders without a button per file, on and off', () => {
  const DW = 'DRIVE_WORK_WITHOUT_ASKING'
  const ask = (value: unknown, extra: Record<string, unknown> = {}, auth: Record<string, unknown> = MAIN) =>
    call('POST', '/api/setting-proposals', { key: DW, value, requested_by: 'marveen', ...extra }, auth)
  const askFile = (value: string) => sc.fileSettingChange('marveen', { key: DW, value }, 'main_env', 'hu', async () => 'posted')
  const askId = (value: string): string => {
    const r = askFile(value)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body.approvalId as string
  }
  const count = () => (db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n
  const write = (v: unknown) => { writeFileSync(OVERRIDES, JSON.stringify({ [DW]: v })); store.reloadOverridesForTest() }

  it('filed: hash-bound, posted to Gromzo, nothing written; a sub-agent\'s own token is refused', async () => {
    expect((await ask('on', {}, SUB)).status).toBe(403)
    const r = await ask(' on ')
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const spec = { key: DW, from: 'off', to: 'on', requested_by: 'marveen' } as const
    const a = db.getApproval(r.body.approvalId)!
    expect([a.status, a.category, a.content_hash]).toEqual(['pending', 'setting_change', sha(canonicalJson(spec))])
    expect(specRow(a.id).spec_json).toBe(canonicalJson(spec))
    expect(a.action_description).toBe(renderSettingChange(spec, a.content_hash!, 'hu'))
    expect(h.posts).toEqual([a.id])
    expect(overrides()).toEqual({})
  })

  it('off -> on -> off: written after the Gromzo approval only, once, with the audit row and one message each', async () => {
    const on = askId('on')
    const hash = db.getApproval(on)!.content_hash
    expect((await call('PATCH', `/api/approvals/${on}`, { status: 'approved', resolved_by: 'dashboard', content_hash: hash }, OWNER)).status).toBe(409)
    expect(overrides()).toEqual({})
    expect(gromzoApprove(on).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(on)]).toEqual([{ [DW]: 'on' }, 'applied'])
    expect(toMain().at(-1)).toContain('a szerver bekapcsolta')
    expect(sc.consumeSettingChangeStep(on)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    const off = askId('off')
    expect(gromzoApprove(off).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(off)]).toEqual([{ [DW]: 'off' }, 'applied'])
    expect(toMain().at(-1)).toContain('a szerver kikapcsolta')
    expect(toMain()).toHaveLength(2)
    expect(db.getDb().prepare('SELECT key, old_value, new_value, actor FROM config_change_log ORDER BY rowid').all()).toEqual([
      { key: DW, old_value: 'off', new_value: 'on', actor: `approval:${on}:gromzo_decision` },
      { key: DW, old_value: 'on', new_value: 'off', actor: `approval:${off}:gromzo_decision` },
    ])
  })

  it('any other value: 400, nothing filed', async () => {
    for (const v of ['ON', '', 'log', 'on off', '1', A, 1, true, null, undefined, ['on']]) expect((await ask(v)).status, JSON.stringify(v)).toBe(400)
    // the wide switch beside it cannot be proposed at all
    expect((await ask('log', { key: 'INTERNAL_APPROVALS' })).status).toBe(400)
    expect(count()).toBe(0)
  })

  it('the value now is what the gate reads: only on (trimmed, any case) is on; an .env line does not count', () => {
    h.env[DW] = 'on'
    for (const now of ['', 'off', 'log', 'igen']) {
      write(now)
      expect(askFile('off').body.error, now).toBe('no_change')
    }
    for (const now of ['on', ' ON ']) {
      write(now)
      expect(askFile('on').body.error, now).toBe('no_change')
    }
    expect(gromzoApprove(askId('off')).outcome).toBe('decided')
    expect(overrides()).toEqual({ [DW]: 'off' })
  })

  it('changed since the filing: refused, the newer value kept; an unreadable overrides file: nothing written', () => {
    const id = askId('on')
    expect(store.setOverride(DW, 'on').ok).toBe(true)
    gromzoApprove(id)
    expect(sc.settingChangeOutcome(id)).toBe('refused:changed_since_filing')
    const off = askId('off')
    writeFileSync(OVERRIDES, '{broken')
    store.reloadOverridesForTest()
    gromzoApprove(off)
    expect([sc.settingChangeOutcome(off), readFileSync(OVERRIDES, 'utf-8')]).toEqual(['refused:overrides_unreadable', '{broken'])
  })

  it('a stored row with a right hash and a wrong content is refused after the hash', () => {
    const bad = [
      { key: DW, from: 'off', to: 'ON', requested_by: 'marveen' },
      { key: DW, from: 'on', to: 'on', requested_by: 'marveen' },
      { key: DW, from: 'off', to: 'fallback', requested_by: 'marveen' },
      { key: DW, from: '', to: 'on', requested_by: 'marveen' },
      { key: DW, from: 'off', to: 'on', requested_by: 'a b' },
      { key: DW, from: 'off', to: 'on', requested_by: 'marveen', extra: 1 },
      { key: 'INTERNAL_APPROVALS', from: 'off', to: 'on', requested_by: 'marveen' },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec)
      const id = `dw-bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, DW, json, sha(json), 'marveen', 1)
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect(sc.settingChangeOutcome(id), json).toBe('refused:spec_invalid')
    }
    expect(overrides()).toEqual({})
  })

  it('the card: what it lets through, what still asks, the risk, the way back; both directions, both languages', () => {
    const text = (to: 'off' | 'on', lang: 'hu' | 'en') => renderSettingChange({ key: DW, from: to === 'on' ? 'off' : 'on', to, requested_by: 'marveen' }, 'a'.repeat(64), lang)
    for (const s of ['Kérte: marveen (nem ellenőrzött', 'a munkamappád vagy egy általad engedett mappa', 'Minden ilyen lépésről sor kerül a tett-naplóba.', 'megosztás, nyilvános link', 'lomtárba tétel', 'Az almappák is más mappának számítanak.', 'Mit kockáztatsz:', 'Visszavonás: bármikor', `Beállítás: ${DW} (off -> on)`, 'Ellenőrző kód: aaaaaaaa']) expect(text('on', 'hu'), s).toContain(s)
    for (const s of ['újra megkérdezünk', 'INTERNAL_APPROVALS', `Beállítás: ${DW} (on -> off)`]) expect(text('off', 'hu'), s).toContain(s)
    for (const s of ['your work folder or a folder you allowed', 'We still ask before: a share', 'Subfolders count as other folders too.', 'What you risk:', 'To undo:', `Setting: ${DW} (off -> on)`]) expect(text('on', 'en'), s).toContain(s)
    expect(text('off', 'en')).toContain('we ask again, every time')
    expect(settingChangeTitle({ key: DW, from: 'off', to: 'on', requested_by: 'marveen' }, 'hu')).toBe('Munka a Drive-odon kérdés nélkül')
    const def = SETTINGS_REGISTRY.find((d) => d.key === DW)!
    for (const v of ['off', 'on']) expect(validateSettingValue(def, v).ok, v).toBe(true)
  })

  // step 2: the third value, the folders inside the allowed ones
  it('on -> subfolders -> on -> subfolders -> off: each on its own Gromzo approval, each written once with its own message', async () => {
    write('on')
    const steps = [
      ['on', 'subfolders', 'ezek almappáiban fájlonkénti kérdés nélkül'],
      ['subfolders', 'on', 'a szerver bekapcsolta'],
      ['on', 'subfolders', 'ezek almappáiban fájlonkénti kérdés nélkül'],
      ['subfolders', 'off', 'a szerver kikapcsolta'],
      ['off', 'subfolders', 'ezek almappáiban fájlonkénti kérdés nélkül'],
    ] as const
    for (const [from, to, said] of steps) {
      const id = askId(to)
      expect(JSON.parse(specRow(id).spec_json)).toEqual({ key: DW, from, to, requested_by: 'marveen' })
      const hash = db.getApproval(id)!.content_hash
      expect((await call('PATCH', `/api/approvals/${id}`, { status: 'approved', resolved_by: 'dashboard', content_hash: hash }, OWNER)).status).toBe(409)
      expect(overrides()).toEqual({ [DW]: from })
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect([overrides(), sc.settingChangeOutcome(id)]).toEqual([{ [DW]: to }, 'applied'])
      expect(toMain().at(-1)).toContain(said)
    }
    expect(toMain()).toHaveLength(steps.length)
  })

  it('subfolders is a value of its own: never read as off, no second request for it, and a change since the filing is seen', () => {
    for (const now of ['subfolders', ' SubFolders ']) {
      write(now)
      expect(sc.currentSettingValue(DW)).toBe('subfolders')
      expect(askFile('subfolders').body.error, now).toBe('no_change')
    }
    const off = askId('off')
    write('on')
    gromzoApprove(off)
    expect([sc.settingChangeOutcome(off), overrides()]).toEqual(['refused:changed_since_filing', { [DW]: 'on' }])
  })

  it('each step up loosens, so the shared token cannot write it; a step down does not', () => {
    const { loosens } = SETTINGS_REGISTRY.find((d) => d.key === DW)!
    const up = (['', 'off', 'igen', 'on', 'subfolders'] as const).map((from) => ['off', 'on', ' SUBFOLDERS '].map((to) => loosens!(from, to)))
    expect(up).toEqual([[false, true, true], [false, true, true], [false, true, true], [false, false, true], [false, false, false]])
  })

  it('the card of subfolders: what ends with it, the folder taken off the list, who can open it; and the way back from it', () => {
    const text = (from: 'off' | 'on' | 'subfolders', to: 'off' | 'on' | 'subfolders', lang: 'hu' | 'en') => renderSettingChange({ key: DW, from, to, requested_by: 'marveen' }, 'a'.repeat(64), lang)
    for (const from of ['off', 'on'] as const) {
      for (const s of ['vagy ezek bármelyik almappája', 'Eddig az almappák más mappának számítottak, ez a szabály ezzel megszűnik.', 'A listáról később levett mappára is igaz: ha egy engedett mappa alatt van, oda továbbra is kérdés nélkül mehet fájl.', 'nem pontosan azok érik el', 'Továbbra is megkérdezünk: megosztás', 'Mit kockáztatsz:', 'Visszavonás: bármikor', `Beállítás: ${DW} (${from} -> subfolders)`]) expect(text(from, 'subfolders', 'hu'), s).toContain(s)
      for (const s of ['or any subfolder of these', 'that rule ends with this', 'take off the list later too', 'are not exactly the ones', 'We still ask before: a share', 'What you risk:', 'To undo:', `Setting: ${DW} (${from} -> subfolders)`]) expect(text(from, 'subfolders', 'en'), s).toContain(s)
      expect(text(from, 'subfolders', 'hu')).not.toContain('Az almappák is más mappának számítanak.')
      expect(text(from, 'subfolders', 'en')).not.toContain('Subfolders count as other folders too.')
    }
    expect(text('subfolders', 'on', 'hu')).toContain('Az almappákra eddig adott engedélyed ezzel megszűnik')
    expect(text('subfolders', 'on', 'en')).toContain('Your permission for the subfolders ends with this')
    expect(text('off', 'on', 'hu')).not.toContain('ezzel megszűnik')
    expect(text('subfolders', 'off', 'hu')).toContain('újra megkérdezünk')
    for (const from of ['off', 'on'] as const) expect(text(from, 'subfolders', 'hu') + text(from, 'subfolders', 'en')).not.toMatch(/[\u2013\u2014]/)
  })
})

describe('SCHEDGROMZO1224: the main agent\'s scheduled results to the owner\'s Gromzo DM and back', () => {
  const SD = 'SCHEDULED_DELIVERY_CHANNEL'
  const SLACK = 'slack:DREGI12345'
  const GZ = 'gromzo:owner'
  const T = (over: Record<string, unknown> = {}) => ({ name: 't', description: '', prompt: 'x', schedule: '0 8 * * *', agent: MAIN_AGENT_ID, enabled: true, createdAt: 0, type: 'task', ...over })
  const ask = (op: unknown, extra: Record<string, unknown> = {}, auth: Record<string, unknown> = MAIN) =>
    call('POST', '/api/setting-proposals', { key: SD, op, requested_by: 'marveen', ...extra }, auth)
  const askFile = (op: string) => sc.fileSettingChange('marveen', { key: SD, op }, 'main_env', 'hu', async () => 'posted')
  const askId = (op: string): string => {
    const r = askFile(op)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body.approvalId as string
  }
  const now = (value: string) => { expect(store.setOverride(SD, value).ok).toBe(true) }
  /** The owner's own change on the Settings page: the value and its log row. */
  const ownerSets = (value: string) => { const old = String(store.getEffectiveSettingValue(SD)); now(value); db.logConfigChange(SD, old, value, 'owner') }
  const approved = (op: string): string => { const id = askId(op); expect(gromzoApprove(id).outcome).toBe('decided'); return id }
  const approvals = () => (db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n
  const gone = (id: string) => db.getDb().prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(id)
  beforeEach(() => { vi.stubEnv(SD, '') })
  afterEach(() => { vi.unstubAllEnvs() })

  it('filed: the server\'s own target and the counted tasks in the spec, hash-bound, posted, nothing written; a sub-agent\'s own token is refused', async () => {
    now(SLACK)
    h.tasks = [T(), T(), T({ telegramChatId: '42' }), T({ agent: 'samu' })]
    expect((await ask('gromzo', {}, SUB)).status).toBe(403)
    const r = await ask('gromzo')
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const spec = { key: SD, op: 'gromzo', from: SLACK, to: GZ, moves: 2, stays: 1, lost: 0, requested_by: 'marveen' } as const
    const a = db.getApproval(r.body.approvalId)!
    expect([a.status, a.category, a.content_hash, specRow(a.id).spec_json]).toEqual(['pending', 'setting_change', sha(canonicalJson(spec)), canonicalJson(spec)])
    expect(a.action_description).toBe(renderSettingChange(spec, a.content_hash!, 'hu'))
    expect([h.posts, overrides()]).toEqual([[a.id], { [SD]: SLACK }])
  })

  it('the requester names no value: any value, another op or none is 400, nothing filed', async () => {
    for (const body of [{ value: 'slack:DMAS12345' }, { value: GZ }, { value: '' }]) expect((await ask('gromzo', body)).status, JSON.stringify(body)).toBe(400)
    for (const op of ['vissza', 'off', '', undefined, 1, ['gromzo']]) expect((await ask(op)).status, String(op)).toBe(400)
    expect(approvals()).toBe(0)
  })

  it('there and back: each written after the Gromzo approval only, once, with the audit row and one message', async () => {
    now(SLACK)
    const there = askId('gromzo')
    const hash = db.getApproval(there)!.content_hash
    expect((await call('PATCH', `/api/approvals/${there}`, { status: 'approved', resolved_by: 'dashboard', content_hash: hash }, OWNER)).status).toBe(409)
    expect(overrides()).toEqual({ [SD]: SLACK })
    expect(gromzoApprove(there).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(there)]).toEqual([{ [SD]: GZ }, 'applied'])
    expect(sc.consumeSettingChangeStep(there)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    h.tasks = [T()]
    const back = askId('restore')
    expect(JSON.parse(specRow(back).spec_json)).toMatchObject({ op: 'restore', from: GZ, to: SLACK, moves: 1 })
    expect(gromzoApprove(back).outcome).toBe('decided')
    expect([overrides(), sc.settingChangeOutcome(back)]).toEqual([{ [SD]: SLACK }, 'applied'])
    expect(toMain()).toHaveLength(2)
    expect(toMain()[0]).toContain('a Gromzo gazda-DM-be menjen')
    expect(toMain()[1]).toContain('visszaköltözzön a Gromzóból')
    // restored already, and the last logged change is the restore: neither a second one nor an older start comes back
    expect(askFile('restore')).toMatchObject({ status: 409, body: { error: 'no_change' } })
  })

  it('an unset start: the way back removes the setting again', () => {
    approved('gromzo')
    approved('restore')
    expect(overrides()).toEqual({})
  })

  it('restore only right after an approved move: an owner change since then, a move the owner made, a lost log row or a changed spec is no restore point', () => {
    const refused = () => { expect(askFile('restore')).toMatchObject({ status: 409, body: { error: 'no_restore_point' } }) }
    now(SLACK)
    const id = approved('gromzo')
    expect(askFile('restore').status).toBe(201)
    db.getDb().prepare("UPDATE approvals SET status = 'rejected' WHERE status = 'pending'").run()
    ownerSets('telegram:42'); ownerSets(GZ)
    refused()
    db.getDb().prepare('DELETE FROM config_change_log WHERE actor = ?').run('owner')
    db.getDb().prepare("UPDATE setting_change_specs SET outcome = 'interrupted' WHERE approval_id = ?").run(id)
    refused()
    db.getDb().prepare("UPDATE setting_change_specs SET outcome = 'applied', spec_json = replace(spec_json, 'DREGI', 'DMASS') WHERE approval_id = ?").run(id)
    refused()
    db.getDb().prepare('DELETE FROM config_change_log').run()
    refused()
  })

  it('no restore point either: a Gromzo value put in without a log row after an approved restore, or a log row that says another value', () => {
    const refused = () => { expect(askFile('restore')).toMatchObject({ status: 409, body: { error: 'no_restore_point' } }) }
    now(SLACK)
    approved('gromzo')
    approved('restore')
    now(GZ)
    refused()
    now(SLACK)
    const id = approved('gromzo')
    db.getDb().prepare('UPDATE config_change_log SET new_value = ? WHERE actor LIKE ?').run('telegram:42', `approval:${id}:%`)
    refused()
  })

  it('refused at the filing: there already, not there, a value the scheduler does not know, no working Gromzo channel, the environment\'s own value', () => {
    const code = (op: string) => askFile(op).body.error
    now(SLACK)
    expect(code('restore')).toBe('no_change')
    vi.stubEnv(SD, 'telegram:42')
    expect(code('gromzo')).toBe('env_overrides')
    vi.stubEnv(SD, '')
    h.gromzoReady = false
    expect(code('gromzo')).toBe('main_gromzo_not_ready')
    h.gromzoReady = true
    for (const v of ['slack:', 'valami', 'gromzo:!room:hs']) { now(v); expect(code('gromzo'), v).toBe('owner_session_only') }
    for (const v of [GZ, ` ${GZ} `]) { now(v); expect(code('gromzo'), v).toBe('no_change') }
    expect(approvals()).toBe(0)
  })

  it('worked out again at the approval: a changed start, a Gromzo channel gone, the environment\'s value, an owner change behind a restore; nothing written', () => {
    const run = (op: string, meanwhile: () => void, reason: string, stays: string) => {
      const id = askId(op)
      meanwhile()
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect(sc.settingChangeOutcome(id)).toBe(`refused:${reason}`)
      expect(overrides()).toEqual({ [SD]: stays })
      h.gromzoReady = true; vi.stubEnv(SD, '')
    }
    now(SLACK)
    run('gromzo', () => ownerSets('telegram:42'), 'changed_since_filing', 'telegram:42')
    run('gromzo', () => ownerSets(GZ), 'no_change', GZ)
    ownerSets(SLACK)
    run('gromzo', () => { h.gromzoReady = false }, 'main_gromzo_not_ready', SLACK)
    run('gromzo', () => { vi.stubEnv(SD, 'telegram:42') }, 'env_overrides', SLACK)
    approved('gromzo')
    run('restore', () => { ownerSets('telegram:42'); ownerSets(GZ) }, 'no_restore_point', GZ)
    ownerSets(SLACK)
    approved('gromzo')
    // the owner went elsewhere and an approved move went from there: the restore on the card is the older start
    run('restore', () => { ownerSets('telegram:42'); const d = askFile('gromzo'); expect(d.status).toBe(409); db.getDb().prepare('SELECT 1').get() }, 'no_change', 'telegram:42')
  })

  it('a way back that leads somewhere else by now is refused, not followed', () => {
    now(SLACK)
    approved('gromzo')
    const id = askId('restore')
    ownerSets('telegram:42')
    // another approved move, from telegram: put in as the server stores it, because one open proposal per key holds a second filing up
    const spec = { key: SD, op: 'gromzo', from: 'telegram:42', to: GZ, moves: 0, stays: 0, lost: 0, requested_by: 'marveen' }
    const json = canonicalJson(spec)
    const other = '11111111-2222-3333-4444-555555555555'
    db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at, consumed_at, outcome) VALUES (?, ?, ?, ?, ?, 1, 1, ?)').run(other, SD, json, sha(json), 'marveen', 'applied')
    now(GZ); db.logConfigChange(SD, 'telegram:42', GZ, `approval:${other}:gromzo_decision`)
    expect(gromzoApprove(id).outcome).toBe('decided')
    expect(sc.settingChangeOutcome(id)).toBe('refused:changed_since_filing')
    expect(overrides()).toEqual({ [SD]: GZ })
  })

  it('the number of tasks may change by the approval: applied, with the counts of the filing on the card', () => {
    now(SLACK)
    h.tasks = [T()]
    const id = askId('gromzo')
    h.tasks = [T(), T(), T()]
    expect(gromzoApprove(id).outcome).toBe('decided')
    expect(sc.settingChangeOutcome(id)).toBe('applied')
    expect(db.getApproval(id)!.action_description).toContain('A kérés beadásakor 1 feladat költözik, 0 marad')
  })

  it('a stored row with a right hash and a wrong content is refused after the hash', () => {
    now(SLACK)
    const good = { key: SD, op: 'gromzo', from: SLACK, to: GZ, moves: 1, stays: 0, lost: 0, requested_by: 'marveen' }
    const bad: Array<Record<string, unknown>> = [
      { ...good, to: 'slack:DMAS12345' }, { ...good, op: 'restore' }, { ...good, op: 'add' }, { ...good, op: 'add', from: GZ, to: SLACK }, { ...good, from: GZ }, { ...good, from: 'slack:D1 x' }, { ...good, from: 'valami' },
      { ...good, op: 'restore', from: GZ, to: GZ }, { ...good, op: 'restore', from: GZ, to: 'slack:D1\nx' }, { ...good, op: 'restore', from: SLACK, to: '' },
      { ...good, moves: '1' }, { ...good, stays: -1 }, { ...good, lost: 1.5 }, { ...good, requested_by: 'a b' }, { ...good, extra: 1 }, { key: SD, from: SLACK, to: GZ, requested_by: 'marveen' },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec as never)
      const id = `sd-bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, SD, json, sha(json), 'marveen', 1)
      expect(gromzoApprove(id).outcome).toBe('decided')
      expect(sc.settingChangeOutcome(id), json).toBe('refused:spec_invalid')
    }
    expect(settingChangeSpecProblem(good)).toBeNull()
    expect(overrides()).toEqual({ [SD]: SLACK })
  })

  it('one open proposal on this key; an unreadable overrides file files nothing', () => {
    const id = askId('gromzo')
    expect(askFile('gromzo')).toMatchObject({ status: 409, body: { error: 'open_proposal_exists', approvalId: id } })
    gone(id)
    writeFileSync(OVERRIDES, '{ broken')
    store.reloadOverridesForTest()
    expect(askFile('gromzo')).toMatchObject({ status: 409, body: { error: 'overrides_unreadable' } })
  })

  it('the card: both places in words, the counts, the task left without an address, the risk, the way back; both ways, both languages', () => {
    const text = (over: Record<string, unknown>, lang: 'hu' | 'en') => renderSettingChange({ key: SD, op: 'gromzo', from: SLACK, to: GZ, moves: 19, stays: 3, lost: 0, requested_by: 'marveen', ...over } as never, 'a'.repeat(64), lang)
    for (const s of ['költözzön a Gromzóba', 'Kérte: marveen (nem ellenőrzött', 'Most ide megy: Slack (DREGI12345)', 'Ha jóváhagyod, ide megy: Gromzo, a fő ügynökkel közös beszélgetésed', 'A kérés beadásakor 19 feladat költözik, 3 marad a régi helyén', 'Mit kockáztatsz:', 'Visszavonás: bármikor', `Beállítás: ${SD}`, 'Ellenőrző kód: aaaaaaaa']) expect(text({}, 'hu'), s).toContain(s)
    expect(text({}, 'hu')).not.toContain('Figyelem:')
    expect(text({ lost: 2 }, 'hu')).toContain('Figyelem: 2 feladatnak nem lesz címe')
    expect(text({ lost: 2 }, 'en')).toContain('Note: 2 tasks will have no address')
    const back = { op: 'restore', from: GZ, to: '' }
    for (const s of ['költözzön vissza a Gromzóból', 'Ha jóváhagyod, ide megy: a fő ügynök saját csatornája', '19 feladat költözik vissza', 'ha a régi hely már nem működik']) expect(text(back, 'hu'), s).toContain(s)
    for (const s of ['Now they go to: Slack (DREGI12345)', 'they go to: Gromzo, your chat with the main agent', '19 tasks move, 3 stay', 'What you risk:', 'To undo:']) expect(text({}, 'en'), s).toContain(s)
    expect(text(back, 'en')).toContain("they go to: the main agent's own channel")
    expect(settingChangeTitle({ key: SD } as never, 'hu')).toBe('Ütemezett feladatok eredménye')
    expect(settingChangeTitle({ key: SD } as never, 'en')).toBe('The results of scheduled tasks')
  })
})

describe('the folder-ID pattern, one shape everywhere', () => {
  it('the TS pattern is the gate\'s FOLDER_ID_RX and the helper\'s DRIVE_FOLDER_ID_RE', () => {
    const gate = readFileSync(join(__dirname, '../../scripts/hooks/calendar-invite-gate.py'), 'utf-8')
    const helper = readFileSync(join(__dirname, '../../scripts/lib/marveen_api.py'), 'utf-8')
    const pyGate = /^FOLDER_ID_RX = re\.compile\(r"([^"]+)"\)/m.exec(gate)![1]
    const pyHelper = /^DRIVE_FOLDER_ID_RE = re\.compile\(r'([^']+)'\)/m.exec(helper)![1]
    expect(`^${pyGate}$`).toBe(DRIVE_FOLDER_ID_RX.source)
    expect(pyHelper).toBe(DRIVE_FOLDER_ID_RX.source)
  })

  it('the registry validates OWNER_DRIVE_FOLDER with it (trimmed), so the Settings page cannot save a value the gate ignores', () => {
    const def = SETTINGS_REGISTRY.find((d) => d.key === KEY)!
    for (const v of ['', A, ` ${A} `]) expect(validateSettingValue(def, v).ok, v).toBe(true)
    for (const v of ['short', `${A} ${B}`, driveFolderUrl(A)]) expect(validateSettingValue(def, v).ok, v).toBe(false)
  })

  it('the spec check', () => {
    expect(settingChangeSpecProblem({ key: KEY, from: '', to: A, requested_by: 'marveen' })).toBeNull()
    expect(settingChangeSpecProblem({ key: KEY, from: A, to: A, requested_by: 'marveen' })).not.toBeNull()
    expect(settingChangeSpecProblem({ key: KEY, from: '', to: A, requested_by: 'a b' })).not.toBeNull()
  })
})
