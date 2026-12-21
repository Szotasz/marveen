// SKILLAPPROVEGZ1221: a quarantined skill approved on a Gromzo card and put live by the server. Covered (Samu's named
// tests on the card): another hash never goes live; a caller's body never reaches the card; an agent token cannot
// approve; spending twice puts it live once; after a rejection the proposal is still there; with an old mxd the path is
// off, loudly. Plus the filing (the main agent only, Gromzo required, idempotent), the end-to-end approval through the
// watcher with its audit line, and the start-up sweep.
// SANDBOX: HOME (the global skills root) and the store are tmp dirs, the DB is in memory, every message to the main
// agent is recorded, the owner's channels are recorders, the Gromzo post is a seam on the route.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'skill-approve-'))
const HOME = join(SANDBOX, 'home')
const STORE = join(SANDBOX, 'store')
const realHome = process.env.HOME
process.env.HOME = HOME
const h = vi.hoisted(() => ({
  messages: [] as Array<{ from: string; to: string; text: string }>, slack: [] as string[], owner: [] as string[], posts: [] as string[],
  postOutcome: 'posted' as string,
}))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE, MAIN_AGENT_ID: 'marveen', CHANNEL_PROVIDER: 'slack', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async (text: string) => { h.slack.push(text); return { attempted: true, sent: true } },
  sendOwnerMessage: async (text: string) => { h.owner.push(text); return { sent: true } },
}))
vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return { ...real, createAgentMessage: (from: string, to: string, text: string) => { h.messages.push({ from, to, text }); return 0 as never } }
})
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-create-gromzo.js')>()),
  postApprovalToGromzo: async (a: { id: string }) => { h.posts.push(a.id); return h.postOutcome },
}))

const db = await import('../db.js')
const q = await import('../web/skill-quarantine.js')
const routes = await import('../web/routes/approvals.js')
const { agentScopeDenial } = await import('../web/auth-gate.js')
const realGromzo = await vi.importActual<typeof import('../web/agent-create-gromzo.js')>('../web/agent-create-gromzo.js')
const sa = await import('../web/skill-approve-approval.js')
const { verifiedSkillApprove, skillApproveCardText } = await import('../web/skill-approve-spec.js')
const { DELEGABLE_APPROVAL_CATEGORIES } = await import('../web/approver-access.js')
sa.registerSkillApproveConsumer()

afterAll(() => { process.env.HOME = realHome; rmSync(SANDBOX, { recursive: true, force: true }) })

