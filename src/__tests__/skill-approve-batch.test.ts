// SKILLBULKAPPROVE1217: approving the waiting skills in one go. After a long absence the owner had 80 proposals to
// approve one by one. POST /api/skills/pending/approve-batch takes the list the owner ticked, each with the hash the
// owner was shown, and runs each item through the same path as the single approve: the owner gate first (mayActAsOwner,
// the whole request is refused before anything is touched), then approvePending with that item's own hash, one item
// at a time. The answer carries one result per item, so a partial failure shows which one failed and why.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// os.homedir() reads $HOME, and the global root is under it: point it at a throwaway dir before any module loads,
// so no test here can touch a real ~/.claude/skills.
const tmpHome = mkdtempSync(join(tmpdir(), 'skill-approve-batch-home-'))
const tmpRoot = mkdtempSync(join(tmpdir(), 'skill-approve-batch-root-'))
const realHome = process.env.HOME
process.env.HOME = tmpHome
afterAll(() => { process.env.HOME = realHome; rmSync(tmpHome, { recursive: true, force: true }); rmSync(tmpRoot, { recursive: true, force: true }) })

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  PROJECT_ROOT: tmpRoot, STORE_DIR: join(tmpRoot, 'store'), MAIN_AGENT_ID: 'host-main',
}))

const q = await import('../web/skill-quarantine.js')
const { tryHandleSkills } = await import('../web/routes/skills.js')
const { tryHandleAuth } = await import('../web/routes/auth.js')
const { initDatabase, getDb } = await import('../db.js')
const { _clearSessionCacheForTest, createSession } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')
type Auth = import('../web/routes/types.js').RouteContext['auth']

const BATCH = '/api/skills/pending/approve-batch'

async function call(method: string, path: string, body: unknown, auth: Auth, headers: Record<string, string> = {}, handler = tryHandleSkills) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) try { out.body = JSON.parse(c) } catch { out.body = c } } }
  const raw = typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body)
  const req = Readable.from(raw === undefined ? [] : [Buffer.from(raw)]) as unknown as http.IncomingMessage
  req.headers = headers
  const url = new URL(`http://localhost${path}`)
  expect(await handler({ req, res, path: url.pathname, method, url, auth } as any)).toBe(true)
  return out
}
function queue(name: string) {
  const meta = q.queueGeneratedSkill({ scope: 'global' }, name, `---\nname: ${name}\ndescription: x\n---\n# body of ${name}\n`)
  return { id: meta.id, live: join(tmpHome, '.claude', 'skills', name, 'SKILL.md') }
}
const TOKEN: Auth = { kind: 'token', agent: 'soma' }
const SESSION: Auth = { kind: 'session', user: 'owner' }
const hashOf = async (id: string) => (await call('GET', `/api/skills/pending/${id}`, undefined, TOKEN)).body.hash
const addOwner = () => call('POST', '/api/auth/users', { username: 'owner', password: 'super-secret-pw', confirm_no_reset_path: true }, TOKEN, {}, tryHandleAuth)
async function twoQueued(prefix: string) {
  const a = queue(`${prefix}-a`)
  const b = queue(`${prefix}-b`)
  return { a, b, items: [{ id: a.id, hash: await hashOf(a.id) }, { id: b.id, hash: await hashOf(b.id) }] }
}

beforeAll(() => { process.env.NODE_ENV = 'test'; initDatabase(':memory:') })
beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
})

