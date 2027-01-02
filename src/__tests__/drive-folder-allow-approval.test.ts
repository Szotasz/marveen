// DRIVELISTGZ1221: Drive gate list rows (target folder IDs, or a local source folder) added by the server on the owner's
// Gromzo approval. Covered (Samu 48726/7 and 48842, Geri 48834): the filing (the main agent only, 1..12 IDs, a repeated
// or listed ID refused by name, the source folder's refusals), the Gromzo-only rule, the card (every ID in full on its
// own line, the agent's name quoted and escaped, the count, "nobody checked"), the consumer (all or none, existing rows
// kept, once, a list of another shape never overwritten, a rejection writes nothing), the sweep, and the parity of the
// secret folder list with the db-write-gate's.
// SANDBOX: the store is a tmp dir (STORE_DIR is mocked), the DB is in memory, messages to the main agent are recorded.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
// @ts-expect-error -- plain .mjs hook script, no types
import { gateDecision } from '../../scripts/hooks/db-write-gate.mjs'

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
const SECRETS = join(STORE, 'upload-secret-folders.json')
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
      expect(dfa.secretFolderProblem(realStore)).toEqual({ problem: 'no upload may come from this folder already' })
      expect(dfa.secretFolderProblem(beside)).toEqual({ resolved: beside })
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