const MXD_HASH = 'd'.repeat(64)
const MAIN = { kind: 'token', agent: 'marveen' }
const SUB = { kind: 'token', agent: 'samu', tokenAgent: 'samu' }
const OWNER = { kind: 'session', user: 'owner' }
const AUDIT = join(STORE, q.SKILL_AUDIT_FILE)
const live = (name: string) => join(HOME, '.claude', 'skills', name, 'SKILL.md')
const toMain = () => h.messages.filter((m) => m.from === 'system' && m.to === 'marveen').map((m) => m.text)
const audit = (): any[] => (existsSync(AUDIT) ? readFileSync(AUDIT, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

async function call(method: string, path: string, body: unknown, auth: Record<string, unknown> = MAIN) {
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await routes.tryHandleApprovals({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
/** A proposal as an agent sends it: its reason is the proposal's own words, never the card's. */
function propose(name: string, reason = 'AZ ÜGYNÖK SAJÁT INDOKLÁSA') {
  const r = q.queueProposedSkill(name, `---\nname: ${name}\ndescription: x\n---\n# ${name} törzse\n`, { proposedBy: 'samu', reason })
  if (!r.ok) throw new Error(r.error)
  return r.meta.id
}
const request = (id: string, body: unknown = {}, auth: Record<string, unknown> = MAIN) => call('POST', `/api/skills/pending/${id}/request-approval`, body, auth)
async function filed(name: string): Promise<{ pid: string; aid: string }> {
  const pid = propose(name)
  const r = await request(pid)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return { pid, aid: r.body.approvalId }
}
/** What the Gromzo watcher does after mxd answered "approve" on the row it posted (gromzoDecisionTick). */
function gromzoApprove(id: string) {
  const a = db.getApproval(id)!
  db.recordApprovalGromzoPost(id, MXD_HASH, a.content_hash!)
  db.moveApprovalGromzoPost(id, 'pending', 'consuming')
  return db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: a.content_hash! })
}
/** The consumer runs the approve in the skills-dir queue: wait until the request has its outcome. */
async function outcome(id: string): Promise<string | null> {
  for (let i = 0; i < 100; i++) {
    const o = sa.skillApproveOutcome(id)
    if (o) return o
    await new Promise((res) => setTimeout(res, 10))
  }
  return null
}

beforeEach(() => {
  db.initDatabase(':memory:')
  rmSync(HOME, { recursive: true, force: true })
  rmSync(STORE, { recursive: true, force: true })
  h.messages.length = 0; h.slack.length = 0; h.owner.length = 0; h.posts.length = 0
  h.postOutcome = 'posted'
  routes.gromzoInstallDeps.gromzoSource = () => 'main_env'
})

describe('the sandbox', () => {
  it('the global skills root and the quarantine are in the tmp dirs, never the install', () => {
    expect(q.globalSkillsRoot()).toBe(join(HOME, '.claude', 'skills'))
    expect(q.pendingRoot()).toBe(join(STORE, 'skills-pending'))
  })
})

describe('filing (POST /api/skills/pending/<id>/request-approval)', () => {
  it('filed: 201, a pending hash-bound skill_approve of the canonical spec read by the server, posted to Gromzo', async () => {
    const { pid, aid } = await filed('uj-skill')
    const a = db.getApproval(aid)!
    expect([a.category, a.status, a.agent_id]).toEqual(['skill_approve', 'pending', 'marveen'])
    const spec = verifiedSkillApprove(a)!
    expect(spec).toEqual({ id: pid, name: 'uj-skill', hash: q.getPending(pid)!.hash, proposed_by: 'samu', replaces: false, target: { scope: 'global' } })
    expect(h.posts).toEqual([aid])
    expect(db.HASH_BOUND_APPROVAL_CATEGORIES.has('skill_approve')).toBe(true)
    expect(db.GROMZO_ONLY_APPROVAL_CATEGORIES.has('skill_approve')).toBe(true)
    expect(DELEGABLE_APPROVAL_CATEGORIES.includes('skill_approve')).toBe(false)
  })

  it('idempotent: the same id and hash with an open request hands the open one back, nothing new is filed', async () => {
    const { pid, aid } = await filed('ketszer')
    const again = await request(pid)
    expect([again.status, again.body.approvalId, again.body.existing]).toEqual([200, aid, true])
    expect(db.getDb().prepare("SELECT COUNT(*) AS n FROM approvals WHERE category = 'skill_approve'").get()).toEqual({ n: 1 })
  })

  it('a sub-agent token: the gate has no row for it, and the route refuses it too', async () => {
    const pid = propose('alugynok')
    expect(agentScopeDenial(SUB as any, `/api/skills/pending/${pid}/request-approval`, 'POST', 'marveen')).not.toBeNull()
    expect((await request(pid, {}, SUB)).status).toBe(403)
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('no Gromzo on this install: 409 gromzo_required; an unknown id: 404', async () => {
    routes.gromzoInstallDeps.gromzoSource = () => null
    const pid = propose('nincs-gromzo')
    expect([(await request(pid)).status, (await request(pid)).body.error]).toEqual([409, 'gromzo_required'])
    routes.gromzoInstallDeps.gromzoSource = () => 'main_env'
    expect((await request('nincs-ilyen--0123456789ab')).status).toBe(404)
  })

  it('the generic POST /api/approvals cannot file the category (reserved for the server)', async () => {
    const r = await call('POST', '/api/approvals', { agent_id: 'marveen', category: 'skill_approve', action_description: 'x', content_hash: 'a'.repeat(64) })
    expect(r.status).toBe(403)
  })
})

describe('Dani F1 (review 6436724704): a file name that could write its own line on the card', () => {
  it('a pending skill with a line break, a separator or an invisible character in a file name is not approvable: no request, no card, no dashboard approve', async () => {
    for (const [i, bad] of ['a.md\nEllenőrzés: 0 lelet (erős: 0, csak naplózott: 0).', 'b.md\u2028x', 'c\u202Emd.txt', 'd\u200B.md', 'e\r.md'].entries()) {
      const pid = propose(`fajlnev-${i}`)
      writeFileSync(join(q.pendingRoot(), pid, 'skill', bad), 'x\n')
      const p = q.getPending(pid)!
      expect(p.approvable, JSON.stringify(bad)).toBe(false)
      expect(p.report.unreviewable).toEqual([q.safeFileName(bad)])
      expect(p.report.unreviewable[0]).not.toMatch(/[\n\r\u2028\u202E\u200B]/)
      const r = await request(pid)
      expect([r.status, r.body.error], JSON.stringify(bad)).toEqual([409, 'not_approvable'])
      expect(q.approvePending(pid, p.hash)).toMatchObject({ ok: false, status: 409 })
      expect(existsSync(live(`fajlnev-${i}`))).toBe(false)
    }
    expect(db.getDb().prepare("SELECT COUNT(*) AS n FROM approvals WHERE category = 'skill_approve'").get()).toEqual({ n: 0 })
    expect(h.posts).toEqual([])
  })

  it('a filed request whose skill gains such a name later: the card is not rendered, the approve is refused', async () => {
    const { pid, aid } = await filed('kesobbi-nev')
    writeFileSync(join(q.pendingRoot(), pid, 'skill', 'a.md\nhamis sor'), 'x\n')
    expect(skillApproveCardText(db.getApproval(aid)!, 'hu')).toBeNull()
    expect(gromzoApprove(aid).outcome).toBe('decided')
    expect(await outcome(aid)).toBe('refused:approve_409')
    expect(existsSync(live('kesobbi-nev'))).toBe(false)
  })

  it('a plain name is unchanged by the safe form', () => {
    expect(q.safeFileName('references/hosszu-resz.md')).toBe('references/hosszu-resz.md')
    expect(q.safeFileName('a.md\nx')).toBe('a.md<U+A>x')
  })
})

describe('Samu\'s named tests', () => {
  it('a caller\'s body never reaches the card: neither the request body nor the proposal\'s reason', async () => {
    const pid = propose('torzs-proba', 'INDOKLAS-NE-LATSZODJON')
    const r = await request(pid, { title: 'HAMIS-CIM', body: 'HAMIS-TORZS', name: 'masik', hash: 'e'.repeat(64) })
    expect(r.status).toBe(201)
    const a = db.getApproval(r.body.approvalId)!
    const card = skillApproveCardText(a, 'hu')!
    for (const text of [card, a.action_description]) {
      for (const bad of ['HAMIS-CIM', 'HAMIS-TORZS', 'masik', 'INDOKLAS-NE-LATSZODJON', 'törzse']) expect(text, bad).not.toContain(bad)
    }
    expect(card).toContain('Új skill: torzs-proba')
    expect(card).toContain('Javasolta: samu.')
    expect(card).toContain('Fájlok (1): SKILL.md')
    expect(card).toContain('Ellenőrzés: 0 lelet (erős: 0, csak naplózott: 0).')
    expect(card).toContain(`Skill-hash: ${q.getPending(pid)!.hash.slice(0, 12)}`)
    expect(card).toContain(`Ellenőrző kód: ${a.content_hash!.slice(0, 8)}`)
  })

  it('another hash never goes live: the skill changed after the request, the approve is refused, nothing live, alerted', async () => {
    const { pid, aid } = await filed('valtozott')
    writeFileSync(join(q.pendingRoot(), pid, 'skill', 'SKILL.md'), '---\nname: valtozott\ndescription: x\n---\n# MÁS TARTALOM\n')
    // the card is never rendered under the old hash either
    expect(skillApproveCardText(db.getApproval(aid)!, 'hu')).toBeNull()
    expect(gromzoApprove(aid).outcome).toBe('decided')
    expect(await outcome(aid)).toBe('refused:approve_409')
    expect(existsSync(live('valtozott'))).toBe(false)
    expect(q.getPending(pid)).not.toBeNull()
    expect(audit()).toEqual([])
    expect(toMain().join('\n')).toContain('nem élesedett')
  })

  it('an agent token cannot approve: the dashboard route, the plain status write and the core without the watcher\'s row', async () => {
    const { pid, aid } = await filed('token-proba')
    const hash = db.getApproval(aid)!.content_hash!
    for (const auth of [MAIN, OWNER]) {
      const r = await call('PATCH', `/api/approvals/${aid}`, { status: 'approved', resolved_by: 'gromzo_decision', content_hash: hash }, auth)
      expect([r.status, r.body.error]).toEqual([409, 'gromzo_only'])
    }
    for (const by of ['gromzo_decision', 'dashboard', 'marveen']) expect(db.resolveApproval(aid, 'approved', by)).toBe(false)
    const core = (evidence: any) => db.decideApproval({ approvalId: aid, status: 'approved', evidence, expectedContentHash: hash }).outcome
    expect(core({ channel: 'dashboard', mode: 'owner' })).toBe('channel_refused')
    expect(core({ channel: 'gromzo', mode: 'decision' })).toBe('channel_refused')
    // the generic consume cannot spend it either (the server consumes this category on its own path)
    expect(db.SERVER_CONSUMED_CATEGORIES.includes('skill_approve')).toBe(true)
    expect([db.getApproval(aid)!.status, existsSync(live('token-proba')), q.getPending(pid) !== null]).toEqual(['pending', false, true])
  })

  it('spending twice puts it live once: the second run is refused by the consume, one audit line', async () => {
    const { aid } = await filed('ketszeri')
    expect(gromzoApprove(aid).outcome).toBe('decided')
    expect(await outcome(aid)).toBe('applied')
    expect(existsSync(live('ketszeri'))).toBe(true)
    expect(await sa.applySkillApprove(db.getApproval(aid)!)).toBe('consume_refused:already_consumed')
    expect(audit()).toHaveLength(1)
    expect(sa.skillApproveOutcome(aid)).toBe('applied')
  })

  it('after a rejection the proposal is still there: the Gromzo reject decides, nothing goes live, nothing is deleted', async () => {
    const { pid, aid } = await filed('elutasitott')
    const tick = await realGromzo.gromzoDecisionTick({
      call: async (r: any) => (r.verb === 'decision_get' ? { ok: true, state: 'answered', choice: 'reject', note: '', hash: MXD_HASH, consumed: false } : { ok: true }) as any,
      alert: () => {},
    })
    // no Gromzo row yet: the watcher reads none; post one as the real post does, then answer reject
    expect(tick).toEqual([])
    db.recordApprovalGromzoPost(aid, MXD_HASH, db.getApproval(aid)!.content_hash!)
    const tick2 = await realGromzo.gromzoDecisionTick({
      call: async (r: any) => (r.verb === 'decision_get' ? { ok: true, state: 'answered', choice: 'reject', note: '', hash: MXD_HASH, consumed: false } : { ok: true }) as any,
      alert: () => {},
    })
    expect(tick2).toEqual([{ approvalId: aid, outcome: 'rejected:decided' }])
    expect(db.getApproval(aid)!.status).toBe('rejected')
    expect([q.getPending(pid) !== null, existsSync(live('elutasitott')), sa.skillApproveOutcome(aid)]).toEqual([true, false, null])
  })

  it('with an old mxd the path is off, loudly: no row, the main agent alerted', async () => {
    const { aid } = await filed('regi-mxd')
    const alerts: string[] = []
    const out = await realGromzo.postApprovalToGromzo(db.getApproval(aid)!, 'hu', { call: async () => ({ ok: false, error: 'unknown_verb' }) as any, alert: (t) => { alerts.push(t) } })
    expect(out).toBe('old_mxd')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('[skill_approve]')
    // follow-up (Samu 48825 3): a Gromzo-only request is never pointed at the dashboard
    expect(alerts[0]).not.toContain('a dashboardon dönthető el')
    expect(alerts[0]).toContain('csak a Gromzo-appban hagyható jóvá, a dashboardon nem: az mxd frissítése után add be újra')
    expect(db.getApprovalGromzoPost(aid)).toBeUndefined()
  })
})

describe('the #3723 follow-up (Samu 48825)', () => {
  it('an interrupted Gromzo consume of a skill_approve request is not pointed at the dashboard', async () => {
    const { aid } = await filed('megszakadt-fogyasztas')
    const a = db.getApproval(aid)!
    db.recordApprovalGromzoPost(aid, MXD_HASH, a.content_hash!)
    expect(db.moveApprovalGromzoPost(aid, 'pending', 'consuming')).toBe(true)
    const alerts: string[] = []
    expect(realGromzo.sweepGromzoConsumingOnStart({ call: async () => ({ ok: false }) as any, alert: (t) => { alerts.push(t) } })).toEqual([aid])
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('[skill_approve]')
    expect(alerts[0]).not.toContain('dashboard')
    expect(alerts[0]).toContain('csak a Gromzo-appban hagyható jóvá: ha még kell, add be újra')
  })

  it('a long file list: the first FILE_NAMES_SHOWN names, then the rest counted; the head keeps the full count', async () => {
    const { renderSkillApprove, FILE_NAMES_SHOWN, skillApproveSpecOf } = await import('../web/skill-approve-spec.js')
    const pid = propose('sok-fajl')
    const spec = skillApproveSpecOf(q.getPending(pid)!)
    const report = { findings: [], findingsTruncated: false }
    const files = Array.from({ length: FILE_NAMES_SHOWN + 5 }, (_, i) => `ref/f${i}.md`)
    const hu = renderSkillApprove(spec, files, report, 'e'.repeat(64), 'hu').split('\n').find((l) => l.startsWith('Fájlok'))!
    expect(hu).toBe(`Fájlok (${FILE_NAMES_SHOWN + 5}): ${files.slice(0, FILE_NAMES_SHOWN).join(', ')}, és még 5`)
    const en = renderSkillApprove(spec, files, report, 'e'.repeat(64), 'en').split('\n').find((l) => l.startsWith('Files'))!
    expect(en.endsWith(`f${FILE_NAMES_SHOWN - 1}.md, and 5 more`)).toBe(true)
    // at the bound: every name, no tail
    const exact = files.slice(0, FILE_NAMES_SHOWN)
    expect(renderSkillApprove(spec, exact, report, 'e'.repeat(64), 'hu')).toContain(`Fájlok (${FILE_NAMES_SHOWN}): ${exact.join(', ')}\n`)
  })

  it('Dani 48817: U+061C and U+FFF9-FFFB in a file name are unsafe too: shown as <U+...>, the skill not approvable', async () => {
    expect(q.safeFileName('a\u061Cb\uFFF9c\uFFFAd\uFFFBe.md')).toBe('a<U+61C>b<U+FFF9>c<U+FFFA>d<U+FFFB>e.md')
    for (const [i, bad] of ['f\u061C.md', 'g\uFFF9rejtett\uFFFBx.md', 'h\uFFFA.md'].entries()) {
      const pid = propose(`dani-kodpont-${i}`)
      writeFileSync(join(q.pendingRoot(), pid, 'skill', bad), 'x\n')
      const p = q.getPending(pid)!
      expect(p.approvable, JSON.stringify(bad)).toBe(false)
      expect(p.report.unreviewable).toEqual([q.safeFileName(bad)])
      expect((await request(pid)).status).toBe(409)
    }
  })
})

describe('end to end and the sweep', () => {
  it('the watcher reads the owner\'s approve, mxd spends it, the core decides, the skill goes live with its audit line', async () => {
    const { pid, aid } = await filed('vegig')
    const hash = q.getPending(pid)!.hash
    const a = db.getApproval(aid)!
    const ready = (r: any) => (r.verb === 'decision_get' ? { ok: false, error: 'unknown_id' } : r.verb === 'decision_post' ? { ok: true, id: r.id, hash: MXD_HASH } : { ok: false, error: 'x' })
    const calls: any[] = []
    expect(await realGromzo.postApprovalToGromzo(a, 'hu', { call: async (r: any) => { calls.push(r); return ready(r) as any }, alert: () => {} })).toBe('posted')
    const post = calls.find((c) => c.verb === 'decision_post')
    expect(JSON.stringify(post)).toContain('Skill élesítése')
    expect(JSON.stringify(post)).toContain('Új skill: vegig')
    const tick = await realGromzo.gromzoDecisionTick({
      call: async (r: any) => (r.verb === 'decision_get' ? { ok: true, state: 'answered', choice: 'approve', note: '', hash: MXD_HASH, consumed: false } : { ok: true }) as any,
      alert: () => {},
    })
    expect(tick).toEqual([{ approvalId: aid, outcome: 'approved' }])
    expect(await outcome(aid)).toBe('applied')
    expect(existsSync(live('vegig'))).toBe(true)
    expect(q.getPending(pid)).toBeNull()
    const lines = audit()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ event: 'approved_gromzo', id: pid, name: 'vegig', hash, proposedBy: 'samu', replaces: false, approval: { via: 'gromzo', id: aid } })
    expect(toMain().join('\n')).toContain(`[skill_approve élesítve] id:${aid} skill:vegig`)
  })

  it('the start-up sweep: an approved request the consumer never ran on goes live now; one consumed without an outcome is alerted, never re-run', async () => {
    const { aid } = await filed('sopres')
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), aid)
    const { pid: pid2, aid: aid2 } = await filed('megszakadt')
    db.getDb().prepare('UPDATE skill_approve_specs SET consumed_at = ? WHERE approval_id = ?').run(Math.floor(Date.now() / 1000), aid2)
    h.messages.length = 0
    expect(await sa.sweepSkillApproveOnStart()).toEqual({ consumed: 1, interrupted: 1 })
    expect(sa.skillApproveOutcome(aid)).toBe('applied')
    expect(existsSync(live('sopres'))).toBe(true)
    expect(sa.skillApproveOutcome(aid2)).toBe('interrupted')
    expect(q.getPending(pid2)).not.toBeNull()
    expect(toMain().join('\n')).toContain('még a karanténban van, tehát nem élesedett')
  })
})
