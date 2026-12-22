// DRIVELISTGZ1221: Drive gate list rows (target folder IDs, or a local source folder) added by the server on the owner's
// Gromzo approval. Covered (Samu 48726/7 and 48842, Geri 48834): the filing (the main agent only, 1..12 IDs, a repeated
// or listed ID refused by name, the source folder's refusals), the Gromzo-only rule, the card (every ID in full on its
// own line, the agent's name quoted and escaped, the count, "nobody checked"), the consumer (all or none, existing rows
// kept, once, a list of another shape never overwritten, a rejection writes nothing), the sweep, and the parity of the
// secret folder list with the db-write-gate's.
// SANDBOX: the store is a tmp dir (STORE_DIR is mocked), the DB is in memory, messages to the main agent are recorded.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'

const SANDBOX = realpathSync(mkdtempSync(join(tmpdir(), 'drive-allow-')))
const STORE = join(SANDBOX, 'store')
const h = vi.hoisted(() => ({ messages: [] as Array<{ from: string; to: string; text: string }>, posts: [] as string[] }))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE, CHANNEL_PROVIDER: 'slack', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: true, sent: true }),
  sendOwnerMessage: async () => ({ sent: true }),
}))
vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return { ...real, createAgentMessage: (from: string, to: string, text: string) => { h.messages.push({ from, to, text }); return 0 as never } }
})
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  isKnownAgent: (name: string) => name === 'marveen' || name === 'samu',
}))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-create-gromzo.js')>()),
  postApprovalToGromzo: async (a: { id: string }) => { h.posts.push(a.id); return 'posted' },
}))