describe('approve-batch: the same owner gate as the single approve', () => {
  it('the shared token (not the owner) is refused with 403, and not one item goes live', async () => {
    expect((await addOwner()).status).toBe(201)
    const { a, b, items } = await twoQueued('token')
    const r = await call('POST', BATCH, { items }, TOKEN)
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('owner_session_required')
    expect(existsSync(a.live)).toBe(false)
    expect(existsSync(b.live)).toBe(false)
    expect(q.getPending(a.id)).not.toBeNull()
    expect(q.getPending(b.id)).not.toBeNull()
  })

  it('a device key without the owner session cookie is refused too, whatever its scope', async () => {
    await addOwner()
    const { a, b, items } = await twoQueued('device')
    for (const scope of ['operator', 'full']) {
      expect((await call('POST', BATCH, { items }, { kind: 'device', scope } as Auth)).status).toBe(403)
    }
    expect(q.getPending(a.id)).not.toBeNull()
    expect(q.getPending(b.id)).not.toBeNull()
  })

  it('before the first dashboard login exists the token may not decide either: 403 setup_required', async () => {
    const { a, items } = await twoQueued('first-run')
    const r = await call('POST', BATCH, { items }, TOKEN)
    expect(r.status).toBe(403)
    expect(r.body.setup_required).toBe(true)
    expect(existsSync(a.live)).toBe(false)
  })

  it('an approver session is not the owner: 403, nothing goes live', async () => {
    await addOwner()
    const { a, items } = await twoQueued('approver')
    expect((await call('POST', BATCH, { items }, { kind: 'approver', user: 'deputy' } as unknown as Auth)).status).toBe(403)
    expect(q.getPending(a.id)).not.toBeNull()
  })

  it('the owner\'s browser (the stored token AND a live owner session cookie) approves', async () => {
    await addOwner()
    const { a, items } = await twoQueued('owner-browser')
    const owner = getDb().prepare('SELECT id FROM dashboard_users WHERE username = ?').get('owner') as { id: number }
    const cookie = `${SESSION_COOKIE_NAME}=${createSession({ userId: owner.id, username: 'owner' })}`
    const r = await call('POST', BATCH, { items }, TOKEN, { cookie })
    expect(r.status).toBe(200)
    expect(r.body.approved).toBe(2)
    expect(existsSync(a.live)).toBe(true)
  })

  it('the refusal comes before the body is read: a malformed body from a non-owner is still 403', async () => {
    await addOwner()
    expect((await call('POST', BATCH, 'not json', TOKEN)).status).toBe(403)
  })
})

describe('approve-batch: the owner session, item by item', () => {
  it('approves every ticked item with its own hash and answers one result per item', async () => {
    await addOwner()
    const { a, b, items } = await twoQueued('owner')
    const r = await call('POST', BATCH, { items }, SESSION)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, approved: 2, failed: 0 })
    expect(r.body.results).toEqual([
      { id: a.id, ok: true, name: 'owner-a' },
      { id: b.id, ok: true, name: 'owner-b' },
    ])
    expect(readFileSync(a.live, 'utf-8')).toContain('# body of owner-a')
    expect(readFileSync(b.live, 'utf-8')).toContain('# body of owner-b')
    expect(q.getPending(a.id)).toBeNull()
  })

  it('a partial failure: the good item goes live, the others stay and each says why (hash mismatch, not found, no hash)', async () => {
    await addOwner()
    const good = queue('partial-good')
    const stale = queue('partial-stale')
    const nohash = queue('partial-nohash')
    const r = await call('POST', BATCH, { items: [
      { id: good.id, hash: await hashOf(good.id) },
      { id: stale.id, hash: 'not-the-hash-shown' },
      { id: 'no-such-pending-id', hash: 'x' },
      { id: nohash.id },
    ] }, SESSION)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: false, approved: 1, failed: 3 })
    const [g, s, n, h] = r.body.results
    expect(g).toEqual({ id: good.id, ok: true, name: 'partial-good' })
    expect(s).toMatchObject({ id: stale.id, ok: false, status: 409 })
    expect(s.error).toMatch(/hash mismatch/)
    expect(n).toMatchObject({ id: 'no-such-pending-id', ok: false, status: 404 })
    expect(h).toMatchObject({ id: nohash.id, ok: false, status: 409 })
    expect(existsSync(good.live)).toBe(true)
    expect(existsSync(stale.live)).toBe(false)
    expect(existsSync(nohash.live)).toBe(false)
    expect(q.getPending(stale.id)).not.toBeNull()
    expect(q.getPending(nohash.id)).not.toBeNull()
  })

  it('the same id twice: the first approves, the second is a not-found result, nothing is installed twice', async () => {
    await addOwner()
    const a = queue('twice')
    const hash = await hashOf(a.id)
    const r = await call('POST', BATCH, { items: [{ id: a.id, hash }, { id: a.id, hash }] }, SESSION)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ approved: 1, failed: 1 })
    expect(r.body.results[1]).toMatchObject({ id: a.id, ok: false, status: 404 })
  })

  it.each([
    ['no body', undefined],
    ['not JSON', 'not json'],
    ['no items', {}],
    ['items is not a list', { items: 'all' }],
    ['an empty list', { items: [] }],
    ['an item without an id', { items: [{ hash: 'x' }] }],
    ['an item that is not an object', { items: ['id'] }],
  ])('%s: 400 and nothing is approved', async (_name, body) => {
    await addOwner()
    const a = queue(`bad-${Math.random().toString(36).slice(2, 8)}`)
    const r = await call('POST', BATCH, body, SESSION)
    expect(r.status).toBe(400)
    expect(existsSync(a.live)).toBe(false)
    expect(q.getPending(a.id)).not.toBeNull()
  })

  it('exactly the cap (200 items) is taken', async () => {
    await addOwner()
    const a = queue('at-cap')
    const items = [{ id: a.id, hash: await hashOf(a.id) }, ...Array.from({ length: 199 }, (_, i) => ({ id: `x${i}`, hash: 'x' }))]
    const r = await call('POST', BATCH, { items }, SESSION)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ approved: 1, failed: 199 })
    expect(existsSync(a.live)).toBe(true)
  })

  it('more items than the cap is 400 and nothing is approved', async () => {
    await addOwner()
    const a = queue('over-cap')
    const items = [{ id: a.id, hash: await hashOf(a.id) }, ...Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, hash: 'x' }))]
    const r = await call('POST', BATCH, { items }, SESSION)
    expect(r.status).toBe(400)
    expect(existsSync(a.live)).toBe(false)
  })

  it('reject has no batch form: only approve-batch is a route', async () => {
    await addOwner()
    const out: { handled?: boolean } = {}
    const res: any = { writeHead() { return res }, setHeader() {}, end() {} }
    const req = Readable.from([]) as unknown as http.IncomingMessage
    req.headers = {}
    const url = new URL('http://localhost/api/skills/pending/reject-batch')
    out.handled = await tryHandleSkills({ req, res, path: url.pathname, method: 'POST', url, auth: SESSION } as any)
    expect(out.handled).toBe(false)
  })
})

