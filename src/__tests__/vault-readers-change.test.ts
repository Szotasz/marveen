// Which vault secrets one agent may read, changed on the owner's Gromzo approval (vault-readers-change.ts, key VAULT_ACL
// of setting_change). Covered: what the server reads itself, what is refused at the filing, what is refused at the
// approval because it changed since, that only this agent's reading changes, that a broken list is never written over,
// and the owner's cards. SANDBOX: the store is a tmp dir, the DB is in memory, the Gromzo post is a seam.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'vault-readers-change-'))
const STORE = join(SANDBOX, 'store')
const LIST = join(STORE, 'vault-acl.json')
const h = vi.hoisted(() => ({ messages: [] as string[], vault: [] as string[], failWrite: false }))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE, MAIN_AGENT_ID: 'marveen', TELEGRAM_BOT_TOKEN: '' }))
vi.mock('../env.js', async (orig) => ({ ...(await orig<typeof import('../env.js')>()), readEnvFile: () => ({}) }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: true, sent: true }),
  sendOwnerMessage: async () => ({ sent: true }),
}))
vi.mock('../db.js', async (orig) => ({
  ...(await orig<typeof import('../db.js')>()),
  createAgentMessage: (_from: string, _to: string, text: string) => { h.messages.push(text); return 0 as never },
}))
vi.mock('../web/atomic-write.js', async (orig) => {
  const real = await orig<typeof import('../web/atomic-write.js')>()
  return { ...real, atomicWriteFileSync: (path: string, ...rest: [string | Buffer, { mode?: number }?]) => {
    if (h.failWrite && path === LIST) throw new Error('disk full')
    real.atomicWriteFileSync(path, ...rest)
  } }
})
vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  listSecrets: () => h.vault.map((id) => ({ id, label: id, createdAt: '', updatedAt: '' })),
}))
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), isKnownAgent: () => true, listAgentNames: () => ['marveen', 'heartbeat', 'alpha', 'beta'] }))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-create-gromzo.js')>()), postApprovalToGromzo: async () => 'posted' }))

const db = await import('../db.js')
const store = await import('../settings-store.js')
const routes = await import('../web/routes/approvals.js')
const { readVaultAcl, vaultReadRefused } = await import('../web/vault-acl.js')
const { canonicalJson } = await import('../web/agent-create-spec.js')
const sc = await import('../web/setting-change-approval.js')
const { renderSettingChange, settingChangeSpecProblem, settingChangeTitle } = await import('../web/setting-change-spec.js')
sc.registerSettingChangeConsumer()

afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

const KEY = 'VAULT_ACL'
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const setList = (v: unknown) => writeFileSync(LIST, typeof v === 'string' ? v : JSON.stringify(v))
const list = () => JSON.parse(readFileSync(LIST, 'utf-8'))
const file = (body: Record<string, unknown>) => sc.fileSettingChange('marveen', { key: KEY, ...body }, 'main_env', 'hu', async () => 'posted')
const ask = (secrets: unknown, agent: unknown = 'alpha') => file({ agent, secrets })
function idOf(r: { status: number; body: Record<string, unknown> }): string {
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body.approvalId as string
}
function approve(id: string): string | null {
  const a = db.getApproval(id)!
  db.recordApprovalGromzoPost(id, 'd'.repeat(64), a.content_hash!)
  db.moveApprovalGromzoPost(id, 'pending', 'consuming')
  expect(db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'gromzo', mode: 'decision' }, expectedContentHash: a.content_hash! }).outcome).toBe('decided')
  return sc.settingChangeOutcome(id)
}
const specOf = (id: string) => JSON.parse((db.getDb().prepare('SELECT spec_json FROM setting_change_specs WHERE approval_id = ?').get(id) as { spec_json: string }).spec_json)
const ownToken = (agent: string) => ({ kind: 'token', agent, tokenAgent: agent }) as never