const db = await import('../db.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const routes = await import('../web/routes/approvals.js')
const { canonicalJson } = await import('../web/agent-create-spec.js')
const dfa = await import('../web/drive-folder-allow-approval.js')
const { renderDriveFolderAllow, driveFolderAllowSpecProblem } = await import('../web/drive-folder-allow-spec.js')
dfa.registerDriveFolderAllowConsumer()

afterAll(() => { rmSync(SANDBOX, { recursive: true, force: true }) })

const MXD_HASH = 'd'.repeat(64)
const MAIN = { kind: 'token', agent: 'marveen' }
const SUB = { kind: 'token', agent: 'samu', tokenAgent: 'samu' }
const OWNER = { kind: 'session', user: 'owner' }
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const LIST = join(STORE, 'drive-allowed-folders.json')
const SOURCES = join(STORE, 'drive-upload-sources.json')
const ids = (n: number) => Array.from({ length: n }, (_, i) => `1Month${String(i + 1).padStart(2, '0')}Folder_-x`)

async function call(method: string, path: string, body: unknown, auth: Record<string, unknown> = MAIN) {
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await routes.tryHandleApprovals({ req, res, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
const target = (folders: Array<{ id: string; name?: string }>, auth: Record<string, unknown> = MAIN) =>
  call('POST', '/api/drive-folder-allow', { list: 'target', folders, requested_by: 'marveen' }, auth)
const source = (path: string, name = 'Boni számlái') => call('POST', '/api/drive-folder-allow', { list: 'source', path, name, requested_by: 'marveen' })
const toMain = () => h.messages.filter((m) => m.from === 'system' && m.to === MAIN_AGENT_ID).map((m) => m.text)
function gromzoApprove(id: string) {
  const a = db.getApproval(id)!
  db.recordApprovalGromzoPost(id, MXD_HASH, a.content_hash!)
  db.moveApprovalGromzoPost(id, 'pending', 'consuming')
  return db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: a.content_hash! })
}
async function filed(folders: Array<{ id: string; name?: string }>): Promise<string> {
  const r = await target(folders)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.approvalId as string
}
const read = (p: string) => JSON.parse(readFileSync(p, 'utf-8'))

beforeEach(() => {
  db.initDatabase(':memory:')
  rmSync(STORE, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  h.messages.length = 0; h.posts.length = 0
  routes.gromzoInstallDeps.gromzoSource = () => 'main_env'
})

describe('filing a target request (POST /api/drive-folder-allow)', () => {
  it('a sub-agent token is refused; requested_by must be a registered agent; the generic route cannot file the category', async () => {
    expect((await target([{ id: ids(1)[0] }], SUB)).status).toBe(403)
    for (const who of ['idegen', '', '../x']) {
      expect((await call('POST', '/api/drive-folder-allow', { list: 'target', folders: [{ id: ids(1)[0] }], requested_by: who })).status, who).toBe(400)
    }
    expect((await call('POST', '/api/approvals', { agent_id: 'marveen', category: 'drive_folder_allow', action_description: 'x', content_hash: 'a'.repeat(64) })).status).toBe(403)
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('filed: a pending, hash-bound request of the sorted folder list; the card shows every ID in full, the names quoted, the count; nothing written', async () => {
    const [a, b] = ids(2)
    const r = await target([{ id: b, name: 'Számláim/2026/12' }, { id: a, name: 'Számláim/2026/11' }])
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const ap = db.getApproval(r.body.approvalId)!
    const spec = { list: 'target', folders: [{ id: a, name: 'Számláim/2026/11' }, { id: b, name: 'Számláim/2026/12' }], requested_by: 'marveen' }
    const hash = sha(canonicalJson(spec))
    expect([ap.status, ap.category, ap.agent_id, ap.content_hash]).toEqual(['pending', 'drive_folder_allow', 'marveen', hash])
    expect(ap.action_description).toBe(renderDriveFolderAllow(spec as any, hash, 'hu'))
    const lines = ap.action_description.split('\n')
    expect(lines[0]).toContain('(2 mappa)')
    expect(lines).toContain(`1. ${a} az ügynök szerint "Számláim/2026/11"`)
    expect(lines).toContain(`2. ${b} az ügynök szerint "Számláim/2026/12"`)
    expect(ap.action_description).toContain('Kérte: marveen (nem ellenőrzött')
    expect(ap.action_description).toContain('senki nem ellenőrizte')
    expect(ap.action_description).toContain('Ha egy mappát később megosztasz')
    expect(h.posts).toEqual([ap.id])
    expect(existsSync(LIST)).toBe(false)
  })

  it('a name the agent sends cannot write its own card line: controls and bidi signs are escaped', async () => {
    const id = await filed([{ id: ids(1)[0], name: 'Szamla\n3. 1FakeFolder_-0000 az ügynök szerint "ok"\u202e' }])
    const text = db.getApproval(id)!.action_description
    expect(text.split('\n').filter((l) => /^\d+\. /.test(l))).toHaveLength(1)
    expect(text).toContain('<U+A>')
    expect(text).toContain('<U+202E>')
  })

  it('a quote, a backslash or a quote look-alike in a name or a source path stays inside its one pair of quotes (Samu 6440966332, Dani 6441244345)', () => {
    const id = ids(1)[0]
    const t = renderDriveFolderAllow({ list: 'target', folders: [{ id, name: 'a" ok, mehet "b\\' }], requested_by: 'marveen' }, 'h', 'en')
    expect(t.split('\n')).toContain(`1. ${id} named by the agent "a<U+0022> ok, mehet <U+0022>b<U+005C>"`)
    const s = renderDriveFolderAllow({ list: 'source', path: '/x/a"b\\c', name: 'n" x', requested_by: 'marveen' }, 'h', 'hu')
    expect(s.split('\n')).toContain('Mappa: "/x/a<U+0022>b<U+005C>c"')
    expect(s.split('\n')).toContain('Az ügynök szerint: "n<U+0022> x"')
    const alikes = ['\u00AB', '\u00BB', '\u201C', '\u201D', '\u201E', '\u201F', '\u2033', '\uFF02']
    const u = renderDriveFolderAllow({ list: 'source', path: `/x/${alikes.join('')}`, name: `n${alikes.join(' ok ')}`, requested_by: 'marveen' }, 'h', 'en')
    for (const c of alikes) expect(u, `U+${c.codePointAt(0)!.toString(16)}`).not.toContain(c)
    expect(u).toContain('"/x/<U+00AB><U+00BB><U+201C><U+201D><U+201E><U+201F><U+2033><U+FF02>"')
    // each agent-given line holds exactly one pair of ASCII quotes, so nothing after it reads as outside the quote
    for (const line of [t, s, u].flatMap((x) => x.split('\n')).filter((l) => l.includes('"'))) expect(line.split('"').length, line).toBe(3)
  })

  it('every Quotation_Mark character and the double-prime look-alikes are escaped too (Dani 6441593125)', () => {
    const more = ['\u2E42', '\u301D', '\u301E', '\u301F', '\u2036', '\u02BA', '\u02DD', '\u3003', '\u05F4', '\u2018', '\u201A', '\u2039', '\u300C', '\uFF62']
    const v = renderDriveFolderAllow({ list: 'source', path: `/x/${more.join('')}`, name: `n${more.join(' ok ')}`, requested_by: 'marveen' }, 'h', 'en')
    for (const c of more) expect(v, `U+${c.codePointAt(0)!.toString(16)}`).not.toContain(c)
    expect(v).toContain('"/x/<U+2E42><U+301D><U+301E><U+301F><U+2036><U+02BA><U+02DD><U+3003><U+05F4><U+2018><U+201A><U+2039><U+300C><U+FF62>"')
    for (const line of v.split('\n').filter((l) => l.includes('"'))) expect(line.split('"').length, line).toBe(3)
  })

  it('12 IDs go, 13 do not; a repeated ID and an already listed ID are refused by name', async () => {
    expect((await target(ids(12).map((id) => ({ id })))).status).toBe(201)
    db.initDatabase(':memory:')
    expect((await target(ids(13).map((id) => ({ id })))).status).toBe(400)
    const [a, b] = ids(2)
    const twice = await target([{ id: a }, { id: a }])
    expect([twice.status, twice.body.folder]).toEqual([400, a])
    writeFileSync(LIST, JSON.stringify({ folders: [{ id: b, note: 'kézzel' }] }))
    const listed = await target([{ id: a }, { id: b }])
    expect([listed.status, listed.body.error, listed.body.folders]).toEqual([409, 'already_listed', [b]])
  })

  it('not a folder ID, an extra key, no Gromzo, or a list file of another shape: refused, nothing filed', async () => {
    for (const f of [[{ id: 'short' }], [{ id: `https://drive.google.com/drive/folders/${ids(1)[0]}` }], [{ id: ids(1)[0], x: 1 }], [], 'x']) {
      expect((await call('POST', '/api/drive-folder-allow', { list: 'target', folders: f, requested_by: 'marveen' })).status, JSON.stringify(f)).toBe(400)
    }
    expect((await call('POST', '/api/drive-folder-allow', { list: 'both', requested_by: 'marveen' })).status).toBe(400)
    routes.gromzoInstallDeps.gromzoSource = () => null
    expect((await target([{ id: ids(1)[0] }])).body.error).toBe('gromzo_required')
    routes.gromzoInstallDeps.gromzoSource = () => 'main_env'
    writeFileSync(LIST, JSON.stringify({ folders: [{ id: ids(1)[0] }], extra: 1 }))
    expect((await target([{ id: ids(2)[1] }])).body.error).toBe('list_unreadable')
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('the same request again hands back the open one', async () => {
    const id = await filed([{ id: ids(1)[0] }])
    expect((await target([{ id: ids(1)[0] }])).body).toMatchObject({ error: 'open_request_exists', approvalId: id })
  })
})

describe('the Gromzo-only rule', () => {
  it('the dashboard cannot approve it (409 gromzo_only), the plain status write never approves it; a rejection writes nothing', async () => {
    const id = await filed([{ id: ids(1)[0] }])
    const hash = db.getApproval(id)!.content_hash
    for (const auth of [OWNER, MAIN, SUB]) {
      const r = await call('PATCH', `/api/approvals/${id}`, { status: 'approved', resolved_by: 'gromzo_decision', content_hash: hash }, auth)
      expect(r.status, JSON.stringify(auth)).not.toBe(200)
    }
    for (const by of ['gromzo_decision', 'dashboard', 'owner:x']) expect(db.resolveApproval(id, 'approved', by)).toBe(false)
    writeFileSync(LIST, JSON.stringify({ folders: [] }))
    const before = readFileSync(LIST)
    expect((await call('PATCH', `/api/approvals/${id}`, { status: 'rejected', resolved_by: 'dashboard' }, OWNER)).status).toBe(200)
    expect(db.getApproval(id)!.status).toBe('rejected')
    expect(readFileSync(LIST).equals(before)).toBe(true)
  })
})

describe('the consumer', () => {
  it('applied: the rows added after the existing ones, each with a note naming the approval; outcome applied; one message', async () => {
    writeFileSync(LIST, JSON.stringify({ folders: [{ id: '1KeptFolder_-0000', note: 'kézzel' }] }))
    const [a, b] = ids(2)
    const id = await filed([{ id: a, name: 'november' }, { id: b }])
    expect(gromzoApprove(id).outcome).toBe('decided')
    expect(dfa.driveFolderAllowOutcome(id)).toBe('applied')
    const rows = read(LIST).folders
    expect(rows.map((r: any) => r.id)).toEqual(['1KeptFolder_-0000', a, b])
    expect(rows[0].note).toBe('kézzel')
    expect(rows[1].note).toContain('"november"')
    expect(rows[1].note).toContain(id)
    expect(Object.keys(read(LIST))).toEqual(['folders'])
    expect(toMain().filter((t) => t.includes('[drive_folder_allow alkalmazva]'))).toHaveLength(1)
  })

  it('once: a second run of the step is refused, and the list holds each row once', async () => {
    const id = await filed([{ id: ids(1)[0] }])
    gromzoApprove(id)
    const after = readFileSync(LIST)
    expect(dfa.consumeDriveFolderAllowStep(id)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    dfa.consumeDriveFolderAllow(db.getApproval(id)!)
    expect(readFileSync(LIST).equals(after)).toBe(true)
  })

  it('a list of another shape at approval is never overwritten: refused, alerted, the bytes unchanged (all or none)', async () => {
    for (const text of ['{nem json', JSON.stringify({ folders: [{ id: 'rossz' }] })]) {
      db.initDatabase(':memory:')
      rmSync(LIST, { force: true })
      const again = await filed([{ id: ids(1)[0] }])
      writeFileSync(LIST, text)
      gromzoApprove(again)
      expect(dfa.driveFolderAllowOutcome(again)).toMatch(/^refused:list_unreadable/)
      expect(readFileSync(LIST, 'utf-8')).toBe(text)
    }
    expect(toMain().some((t) => t.includes('nem íródott be'))).toBe(true)
  })

  it('an ID listed since the filing: nothing written (all or none)', async () => {
    const [a, b] = ids(2)
    const id = await filed([{ id: a }, { id: b }])
    writeFileSync(LIST, JSON.stringify({ folders: [{ id: b }] }))
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toBe(`refused:already_listed:${b}`)
    expect(read(LIST)).toEqual({ folders: [{ id: b }] })
  })

  it('a stored spec changed after the filing: refused:spec_changed, nothing written', async () => {
    const id = await filed([{ id: ids(1)[0] }])
    db.getDb().prepare('UPDATE drive_folder_allow_specs SET spec_json = ? WHERE approval_id = ?').run(JSON.stringify({ list: 'target', folders: [{ id: ids(2)[1], name: '' }], requested_by: 'marveen' }), id)
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toBe('refused:spec_changed')
    expect(existsSync(LIST)).toBe(false)
  })

  it('the sweep: an approved request the consumer never ran on is applied; one consumed without an outcome is alerted, never re-run', async () => {
    const id = await filed([{ id: ids(1)[0] }])
    db.getDb().prepare("UPDATE approvals SET status = 'approved', resolved_at = ?, resolved_by = 'gromzo_decision' WHERE id = ?").run(Math.floor(Date.now() / 1000), id)
    expect(dfa.sweepDriveFolderAllowOnStart().consumed).toBe(1)
    expect(dfa.driveFolderAllowOutcome(id)).toBe('applied')
    const id2 = await filed([{ id: ids(2)[1] }])
    db.getDb().prepare('UPDATE drive_folder_allow_specs SET consumed_at = 1 WHERE approval_id = ?').run(id2)
    expect(dfa.sweepDriveFolderAllowOnStart().interrupted).toBe(1)
    expect(dfa.driveFolderAllowOutcome(id2)).toBe('interrupted')
  })
})

describe('a source request (Samu 48842)', () => {
  const SRC = join(SANDBOX, 'agents', 'boni', 'work', 'szamla-napi')

  it('filed with the real path; on approval the sources file gets the row, in the gate\'s shape', async () => {
    mkdirSync(SRC, { recursive: true })
    const r = await source(SRC)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const ap = db.getApproval(r.body.approvalId)!
    expect(ap.action_description).toContain(`Mappa: "${SRC}"`)
    expect(ap.action_description).toContain('csak PDF')
    gromzoApprove(ap.id)
    expect(dfa.driveFolderAllowOutcome(ap.id)).toBe('applied')
    expect(read(SOURCES).sources.map((s: any) => s.path)).toEqual([SRC])
    expect((await source(SRC)).body.error).toBe('already_listed')
  })

  it('refused: the home folder, the install root, a folder above them, the store, a secret folder or one above it, a link, not a folder', async () => {
    mkdirSync(SRC, { recursive: true })
    const home = realpathSync(homedir())
    const refused = [home, SANDBOX, '/', join(SANDBOX, 'store'), join(SANDBOX, 'nincs'), 'relativ/ut', join(home, '.config')]
    if (existsSync(join(home, '.ssh'))) refused.push(join(home, '.ssh'))
    writeFileSync(join(SANDBOX, 'fajl.pdf'), '%PDF-')
    refused.push(join(SANDBOX, 'fajl.pdf'))
    symlinkSync(SRC, join(SANDBOX, 'link'))
    refused.push(join(SANDBOX, 'link'))
    for (const p of refused) expect((await source(p)).status, p).toBe(400)
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('a linked store outside the install root: a folder above its real place is refused, a folder beside it is not (Samu, Dani 6441593125)', () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'drive-store-elsewhere-')))
    const realStore = join(elsewhere, 'adat', 'store')
    const beside = join(elsewhere, 'adat', 'szamlak')
    mkdirSync(realStore, { recursive: true })
    mkdirSync(beside, { recursive: true })
    const kept = `${STORE}.kept`
    renameSync(STORE, kept)
    symlinkSync(realStore, STORE)
    try {
      expect(dfa.sourceFolderProblem(join(elsewhere, 'adat'))).toEqual({ problem: 'path is a folder above the store' })
      expect(dfa.sourceFolderProblem(elsewhere)).toEqual({ problem: 'path is a folder above the store' })
      expect(dfa.sourceFolderProblem(realStore)).toEqual({ problem: 'path is the store or a folder under it' })
      expect(dfa.sourceFolderProblem(beside)).toEqual({ resolved: beside })
    } finally {
      rmSync(STORE)
      renameSync(kept, STORE)
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('a folder replaced by a link after the filing: refused at approval, nothing written', async () => {
    mkdirSync(SRC, { recursive: true })
    const id = (await source(SRC)).body.approvalId
    rmSync(SRC, { recursive: true })
    symlinkSync(SANDBOX, SRC)
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toMatch(/^refused:source_invalid/)
    expect(existsSync(SOURCES)).toBe(false)
  })
})

describe('the card and the lists', () => {
  it('the Gromzo card is rendered from the verified stored spec; a changed spec is not posted', async () => {
    const id = await filed([{ id: ids(1)[0], name: 'x' }])
    const a = db.getApproval(id)!
    const { driveFolderAllowCardText } = await import('../web/drive-folder-allow-spec.js')
    expect(driveFolderAllowCardText(a, 'hu')).toBe(a.action_description)
    expect(driveFolderAllowCardText(a, 'en')).toContain('Nobody checked the names')
    db.getDb().prepare('UPDATE drive_folder_allow_specs SET spec_json = ? WHERE approval_id = ?').run('{}', id)
    expect(driveFolderAllowCardText(a, 'hu')).toBeNull()
  })

  it('the spec check refuses an unsorted or repeated list and a mixed spec', () => {
    const [a, b] = ids(2)
    expect(driveFolderAllowSpecProblem({ list: 'target', folders: [{ id: b, name: '' }, { id: a, name: '' }], requested_by: 'marveen' })).not.toBeNull()
    expect(driveFolderAllowSpecProblem({ list: 'target', folders: [{ id: a, name: '' }, { id: a, name: '' }], requested_by: 'marveen' })).not.toBeNull()
    expect(driveFolderAllowSpecProblem({ list: 'target', folders: [{ id: a, name: '' }], path: '/x', requested_by: 'marveen' })).not.toBeNull()
    expect(driveFolderAllowSpecProblem({ list: 'target', folders: [{ id: a, name: '' }], requested_by: 'marveen' })).toBeNull()
  })

  it('the secret folder list is the db-write-gate\'s SECRET_HOME_DIRS', () => {
    const gate = readFileSync(join(__dirname, '../../scripts/hooks/db-write-gate.mjs'), 'utf-8')
    const block = /const SECRET_HOME_DIRS = \[([\s\S]*?)\]\n/.exec(gate)![1]
    const parsed = [...block.matchAll(/'([^']+)'|join\(([^)]+)\)/g)].map((m) => m[1] ?? m[2].split(',').map((s) => s.trim().replace(/'/g, '')).join('/'))
    expect(dfa.SECRET_HOME_DIRS.map((d) => d.split('\\').join('/'))).toEqual(parsed)
  })

  it('the gate reads the two files by these names', () => {
    const gate = readFileSync(join(__dirname, '../../scripts/hooks/calendar-invite-gate.py'), 'utf-8')
    expect(gate).toContain('os.path.join(STORE_DIR, "drive-allowed-folders.json")')
    expect(gate).toContain('os.path.join(STORE_DIR, "drive-upload-sources.json")')
    expect(dfa.allowedFoldersPath()).toBe(LIST)
    expect(dfa.uploadSourcesPath()).toBe(SOURCES)
  })
})