describe('approve-batch: the Skills page', () => {
  const APP = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf-8')
  const HU = readFileSync(new URL('../../web/lang/hu.js', import.meta.url), 'utf-8')
  const EN = readFileSync(new URL('../../web/lang/en.js', import.meta.url), 'utf-8')
  const render = (() => {
    const i = APP.indexOf('function renderPendingSkills(')
    return i < 0 ? '' : APP.slice(i, APP.indexOf('\n}\n', i))
  })()

  it('each card has a checkbox, offered only on an approvable skill', () => {
    expect(render).toContain("pick.type = 'checkbox'")
    expect(render).toContain('pick.disabled = !p.approvable')
  })

  it('the "approve selected" button sends the ticked ids with the hash each card was shown', () => {
    expect(render).toContain("t('skills.pending.bulk_approve'")
    expect(render).toContain('fetch(`/api/skills/pending/approve-batch`')
    expect(render).toMatch(/items: chunk\.map\(\(p\) => \(\{ id: p\.id, hash: p\.hash \}\)\)/)
    expect(render).toContain('list.filter((p) => p.approvable && selected.has(p.id))')
  })

  it('a selection over the server cap goes in several requests of at most PENDING_BATCH_MAX (200) items', () => {
    expect(APP).toContain('const PENDING_BATCH_MAX = 200')
    expect(render).toContain('picked.slice(i, i + PENDING_BATCH_MAX)')
  })

  it('the confirmation names where each ticked skill goes, as the single approve does', () => {
    expect(render).toContain('`${p.name} (${pendingWhere(p)})`')
  })

  it('a single approve or reject clears the last batch result', () => {
    expect(render.match(/if \(!confirmed\) return\n\s+pendingBulkResult = null/g)?.length).toBe(2)
  })

  it('the per-item result of the last batch is shown on the page, not only in a toast', () => {
    expect(APP).toContain('pendingBulkResult')
    expect(APP).toContain('skills-pending-bulk-result')
    expect(render).toContain('pendingBulkResultEl(pendingBulkResult)')
    expect(APP).toContain("t('skills.pending.bulk_item_failed'")
  })

  it.each([
    'skills.pending.bulk_select_all', 'skills.pending.bulk_pick', 'skills.pending.bulk_approve', 'skills.pending.bulk_result',
    'skills.pending.bulk_item_failed', 'skills.pending.confirm_bulk_approve', 'skills.pending.confirm_bulk_approve_title',
    'skills.pending.confirm_bulk_approve_ok',
  ])('%s is in both languages', (key) => {
    expect(HU).toContain(`'${key}':`)
    expect(EN).toContain(`'${key}':`)
  })
})