// GSECRETLOCALLIST1220 (Marveen 109376): this machine's own secret folders. Judged by the real gate (db-write-gate.mjs)
// on the file the server wrote, on an upload AND on an attachment.
describe('a secret request (GSECRETLOCALLIST1220)', () => {
  // the machine's own folders are outside the install (a secret folder inside it is refused); its name is a prefix of theirs
  const HOME = `${SANDBOX}-home`
  const VAULT = join(HOME, 'bank-keys')
  const VPS = join(HOME, 'vps-keys')
  const CERT = join(VAULT, 'deep', 'cert.txt')
  const WORK = join(SANDBOX, 'agents', 'boni', 'work', 'a.pdf')
  const secret = (folders: unknown, extra: Record<string, unknown> = {}) => call('POST', '/api/drive-folder-allow', { list: 'secret', folders, requested_by: 'marveen', ...extra })
  const secretFiled = async (...paths: string[]): Promise<string> => {
    const r = await secret(paths.map((path) => ({ path })))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return r.body.approvalId as string
  }
  const SENDS: Array<[string, (p: string) => Record<string, unknown>]> = [
    ['mcp__google-drive__uploadFile', (p) => ({ localPath: p, parentFolderId: ids(1)[0] })],
    ['mcp__google-drive__insertLocalImage', (p) => ({ documentId: 'd', localImagePath: p })],
    ['mcp__server-gmail-autoauth-mcp__send_email', (p) => ({ to: ['a@b.hu'], subject: 's', body: 'Szia.', attachments: [p] })],
    ['mcp__server-gmail-autoauth-mcp__draft_email', (p) => ({ to: ['a@b.hu'], subject: 's', body: 'Szia.', attachments: [p] })],
    ['mcp__plugin_slack-channel_slack__reply', (p) => ({ chat_id: '1', text: 'Kesz.', files: [p] })],
  ]
  const denied = (p: string, want: boolean) => {
    for (const [tool, input] of SENDS) for (const subAgent of [false, true]) {
      expect(gateDecision(tool, input(p), { root: SANDBOX, cwd: SANDBOX, projectDir: SANDBOX, subAgent }).deny, `${tool} ${subAgent} ${p}`).toBe(want)
    }
  }
  const builtInHolds = () => { for (const p of [join(STORE, '.vault-key'), join(homedir(), '.ssh', 'config'), join(homedir(), '.aws', 'credentials'), join(SANDBOX, '.env')]) denied(p, true) }
  beforeEach(() => {
    rmSync(HOME, { recursive: true, force: true })
    for (const d of [join(VAULT, 'deep'), VPS, join(SANDBOX, 'agents', 'boni', 'work'), join(SANDBOX, 'workspace')]) mkdirSync(d, { recursive: true })
    writeFileSync(CERT, 'x')
  })
  afterAll(() => { rmSync(HOME, { recursive: true, force: true }) })

  it('two folders in one request: one card with both paths; nothing banned before the approval, both after it, on an upload and an attachment', async () => {
    const r = await secret([{ path: VPS, name: 'VPS-kulcsok' }, { path: VAULT }])
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const ap = db.getApproval(r.body.approvalId)!
    const spec = { list: 'secret', folders: [{ path: VAULT, name: '' }, { path: VPS, name: 'VPS-kulcsok' }], requested_by: 'marveen' }
    expect([ap.status, ap.content_hash]).toEqual(['pending', sha(canonicalJson(spec))])
    const lines = ap.action_description.split('\n')
    expect(lines[0]).toContain('(2 mappa)')
    expect(lines).toContain(`1. "${VAULT}"`)
    expect(lines).toContain(`2. "${VPS}" az ügynök szerint "VPS-kulcsok"`)
    expect(ap.action_description).toContain('Kérte: marveen (nem ellenőrzött')
    expect(ap.action_description).toContain('csak szigorít')
    denied(CERT, false)
    gromzoApprove(ap.id)
    expect(dfa.driveFolderAllowOutcome(ap.id)).toBe('applied')
    expect(Object.keys(read(SECRETS))).toEqual(['folders'])
    expect(read(SECRETS).folders.map((f: any) => f.path)).toEqual([VAULT, VPS])
    expect(read(SECRETS).folders[1].note).toContain(ap.id)
    expect([existsSync(LIST), existsSync(SOURCES)]).toEqual([false, false])
    denied(CERT, true)
    denied(join(VPS, 'k.txt'), true)
    denied(WORK, false)
    builtInHolds()
    expect(toMain().filter((t) => t.includes('store/upload-secret-folders.json'))).toHaveLength(1)
  })

  it('a second request keeps the rows already there', async () => {
    writeFileSync(SECRETS, JSON.stringify({ folders: [{ path: VAULT, note: 'kézzel' }] }))
    gromzoApprove(await secretFiled(VPS))
    expect(read(SECRETS).folders.map((f: any) => f.path)).toEqual([VAULT, VPS])
    expect(read(SECRETS).folders[0].note).toBe('kézzel')
    denied(CERT, true)
  })

  it('refused at filing: an empty or bad entry, not an existing plain folder, the home, the install, a folder above them, one banned already', async () => {
    writeFileSync(join(HOME, 'f.txt'), 'x')
    symlinkSync(VAULT, join(HOME, 'link'))
    const home = realpathSync(homedir())
    const paths = ['', ' ', '.', 'relativ/ut', '~', '/', home, SANDBOX, join(home, '..'), join(SANDBOX, 'nincs'), join(HOME, 'f.txt'),
      join(HOME, 'link'), STORE, `${VAULT}\nx`]
    if (existsSync(join(home, '.ssh'))) paths.push(join(home, '.ssh'))
    for (const p of paths) expect((await secret([{ path: VPS }, { path: p }])).status, JSON.stringify(p)).toBe(400)
    for (const f of [[], 'x', null, [null], [7], [{}], [{ path: 7 }], [{ path: VAULT, name: 7 }], [{ path: VAULT, x: 1 }], [{ path: VAULT }, { path: `${VAULT}/` }],
      Array.from({ length: 13 }, () => ({ path: VAULT }))]) expect((await secret(f)).status, JSON.stringify(f)).toBe(400)
    expect((await secret([{ path: VAULT }], { path: VAULT })).status).toBe(400)
    writeFileSync(SECRETS, JSON.stringify({ folders: [{ path: VAULT }] }))
    for (const p of [VAULT, join(VAULT, 'deep')]) expect((await secret([{ path: p }])).body.error, p).toContain('already')
    expect(db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get()).toEqual({ n: 0 })
  })

  // Samu 50503: such a row would stop every delivery from the install, and nothing in the app takes it off again
  it('a folder inside the install is refused: agents, an agent\'s work folder, workspace; as a source it is still fine', async () => {
    const work = join(SANDBOX, 'agents', 'boni', 'work')
    for (const p of [join(SANDBOX, 'agents'), work, join(SANDBOX, 'workspace')]) {
      const r = await secret([{ path: VAULT }, { path: p }])
      expect([r.status, r.body.error], p).toEqual([400, 'path is inside the install: the agents could deliver nothing from it'])
    }
    expect((await source(work)).status).toBe(201)
    await secretFiled(VAULT, VPS)
  })

  // Marveen 109376 (1): an approved entry that is broken or empty must not weaken the built-in set
  it('a stored spec that is broken or empty at approval writes nothing, and the bans before it hold', async () => {
    const forge = (folders: unknown) => canonicalJson({ list: 'secret', folders, requested_by: 'marveen' })
    const bad = ['{}', 'null', '', '{nem json', forge([]), forge([{ path: '', name: '' }]), forge([{ path: 'work', name: '' }]), forge([{ path: '/', name: '' }]),
      forge([{ path: SANDBOX, name: '' }]), forge([{ path: join(SANDBOX, 'agents'), name: '' }]), forge([{ path: VPS, name: '' }, { path: '', name: '' }])]
    for (const text of bad) {
      db.initDatabase(':memory:')
      writeFileSync(SECRETS, JSON.stringify({ folders: [{ path: VAULT }] }))
      const before = readFileSync(SECRETS)
      const id = await secretFiled(VPS)
      // the hash moved along with the text, so the refusal is the content's, not the hash's
      db.getDb().prepare('UPDATE drive_folder_allow_specs SET spec_json = ?, content_hash = ? WHERE approval_id = ?').run(text, sha(text), id)
      db.getDb().prepare('UPDATE approvals SET content_hash = ? WHERE id = ?').run(sha(text), id)
      gromzoApprove(id)
      expect(dfa.driveFolderAllowOutcome(id), text).toMatch(/^refused:/)
      expect(readFileSync(SECRETS).equals(before), text).toBe(true)
      builtInHolds()
      denied(CERT, true)
      denied(WORK, false)
    }
  })

  it('a list of another shape is never overwritten: no request on it, and one approved meanwhile is refused', async () => {
    for (const text of ['{nem json', JSON.stringify({ folders: [{ path: 'work' }] }), JSON.stringify({ folders: [{ path: VAULT }], x: 1 })]) {
      db.initDatabase(':memory:')
      rmSync(SECRETS, { force: true })
      const id = await secretFiled(VPS)
      writeFileSync(SECRETS, text)
      expect((await secret([{ path: VAULT }])).status, text).toBe(400)
      gromzoApprove(id)
      expect(dfa.driveFolderAllowOutcome(id), text).toMatch(/^refused:/)
      expect(readFileSync(SECRETS, 'utf-8')).toBe(text)
      builtInHolds()
    }
  })

  it('a folder replaced by a link or removed after the filing: refused at approval, nothing written', async () => {
    const id = await secretFiled(VAULT, VPS)
    rmSync(VPS, { recursive: true })
    symlinkSync(VAULT, VPS)
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toMatch(/^refused:secret_invalid/)
    expect(existsSync(SECRETS)).toBe(false)
  })

  // Marveen 109376 (2): on the upload gate and on the attachment path alike
  it('a source request on a listed secret folder, inside it or above it is refused; a source row there anyway sends nothing out', async () => {
    gromzoApprove(await secretFiled(VAULT))
    for (const p of [VAULT, join(VAULT, 'deep'), HOME]) {
      const r = await source(p)
      expect([r.status, r.body.error], p).toEqual([400, 'path is a secret folder, inside one, or holds one'])
    }
    expect((await source(VPS)).status).toBe(201)
    writeFileSync(SOURCES, JSON.stringify({ sources: [{ path: VAULT }] }))
    denied(CERT, true)
  })

  it('a source request filed before the folder joined the secret list is refused at approval', async () => {
    const r = await source(VAULT)
    expect(r.status).toBe(201)
    gromzoApprove(await secretFiled(VAULT))
    gromzoApprove(r.body.approvalId)
    expect(dfa.driveFolderAllowOutcome(r.body.approvalId)).toBe('refused:source_invalid:path is a secret folder, inside one, or holds one')
    expect(existsSync(SOURCES)).toBe(false)
  })

  it('no source is taken while the secret list cannot be read', async () => {
    writeFileSync(SECRETS, '{nem json')
    expect((await source(VPS)).body.error).toContain('cannot be read')
  })

  // a case-insensitive volume (macOS) opens the same folder under another case; elsewhere that path does not exist
  it('another letter case of a listed or built-in secret folder is no way in', async () => {
    gromzoApprove(await secretFiled(VAULT))
    expect((await source(join(HOME, 'BANK-KEYS'))).status).toBe(400)
    if (existsSync(join(homedir(), '.ssh'))) expect((await source(join(homedir(), '.SSH'))).status).toBe(400)
  })
})