beforeEach(() => {
  db.initDatabase(':memory:')
  rmSync(STORE, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  store.reloadOverridesForTest()
  h.messages.length = 0; h.failWrite = false
  h.vault = ['ONE_KEY', 'TWO-KEY', 'three_key', 'ssh-key-host', 'web-login-site']
})

describe('one agent\'s secrets', () => {
  it('nothing is written at the filing; what the agent has now comes from the file', () => {
    setList({ ONE_KEY: ['beta', 'alpha'], three_key: ['beta'] })
    expect(specOf(idOf(ask(['three_key', 'TWO-KEY', 'TWO-KEY'], ' Alpha ')))).toEqual({ key: KEY, agent: 'alpha', had: ['ONE_KEY'], secrets: ['TWO-KEY', 'three_key'], requested_by: 'marveen' })
    expect(list()).toEqual({ ONE_KEY: ['beta', 'alpha'], three_key: ['beta'] })
  })

  it('approved: exactly this agent\'s reading changes, once; the file before it is kept', () => {
    const before = { ONE_KEY: ['beta', ' alpha '], three_key: ['beta'], old_key: ['beta'] }
    setList(before)
    const id = idOf(ask(['TWO-KEY', 'three_key']))
    expect(approve(id)).toBe('applied')
    expect(list()).toEqual({ ONE_KEY: ['beta'], three_key: ['beta', 'alpha'], old_key: ['beta'], 'TWO-KEY': ['alpha'] })
    expect(JSON.parse(readFileSync(`${LIST}.bak`, 'utf-8'))).toEqual(before)
    expect(db.getDb().prepare('SELECT old_value, new_value FROM config_change_log WHERE key = ?').all(KEY)).toEqual([{ old_value: 'alpha: ONE_KEY', new_value: 'alpha: TWO-KEY, three_key' }])
    expect(h.messages.join('\n')).toContain('mely titkokat olvashatja alpha')
    // the same approval again changes nothing
    setList(before)
    sc.consumeSettingChange(db.getApproval(id)!)
    expect(list()).toEqual(before)
  })

  it('the first list on an install, and what the gate then says; --none takes everything off', () => {
    expect(approve(idOf(ask(['ONE_KEY'])))).toBe('applied')
    expect(list()).toEqual({ ONE_KEY: ['alpha'] })
    expect([['ONE_KEY', 'alpha'], ['TWO-KEY', 'alpha'], ['ONE_KEY', 'beta']].map(([id, a]) => vaultReadRefused(id, ownToken(a), readVaultAcl()))).toEqual([false, true, true])
    expect(approve(idOf(ask([])))).toBe('applied')
    expect(list()).toEqual({ ONE_KEY: [] })
    expect(vaultReadRefused('ONE_KEY', ownToken('alpha'), readVaultAcl())).toBe(true)
  })

  it('refused at the filing, nothing stored', () => {
    setList({ ONE_KEY: ['alpha'] })
    const cases: Array<[unknown, unknown, number, string]> = [
      [['ONE_KEY'], 'nobody', 404, 'unknown_agent'], [['ONE_KEY'], 'marveen', 409, 'agent_refused'], [['ONE_KEY'], 'heartbeat', 409, 'agent_refused'],
      [['ONE_KEY', 'NO_SUCH'], 'alpha', 404, 'unknown_secret'], [['ssh-key-host'], 'alpha', 409, 'secret_refused'], [['web-login-site'], 'alpha', 409, 'secret_refused'],
      [['ONE_KEY'], 'alpha', 409, 'no_change'], ['ONE_KEY', 'alpha', 400, 'takes agent and secrets'], [[1], 'alpha', 400, 'takes agent and secrets'], [undefined, 'alpha', 400, 'takes agent and secrets'], [['ONE_KEY'], 7, 400, 'takes agent and secrets'],
    ]
    for (const [secrets, agent, status, error] of cases) {
      const r = ask(secrets, agent)
      expect([r.status, r.body.error], JSON.stringify([secrets, agent])).toEqual([status, expect.stringContaining(error)])
    }
    expect(db.getDb().prepare('SELECT count(*) AS n FROM setting_change_specs').get()).toEqual({ n: 0 })
  })

  it('a list that is not a list of names is not written over, at the filing or at the approval', () => {
    for (const broken of ['{ broken', '[]', 'null', '{"ONE_KEY":"alpha"}', '{"ONE_KEY":[1]}']) {
      setList(broken)
      expect(ask(['ONE_KEY']).body.error, broken).toBe('list_unreadable')
    }
    rmSync(LIST)
    const id = idOf(ask(['ONE_KEY']))
    setList('{ broken')
    expect(approve(id)).toBe('refused:list_unreadable')
    expect(readFileSync(LIST, 'utf-8')).toBe('{ broken')
  })

  it('changed since the filing: refused, nothing written', () => {
    const changes: Array<[() => void, string]> = [
      [() => setList({ ONE_KEY: ['alpha'], three_key: ['alpha'] }), 'refused:changed_since_filing'],
      [() => setList({}), 'refused:changed_since_filing'],
      [() => { h.vault = ['ONE_KEY'] }, 'refused:unknown_secret'],
    ]
    for (const [change, outcome] of changes) {
      db.initDatabase(':memory:'); h.vault = ['ONE_KEY', 'TWO-KEY', 'three_key']
      setList({ ONE_KEY: ['alpha'] })
      const id = idOf(ask(['ONE_KEY', 'TWO-KEY']))
      change()
      const now = readFileSync(LIST, 'utf-8')
      expect(approve(id)).toBe(outcome)
      expect(readFileSync(LIST, 'utf-8')).toBe(now)
    }
  })

  it('another agent\'s change in between is kept', () => {
    setList({ ONE_KEY: ['alpha'] })
    const id = idOf(ask(['TWO-KEY']))
    setList({ ONE_KEY: ['alpha', 'beta'], three_key: ['beta'] })
    expect(approve(id)).toBe('applied')
    expect(list()).toEqual({ ONE_KEY: ['beta'], three_key: ['beta'], 'TWO-KEY': ['alpha'] })
  })

  it('a failed write leaves the list as it was, and says so', () => {
    setList({ ONE_KEY: ['alpha'] })
    const id = idOf(ask([]))
    h.failWrite = true
    expect(approve(id)).toBe('failed:set_override:disk full')
    expect(list()).toEqual({ ONE_KEY: ['alpha'] })
    expect(h.messages.join('\n')).toContain('nem íródott be: disk full')
  })
})

describe('who may ask and who may approve', () => {
  it('one open request; a sub-agent\'s own token cannot file one; the dashboard cannot approve it', async () => {
    const id = idOf(ask(['ONE_KEY']))
    expect(ask(['TWO-KEY'], 'beta')).toMatchObject({ status: 409, body: { error: 'open_proposal_exists', approvalId: id } })
    const req = Readable.from([Buffer.from(JSON.stringify({ key: KEY, agent: 'alpha', secrets: ['ONE_KEY'], requested_by: 'alpha' }))]) as unknown as http.IncomingMessage
    req.headers = {}
    let status = 0
    const res = { writeHead(s: number) { status = s; return res }, setHeader() {}, end() {} }
    const path = '/api/setting-proposals'
    await routes.tryHandleApprovals({ req, res, path, method: 'POST', url: new URL(`http://127.0.0.1:3420${path}`), auth: ownToken('alpha') } as never)
    expect(status).toBe(403)
    db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'dashboard', mode: 'session' } } as never)
    expect([db.getApproval(id)!.status, existsSync(LIST)]).toEqual(['pending', false])
  })

  it('a stored spec with a right hash and a wrong content is refused after the hash', () => {
    const good = specOf(idOf(ask(['ONE_KEY'])))
    expect(settingChangeSpecProblem(good)).toBeNull()
    const bad: Array<Record<string, unknown>> = [
      { ...good, value: 'x' }, { ...good, agent: 'a b' }, { ...good, requested_by: 'a b' }, { ...good, secrets: 'ONE_KEY' }, { ...good, secrets: ['a\nb'] }, { ...good, secrets: ['_x'] },
      { ...good, secrets: ['b', 'a'] }, { ...good, secrets: ['a', 'a'] }, { ...good, had: [1] }, { ...good, had: undefined }, { ...good, secrets: Array.from({ length: 101 }, (_, i) => `k${1000 + i}`) },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(JSON.parse(JSON.stringify(spec)))
      const id = `bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, 1)').run(id, KEY, json, sha(json), 'marveen')
      expect(approve(id), json).toBe('refused:spec_invalid')
    }
    expect(existsSync(LIST)).toBe(false)
  })

  it('the start-up sweep says whether an interrupted change was written, and does not run it again', () => {
    for (const done of [true, false]) {
      db.initDatabase(':memory:'); h.messages.length = 0
      rmSync(LIST, { force: true })
      const id = idOf(ask(['ONE_KEY']))
      db.getDb().prepare("UPDATE approvals SET status = 'approved', consumed_at = 1 WHERE id = ?").run(id)
      db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(id)
      if (done) setList({ ONE_KEY: ['alpha'] })
      expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 0, interrupted: 1 })
      expect(h.messages.join('\n')).toContain(done ? 'az írás megtörtént' : 'az írás nem történt meg')
      expect(existsSync(LIST)).toBe(done)
    }
  })
})

describe('the cards', () => {
  const spec = { key: KEY, agent: 'alpha', had: ['OLD_KEY', 'ONE_KEY'], secrets: ['ONE_KEY', 'TWO-KEY', 'three_key'], requested_by: 'marveen' }
  const text = (s: unknown, lang: 'hu' | 'en') => renderSettingChange(s as never, 'c'.repeat(64), lang)

  it('every name added, taken off and kept; who asked, the risk, what it does not do, the way back', () => {
    expect(text(spec, 'hu').split('\n')).toEqual([
      'Titkok a széfből egy ügynöknek: alpha',
      'Kérte: marveen (nem ellenőrzött: a kérő nevét semmi nem igazolja).',
      'Ha jóváhagyod: alpha a saját kulcsával ezt a 3 titkot olvashatja a széfből, mást nem.',
      'Hozzájön (2): TWO-KEY, three_key', 'Lekerül (1): OLD_KEY', 'Marad (1): ONE_KEY',
      'Csak arra hat, amit alpha a saját kulcsával kér. Ha még nincs saját kulcsa, addig nem számít. Amit egy eszköze a közös kulccsal olvas, azt nem szűkíti.',
      'Mit kockáztatsz: alpha a hozzájövő titkok értékét megkapja, és használhatja.',
      'Mit kockáztatsz: ha alpha egy eszközének lekerülő titok kell, az az eszköz hibát ad.',
      'Más ügynök listája nem változik. A titkok értéke nincs ebben a kérésben.',
      'Visszavonás: bármikor, egy ugyanilyen Gromzo-kéréssel.',
      'Beállítás: VAULT_ACL', 'Ellenőrző kód: cccccccc',
    ])
    const en = text(spec, 'en')
    for (const s of ['Added (2): TWO-KEY, three_key', 'Taken off (1): OLD_KEY', 'Stays (1): ONE_KEY', 'may read these 3 secrets', 'is not narrowed', 'Check code: cccccccc']) expect(en, s).toContain(s)
  })

  it('an empty list says so, with no empty part; the titles', () => {
    const none = { ...spec, had: ['ONE_KEY'], secrets: [] }
    expect(text(none, 'hu')).toContain('egyetlen titkot sem olvashat')
    expect(text(none, 'hu')).not.toMatch(/Hozzájön|Marad|hozzájövő/)
    expect(text(none, 'en')).toContain('may read no secret')
    expect(text({ ...spec, had: [] }, 'hu')).not.toMatch(/Lekerül|lekerülő/)
    expect([settingChangeTitle(spec as never, 'hu'), settingChangeTitle(spec as never, 'en')]).toEqual(['Titkok, amelyeket egy ügynök olvashat', 'Secrets an agent may read'])
  })
})