// DRIVELISTLEVETEL1224 (Samu 115040): rows taken off the target or the source list, on the same Gromzo approval.
describe('a removal request ("op": "remove")', () => {
  const [A, B, C] = ids(3)
  const NOTE = '"november" (Gromzo-jóváhagyás 0f0e0d0c-1111-4222-8333-444455556666, 2026-12-01)'
  const remove = (body: Record<string, unknown>, auth: Record<string, unknown> = MAIN) => call('POST', '/api/drive-folder-allow', { op: 'remove', requested_by: 'marveen', ...body }, auth)
  const targetOff = (...off: string[]) => remove({ list: 'target', folders: off.map((id) => ({ id })) })
  const removalFiled = async (r: Promise<{ status: number; body: any }>): Promise<string> => {
    const got = await r
    expect(got.status, JSON.stringify(got.body)).toBe(201)
    return got.body.approvalId as string
  }
  const put = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data))
  const filedCount = () => (db.getDb().prepare('SELECT COUNT(*) AS n FROM approvals').get() as { n: number }).n
  /** The real gate's answer, on the lists the server wrote. */
  const gateLists = () => JSON.parse(execFileSync('python3', ['-c', [
    'import importlib.util, json, sys',
    's = importlib.util.spec_from_file_location("g", sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)',
    'g.ALLOWED_FOLDERS_PATH, g.UPLOAD_SOURCES_PATH, g.OVERRIDES_PATH = sys.argv[2:5]',
    'print(json.dumps({f: g.gdrive_verdict("createTextFile", {"name": "a.txt", "content": "x", "parentFolderId": f})[0] for f in sys.argv[5:]}))',
  ].join('\n'), join(__dirname, '../../scripts/hooks/calendar-invite-gate.py'), LIST, SOURCES, join(STORE, 'config-overrides.json'), A, B, C], { encoding: 'utf-8' }))

  it('filed: the card names each folder with its address and its name on the list, and what changes; nothing written before the approval', async () => {
    put(LIST, { folders: [{ id: A, note: NOTE }, { id: B, note: 'kézzel' }, { id: C }] })
    const before = readFileSync(LIST)
    const ap = db.getApproval(await removalFiled(targetOff(C, A, B)))!
    const spec = { op: 'remove', list: 'target', rows: [{ key: A, name: 'november' }, { key: B, name: 'kézzel' }, { key: C, name: '' }], list_sha256: sha(before.toString()), requested_by: 'marveen' }
    expect([ap.status, ap.category, ap.content_hash]).toEqual(['pending', 'drive_folder_allow', sha(canonicalJson(spec))])
    const lines = ap.action_description.split('\n')
    expect(lines[0]).toBe('Drive-mappák levétele az engedett listáról (3 mappa)')
    expect(lines).toContain(`1. https://drive.google.com/drive/folders/${A} a listán így szerepel: "november"`)
    expect(lines).toContain(`2. https://drive.google.com/drive/folders/${B} a listán így szerepel: "kézzel"`)
    expect(lines).toContain(`3. https://drive.google.com/drive/folders/${C}`)
    expect(ap.action_description).toContain('csak a te jóváhagyásoddal tehetnek új fájlt')
    expect(ap.action_description).toContain('Kivétel a beállított munkamappád')
    // DRIVEALTALANOS1229, step 2: taking a folder off does not close it while it is inside an allowed one
    expect(ap.action_description).toContain('(DRIVE_WORK_WITHOUT_ASKING: subfolders), kivétel az a mappa is, amelyik egy engedett mappa vagy a munkamappád alatt van.')
    expect(readFileSync(LIST).equals(before)).toBe(true)
    const { driveFolderAllowCardText, driveFolderRemoveTitle, verifiedDriveFolderAllow } = await import('../web/drive-folder-allow-spec.js')
    expect(driveFolderAllowCardText(ap, 'hu')).toBe(ap.action_description)
    expect(driveFolderRemoveTitle(verifiedDriveFolderAllow(ap), 'hu')).toBe('Mappa levétele a Drive-listáról')
    expect(driveFolderRemoveTitle({ list: 'target', folders: [{ id: A, name: '' }], requested_by: 'marveen' }, 'hu')).toBeNull()
  })

  it('a folder added on an approval comes off on another one, and the gate asks for it again; the other rows stay as they were', async () => {
    put(LIST, { folders: [{ id: B, note: 'kézzel' }] })
    gromzoApprove(await filed([{ id: A, name: 'próba' }]))
    expect(gateLists()).toEqual({ [A]: 'pass', [B]: 'pass', [C]: 'ask' })
    const id = await removalFiled(targetOff(A))
    expect(db.getApproval(id)!.action_description).toContain('a listán így szerepel: "próba"')
    h.messages.length = 0
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toBe('applied')
    expect(read(LIST)).toEqual({ folders: [{ id: B, note: 'kézzel' }] })
    expect(gateLists()).toEqual({ [A]: 'ask', [B]: 'pass', [C]: 'ask' })
    expect(toMain()).toEqual([expect.stringContaining('1 mappát levett a store/drive-allowed-folders.json listáról')])
  })

  it('the last row off leaves an empty list the server reads and the gate asks on', async () => {
    put(LIST, { folders: [{ id: A }] })
    gromzoApprove(await removalFiled(targetOff(A)))
    expect(read(LIST)).toEqual({ folders: [] })
    expect(gateLists()[A]).toBe('ask')
    expect((await target([{ id: A }])).status).toBe(201)
  })

  it('the secret list has no removal: refused at filing, and a stored one with a good hash is refused at approval', async () => {
    const VAULT = `${SANDBOX}-home/bank-keys`
    put(SECRETS, { folders: [{ path: VAULT }] })
    put(SOURCES, { sources: [{ path: '/x/munka' }] })
    const before = readFileSync(SECRETS)
    for (const body of [{ list: 'secret', folders: [{ path: VAULT }] }, { list: 'secret', folders: [{ id: VAULT }] }, { list: 'secret', path: VAULT }]) {
      const r = await remove(body)
      expect([r.status, r.body.error]).toEqual([400, 'secret_list_no_removal'])
    }
    expect(filedCount()).toBe(0)
    const id = await removalFiled(remove({ list: 'source', path: '/x/munka' }))
    const text = canonicalJson({ op: 'remove', list: 'secret', rows: [{ key: VAULT, name: '' }], list_sha256: sha(before.toString()), requested_by: 'marveen' })
    db.getDb().prepare('UPDATE drive_folder_allow_specs SET spec_json = ?, content_hash = ? WHERE approval_id = ?').run(text, sha(text), id)
    db.getDb().prepare('UPDATE approvals SET content_hash = ? WHERE id = ?').run(sha(text), id)
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toBe('refused:spec_invalid')
    expect(readFileSync(SECRETS).equals(before)).toBe(true)
    expect(read(SOURCES)).toEqual({ sources: [{ path: '/x/munka' }] })
  })

  it('a row that is not on the list, or not exactly so: refused by name, nothing filed', async () => {
    put(LIST, { folders: [{ id: A }] })
    put(SOURCES, { sources: [{ path: '/x/munka' }] })
    const r = await targetOff(A, B)
    expect([r.status, r.body.error, r.body.folders]).toEqual([409, 'not_listed', [B]])
    for (const id of [` ${A}`, A.toLowerCase(), A.slice(0, -1)]) expect((await targetOff(id)).body.error, id).toBe('not_listed')
    for (const path of ['/x/munka/', '/x/Munka', '/x/munka/al', '/x']) expect((await remove({ list: 'source', path })).body.error, path).toBe('not_listed')
    rmSync(LIST)
    expect((await targetOff(A)).body.error).toBe('not_listed')
    expect(filedCount()).toBe(0)
  })

  it('a request of another shape, a sub-agent token or no Gromzo: refused, nothing filed', async () => {
    put(LIST, { folders: ids(13).map((id) => ({ id })) })
    put(SOURCES, { sources: [{ path: '/x/munka' }] })
    for (const body of [{ op: 'add', list: 'target', folders: [{ id: A }] }, { op: null, list: 'target', folders: [{ id: A }] }, { list: 'target', folders: [] }, { list: 'target', folders: [{ id: A }, { id: A }] },
      { list: 'target', folders: ids(13).map((id) => ({ id })) }, { list: 'target', folders: [{ id: A, name: 'x' }] }, { list: 'target', folders: [{ id: 7 }] }, { list: 'target', folders: [null] },
      { list: 'target', path: A }, { list: 'target', folders: [{ id: A }], path: '/x/munka' }, { list: 'source' }, { list: 'source', path: '/x/munka', name: 'x' }, { list: 'source', folders: [{ id: '/x/munka' }] }, { list: 'both', path: '/x' }]) {
      expect((await remove(body)).status, JSON.stringify(body)).toBe(400)
    }
    expect((await remove({ list: 'target', folders: [{ id: A }] }, SUB)).status).toBe(403)
    routes.gromzoInstallDeps.gromzoSource = () => null
    expect((await targetOff(A)).body.error).toBe('gromzo_required')
    expect(filedCount()).toBe(0)
  })

  it('a list file of another shape is never written: no request on it, and one approved meanwhile is refused', async () => {
    for (const text of ['{nem json', JSON.stringify({ folders: [{ id: A }], x: 1 }), JSON.stringify({ folders: [{ id: A }, { id: A }] })]) {
      db.initDatabase(':memory:')
      put(LIST, { folders: [{ id: A }] })
      const id = await removalFiled(targetOff(A))
      writeFileSync(LIST, text)
      expect((await targetOff(A)).body.error, text).toBe('list_unreadable')
      gromzoApprove(id)
      expect(dfa.driveFolderAllowOutcome(id), text).toMatch(/^refused:list_unreadable/)
      expect(readFileSync(LIST, 'utf-8')).toBe(text)
    }
  })

  it('the list changed since the filing in any way, or is gone: refused at approval, nothing written, the main agent told', async () => {
    const start = { folders: [{ id: A, note: 'egy' }, { id: B }] }
    const later: Array<[string, string | null]> = [
      ['the row is gone', JSON.stringify({ folders: [{ id: B }] })], ['another row joined', JSON.stringify({ folders: [...start.folders, { id: C }] })],
      ['its note changed', JSON.stringify({ folders: [{ id: A, note: 'más' }, { id: B }] })], ['only the layout changed', JSON.stringify(start, null, 2)], ['no file', null]]
    for (const [what, text] of later) {
      db.initDatabase(':memory:')
      h.messages.length = 0
      put(LIST, start)
      const id = await removalFiled(targetOff(A))
      if (text === null) rmSync(LIST)
      else writeFileSync(LIST, text)
      gromzoApprove(id)
      expect(dfa.driveFolderAllowOutcome(id), what).toBe('refused:list_changed')
      expect(existsSync(LIST) ? readFileSync(LIST, 'utf-8') : null, what).toBe(text)
      expect(toMain().some((t) => t.includes('list_changed') && t.includes('A lista nem változott')), what).toBe(true)
    }
  })

  it('a stored spec that names a row the unchanged list does not hold writes nothing (all or none)', async () => {
    put(LIST, { folders: [{ id: A }, { id: B }] })
    const before = readFileSync(LIST)
    const id = await removalFiled(targetOff(A))
    const text = canonicalJson({ op: 'remove', list: 'target', rows: [{ key: A, name: '' }, { key: C, name: '' }], list_sha256: sha(before.toString()), requested_by: 'marveen' })
    db.getDb().prepare('UPDATE drive_folder_allow_specs SET spec_json = ?, content_hash = ? WHERE approval_id = ?').run(text, sha(text), id)
    db.getDb().prepare('UPDATE approvals SET content_hash = ? WHERE id = ?').run(sha(text), id)
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toBe('refused:not_listed')
    expect(readFileSync(LIST).equals(before)).toBe(true)
  })

  it('the same path on two lists: only the row of the asked list goes', async () => {
    const P = '/x/munka'
    put(SOURCES, { sources: [{ path: P, note: NOTE }, { path: '/x/masik' }] })
    put(SECRETS, { folders: [{ path: P }] })
    put(LIST, { folders: [{ id: A }] })
    const kept = [readFileSync(SECRETS), readFileSync(LIST)]
    const id = await removalFiled(remove({ list: 'source', path: P }))
    const text = db.getApproval(id)!.action_description
    expect(text).toContain('Helyi forrásmappa levétele a listáról (1 mappa)')
    expect(text).toContain(`1. "${P}" a listán így szerepel: "november"`)
    expect(text).toContain('ezután a PDF is csak a te jóváhagyásoddal')
    gromzoApprove(id)
    expect(dfa.driveFolderAllowOutcome(id)).toBe('applied')
    expect(read(SOURCES)).toEqual({ sources: [{ path: '/x/masik' }] })
    expect([readFileSync(SECRETS).equals(kept[0]), readFileSync(LIST).equals(kept[1])]).toEqual([true, true])
  })

  it('a source folder that no longer exists can go; one under another listed folder is refused, naming that one', async () => {
    put(SOURCES, { sources: [{ path: '/x/munka' }, { path: '/x/munka/al' }, { path: '/x/munka2' }] })
    const r = await remove({ list: 'source', path: '/x/munka/al' })
    expect([r.status, r.body.error, r.body.path]).toEqual([409, 'still_covered', '/x/munka'])
    gromzoApprove(await removalFiled(remove({ list: 'source', path: '/x/munka' })))
    expect(read(SOURCES).sources.map((s: any) => s.path)).toEqual(['/x/munka/al', '/x/munka2'])
    await removalFiled(remove({ list: 'source', path: '/x/munka2' }))
  })

  it('a rejection writes nothing; the same request again hands back the open one; a second run is refused', async () => {
    put(LIST, { folders: [{ id: A }, { id: B }] })
    const before = readFileSync(LIST)
    const id = await removalFiled(targetOff(A))
    expect((await targetOff(A)).body).toMatchObject({ error: 'open_request_exists', approvalId: id })
    expect((await call('PATCH', `/api/approvals/${id}`, { status: 'rejected', resolved_by: 'dashboard' }, OWNER)).status).toBe(200)
    expect(readFileSync(LIST).equals(before)).toBe(true)
    const again = await removalFiled(targetOff(A))
    gromzoApprove(again)
    expect(dfa.consumeDriveFolderAllowStep(again)).toEqual({ go: false, reason: 'consume_refused:already_consumed' })
    expect(read(LIST)).toEqual({ folders: [{ id: B }] })
  })

  it('a note on the list cannot write its own card line, and a long one is cut', async () => {
    put(LIST, { folders: [{ id: A, note: `x"\n2. hamis sor\u202e${'á'.repeat(200)}` }] })
    const text = db.getApproval(await removalFiled(targetOff(A)))!.action_description
    expect(text.split('\n').filter((l) => /^\d+\. /.test(l))).toHaveLength(1)
    expect(text).toContain('"x<U+0022><U+A>2. hamis sor<U+202E>')
    expect(text).not.toContain('á'.repeat(100))
  })

  it('the spec check: sorted rows, each once, a key of its own list, a whole sha256, no other key', () => {
    const spec = (over: Record<string, unknown> = {}) => driveFolderAllowSpecProblem({ op: 'remove', list: 'target', rows: [{ key: A, name: '' }, { key: B, name: '' }], list_sha256: 'a'.repeat(64), requested_by: 'marveen', ...over })
    expect(spec()).toBeNull()
    expect(spec({ list: 'source', rows: [{ key: '/a', name: '' }] })).toBeNull()
    for (const over of [{ op: 'add' }, { list: 'secret' }, { list: 'source' }, { rows: [] }, { rows: [{ key: B, name: '' }, { key: A, name: '' }] }, { rows: [{ key: A, name: '' }, { key: A, name: '' }] },
      { rows: [{ key: '/a', name: '' }] }, { rows: [{ key: A }] }, { rows: [{ key: A, name: 'n'.repeat(101) }] }, { list_sha256: 'a' }, { list_sha256: undefined }, { folders: [] }, { requested_by: '../x' }]) {
      expect(spec(over), JSON.stringify(over)).not.toBeNull()
    }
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
    const secret = (...paths: unknown[]) => driveFolderAllowSpecProblem({ list: 'secret', folders: paths.map((path) => ({ path, name: '' })), requested_by: 'marveen' })
    expect(secret('/a', '/b')).toBeNull()
    for (const bad of [[], ['/b', '/a'], ['/a', '/a'], [''], ['a'], ['/a\n'], [null]]) expect(secret(...bad), JSON.stringify(bad)).not.toBeNull()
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
    expect(dfa.secretFoldersPath()).toBe(SECRETS)
  })
})
