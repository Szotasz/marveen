// One web login's program turned on or off, or its lock lifted, on the owner's Gromzo approval (web-login-change.ts, key
// VAULT_PROGRAM_LOGIN of setting_change). Covered: what the server reads itself, what is refused at the filing, what is
// refused at the approval because it changed since, that the entry and the switch are written together or not at all,
// that only the program or the lock changes, and the owner's cards.
// SANDBOX: the store is a tmp dir, the DB is in memory, the vault is a map, the Gromzo post is a seam.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SANDBOX = mkdtempSync(join(tmpdir(), 'web-login-change-'))
const STORE = join(SANDBOX, 'store')
const h = vi.hoisted(() => ({ messages: [] as string[], vault: new Map<string, string>(), failWrite: false }))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: SANDBOX, STORE_DIR: STORE, APP_TZ: 'Europe/Budapest', TELEGRAM_BOT_TOKEN: '' }))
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
vi.mock('../settings-store.js', async (orig) => {
  const real = await orig<typeof import('../settings-store.js')>()
  const failed = { ok: false, error: 'disk full' }
  return {
    ...real,
    setOverride: (k: string, v: unknown) => (h.failWrite ? failed : real.setOverride(k, v)),
    clearOverride: (k: string) => (h.failWrite ? failed : real.clearOverride(k)),
  }
})
vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  getSecret: (id: string) => h.vault.get(id) ?? null,
  setSecret: (id: string, _label: string, value: string) => { h.vault.set(id, value) },
  deleteSecret: (id: string) => h.vault.delete(id),
}))
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), isKnownAgent: () => true, listAgentNames: () => ['alpha', 'beta'] }))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-create-gromzo.js')>()), postApprovalToGromzo: async () => 'posted' }))

const db = await import('../db.js')
const store = await import('../settings-store.js')
const routes = await import('../web/routes/approvals.js')
const logins = await import('../web/vault-web-logins.js')
const { programLoginEnabled } = await import('../web/vault-program-login.js')
const { canonicalJson } = await import('../web/agent-create-spec.js')
const sc = await import('../web/setting-change-approval.js')
const { renderSettingChange, settingChangeSpecProblem, settingChangeTitle } = await import('../web/setting-change-spec.js')
sc.registerSettingChangeConsumer()

afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

const KEY = 'VAULT_PROGRAM_LOGIN'
const SITE = 'site-example-com'
const PASSWORD = 'pw-' + 'q7Zx'
const NOW = 1_800_000_000
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

function program(text = 'print(1)\n', name = 'login.py') {
  const path = join(SANDBOX, name)
  writeFileSync(path, text, { mode: 0o600 })
  return { path, sha256: sha(text), args: ['login', '--json'], wrongCode: 3, notSentCode: 7 }
}
function entry(origin = 'https://site.example.com', over: Record<string, unknown> = {}): string {
  const r = logins.createWebLogin({ origin, username: 'owner@example.com', password: PASSWORD, allowedAgents: ['beta', 'alpha'], ...over } as never, ['alpha', 'beta'])
  if ('error' in r) throw new Error(r.error)
  return r.id
}
const file = (body: Record<string, unknown>) => sc.fileSettingChange('marveen', { key: KEY, ...body }, 'main_env', 'hu', async () => 'posted')
const on = (p: unknown = program(), id = SITE) => file({ op: 'on', entry: id, program: p })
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
const row = (id = SITE) => db.getDb().prepare('SELECT * FROM vault_web_logins WHERE id = ?').get(id) as Record<string, unknown>
const without = (r: Record<string, unknown>, ...cols: string[]) => Object.fromEntries(Object.entries(r).filter(([k]) => !cols.includes(k)))
const overrides = () => (existsSync(store.OVERRIDES_PATH) ? JSON.parse(readFileSync(store.OVERRIDES_PATH, 'utf-8')) : {})
const log = () => db.getDb().prepare('SELECT old_value, new_value FROM config_change_log WHERE key = ? ORDER BY id').all(KEY) as Array<{ old_value: string; new_value: string }>
const specOf = (id: string) => JSON.parse((db.getDb().prepare('SELECT spec_json FROM setting_change_specs WHERE approval_id = ?').get(id) as { spec_json: string }).spec_json)
/** A program login that ended with this outcome. */
const attempt = (outcome: 'wrong' | 'unknown', at = NOW, id = SITE) => { expect(logins.beginProgramAttempt(id, 'alpha', at)).toBe(true); logins.finishProgramAttempt(id, outcome) }

beforeEach(() => {
  db.initDatabase(':memory:')
  rmSync(STORE, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  store.reloadOverridesForTest()
  h.messages.length = 0; h.vault.clear(); h.failWrite = false
  logins.busyWebLogins.clear()
  vi.unstubAllEnvs()
})

describe('a program turned on', () => {
  it('nothing is written at the filing; the site, the agents and the switch in the spec are the server\'s', () => {
    entry()
    const p = program()
    const id = idOf(on(p))
    expect(specOf(id)).toEqual({ key: KEY, op: 'on', entry: SITE, origin: 'https://site.example.com', agents: ['alpha', 'beta'], program: p, replaces: '', turns_on: true, wakes: [], requested_by: 'marveen' })
    expect([row().program, programLoginEnabled()]).toEqual([null, false])
  })

  it('approved: the program and the switch, once; nothing else of the entry changes', () => {
    entry()
    const before = row()
    const p = program()
    const id = idOf(on(p))
    expect(approve(id)).toBe('applied')
    expect(logins.getWebLogin(SITE)!.program).toEqual(p)
    expect(programLoginEnabled()).toBe(true)
    expect(without(row(), 'program', 'updated_at')).toEqual(without(before, 'program', 'updated_at'))
    expect([...h.vault.values()]).toEqual([PASSWORD])
    expect(log()).toEqual([{ old_value: `${SITE}: no program; switch off`, new_value: `${SITE}: program ${p.sha256}; switch on` }])
    // the same approval again changes nothing
    logins.setWebLoginProgram(SITE, null)
    sc.consumeSettingChange(db.getApproval(id)!)
    expect(row().program).toBeNull()
  })

  it('refused at the filing, nothing stored', () => {
    entry()
    entry('https://nobody.example.com', { allowedAgents: [] })
    entry('https://extra.example.com', { extraSelector: '#c', extraLabel: 'Company', extraValue: '1' })
    const p = program()
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ op: 'on', entry: 'nincs-ilyen', program: p }, 404, 'unknown_entry'],
      [{ op: 'on', entry: 'nobody-example-com', program: p }, 409, 'no_agent'],
      [{ op: 'on', entry: 'extra-example-com', program: p }, 409, 'extra_field'],
      [{ op: 'on', entry: SITE, program: { ...p, sha256: 'a'.repeat(64) } }, 409, 'program_refused'],
      [{ op: 'on', entry: SITE, program: { ...p, path: join(SANDBOX, 'missing.py') } }, 409, 'program_refused'],
      [{ op: 'off', entry: SITE }, 409, 'no_change'],
      [{ op: 'unlock', entry: SITE }, 409, 'no_change'],
    ]
    for (const [body, status, error] of cases) expect(file(body), JSON.stringify(body)).toMatchObject({ status, body: { error } })
    for (const body of [{ op: 'on', entry: SITE }, { op: 'off', entry: SITE, program: p }, { op: 'set', entry: SITE }, { op: 'off' }, { op: 'on', entry: SITE, program: { ...p, extra: 1 } }, { op: 'on', entry: SITE, program: { ...p, wrongCode: 7 } }]) {
      expect(file(body).status, JSON.stringify(body)).toBe(400)
    }
    expect(db.getDb().prepare('SELECT COUNT(*) n FROM approvals').get()).toEqual({ n: 0 })
  })

  it('a path that could write its own line on the card is refused', () => {
    entry()
    for (const [i, name] of ['a\nKérte: a gazda.py', 'b\u202e.py', 'c\u2028.py'].entries()) expect(on(program('print(1)\n', name)).status, String(i)).toBe(400)
  })

  it('the environment\'s own value wins over the switch: refused', () => {
    entry()
    vi.stubEnv(KEY, 'off')
    expect(on().body.error).toBe('env_overrides')
  })

  it('changed since the filing: refused, nothing written', () => {
    const changes: Array<[string, () => void]> = [
      ['the file', () => { program('print(2)\n') }],
      ['the agents', () => { logins.updateWebLogin(SITE, { allowedAgents: ['alpha'] } as never, ['alpha', 'beta']) }],
      ['the switch', () => { store.setOverride(KEY, 'on') }],
      ['the entry', () => { logins.deleteWebLogin(SITE) }],
      ['a program the owner gave', () => { logins.setWebLoginProgram(SITE, program('print(3)\n', 'other.py')) }],
    ]
    for (const [what, change] of changes) {
      db.initDatabase(':memory:'); store.clearOverride(KEY)
      entry()
      const id = idOf(on())
      change()
      const [entryBefore, switchBefore] = [row(), overrides()]
      expect(approve(id), what).toMatch(/^refused:/)
      expect([row(), overrides()], what).toEqual([entryBefore, switchBefore])
    }
  })

  it('the switch cannot be written: the entry stays as it was too', () => {
    entry()
    const id = idOf(on())
    h.failWrite = true
    expect(approve(id)).toBe('failed:set_override:disk full')
    expect([row().program, programLoginEnabled(), log()]).toEqual([null, false, []])
    expect(h.messages.join('\n')).toContain('nem íródott be: disk full')
  })

  it('another entry\'s stored program works again with the switch: in the spec and on the card', () => {
    entry()
    entry('https://other.example.com')
    logins.setWebLoginProgram('other-example-com', program('print(9)\n', 'nine.py'))
    const id = idOf(on())
    expect(specOf(id).wakes).toEqual(['https://other.example.com'])
    expect(db.getApproval(id)!.action_description).toContain('Figyelem: ezeknek az oldalaknak a régebben megadott programja is újra működni fog: https://other.example.com')
  })

  it('a new version of the program replaces the old one, with the switch left alone', () => {
    entry()
    const old = program()
    expect(approve(idOf(on(old)))).toBe('applied')
    expect(on(old).body.error).toBe('no_change')
    const next = program('print(2)\n')
    const id = idOf(on(next))
    expect(specOf(id)).toMatchObject({ replaces: old.sha256, turns_on: false })
    expect(db.getApproval(id)!.action_description).toContain('Ennek az oldalnak már van programja')
    expect(approve(id)).toBe('applied')
    expect(logins.getWebLogin(SITE)!.program).toEqual(next)
  })
})

describe('a program turned off', () => {
  const both = () => {
    entry(); entry('https://other.example.com')
    store.setOverride(KEY, 'on')
    logins.setWebLoginProgram(SITE, program())
    logins.setWebLoginProgram('other-example-com', program('print(9)\n', 'nine.py'))
  }

  it('the last program takes the switch with it, another one keeps it on', () => {
    both()
    const first = idOf(file({ op: 'off', entry: SITE }))
    expect(specOf(first)).toMatchObject({ removes: program().sha256, turns_off: false })
    expect(db.getApproval(first)!.action_description).not.toContain('az egész rendszerben')
    expect(approve(first)).toBe('applied')
    expect([row().program, programLoginEnabled()]).toEqual([null, true])
    const last = idOf(file({ op: 'off', entry: 'other-example-com' }))
    expect(db.getApproval(last)!.action_description).toContain('az egész rendszerben kikapcsol')
    expect(approve(last)).toBe('applied')
    expect([row('other-example-com').program, programLoginEnabled(), overrides()]).toEqual([null, false, {}])
  })

  it('bound to what was shown and used once: another program since then is not removed', () => {
    both()
    const id = idOf(file({ op: 'off', entry: SITE }))
    const next = program('print(5)\n', 'five.py')
    logins.setWebLoginProgram(SITE, next)
    expect(approve(id)).toBe('refused:changed_since_filing')
    expect(logins.getWebLogin(SITE)!.program).toEqual(next)
    const again = idOf(file({ op: 'off', entry: SITE }))
    expect(approve(again)).toBe('applied')
    logins.setWebLoginProgram(SITE, next)
    sc.consumeSettingChange(db.getApproval(again)!)
    expect(logins.getWebLogin(SITE)!.program).toEqual(next)
  })

  it('the switch cannot be written: the program stays', () => {
    entry(); store.setOverride(KEY, 'on')
    const p = program()
    logins.setWebLoginProgram(SITE, p)
    const id = idOf(file({ op: 'off', entry: SITE }))
    h.failWrite = true
    expect(approve(id)).toBe('failed:set_override:disk full')
    expect([logins.getWebLogin(SITE)!.program, programLoginEnabled()]).toEqual([p, true])
  })
})

describe('a lock lifted', () => {
  it('approved: the lock only, once', () => {
    entry()
    attempt('wrong')
    const before = row()
    const id = idOf(file({ op: 'unlock', entry: SITE }))
    expect(specOf(id)).toMatchObject({ locked_at: NOW, last_attempt_at: NOW, last_result: 'wrong', agents: ['alpha', 'beta'] })
    expect(row()).toEqual(before)
    expect(approve(id)).toBe('applied')
    expect(row().locked_at).toBeNull()
    expect(without(row(), 'locked_at', 'updated_at')).toEqual(without(before, 'locked_at', 'updated_at'))
    expect(log()).toEqual([{ old_value: `${SITE}: locked`, new_value: `${SITE}: unlocked` }])
    // locked again: the used approval does not lift that one
    attempt('wrong', NOW + 60)
    sc.consumeSettingChange(db.getApproval(id)!)
    expect(row().locked_at).toBe(NOW + 60)
  })

  it('a new attempt since the request: nothing is written, whatever it ended with', () => {
    for (const outcome of ['wrong', 'unknown'] as const) {
      db.initDatabase(':memory:')
      entry()
      attempt('wrong')
      const id = idOf(file({ op: 'unlock', entry: SITE }))
      logins.unlockWebLogin(SITE)
      attempt(outcome, NOW + 60)
      const before = row()
      expect(approve(id), outcome).toBe('refused:changed_since_filing')
      expect(row(), outcome).toEqual(before)
    }
  })

  it('an attempt in the same second with another result counts as a new one', () => {
    entry()
    attempt('wrong')
    const id = idOf(file({ op: 'unlock', entry: SITE }))
    logins.unlockWebLogin(SITE)
    attempt('unknown', NOW)
    expect(approve(id)).toBe('refused:changed_since_filing')
    expect(row().locked_at).toBe(NOW)
  })

  it('while a login runs: refused at the filing and at the approval', () => {
    entry()
    attempt('unknown')
    logins.busyWebLogins.add(SITE)
    expect(file({ op: 'unlock', entry: SITE }).body.error).toBe('busy')
    logins.busyWebLogins.clear()
    const id = idOf(file({ op: 'unlock', entry: SITE }))
    logins.busyWebLogins.add(SITE)
    const before = row()
    expect(approve(id)).toBe('refused:busy')
    expect(row()).toEqual(before)
  })

  it('the write itself looks at the lock it was shown', () => {
    entry()
    attempt('wrong')
    for (const [l, a, r] of [[NOW + 1, NOW, 'wrong'], [NOW, NOW + 1, 'wrong'], [NOW, NOW, 'unknown']] as const) expect(logins.unlockWebLoginAsSeen(SITE, l, a, r)).toBe(false)
    expect(row().locked_at).toBe(NOW)
    expect(logins.unlockWebLoginAsSeen(SITE, NOW, NOW, 'wrong')).toBe(true)
  })

  it('works for a browser login too, and with login programs off', () => {
    entry()
    logins.recordAttempt(SITE, 'alpha', 'wrong', true, NOW)
    vi.stubEnv(KEY, 'off')
    expect(approve(idOf(file({ op: 'unlock', entry: SITE })))).toBe('applied')
    expect([row().locked_at, programLoginEnabled()]).toEqual([null, false])
  })
})

describe('the approval behind them', () => {
  it('one open proposal at a time, and a sub-agent\'s own token cannot file one', async () => {
    entry()
    const id = idOf(on())
    expect(on()).toMatchObject({ status: 409, body: { error: 'open_proposal_exists', approvalId: id } })
    const req = Readable.from([Buffer.from(JSON.stringify({ key: KEY, op: 'off', entry: SITE, requested_by: 'alpha' }))]) as unknown as http.IncomingMessage
    req.headers = {}
    let status = 0
    const res = { writeHead(s: number) { status = s; return res }, setHeader() {}, end() {} }
    const path = '/api/setting-proposals'
    await routes.tryHandleApprovals({ req, res, path, method: 'POST', url: new URL(`http://127.0.0.1:3420${path}`), auth: { kind: 'token', agent: 'alpha', tokenAgent: 'alpha' } } as never)
    expect(status).toBe(403)
  })

  it('the dashboard cannot approve it', () => {
    entry()
    const id = idOf(on())
    db.decideApproval({ approvalId: id, status: 'approved', evidence: { channel: 'dashboard', mode: 'session' } } as never)
    expect([db.getApproval(id)!.status, row().program]).toEqual(['pending', null])
  })

  it('a stored spec with a right hash and a wrong content is refused after the hash', () => {
    entry()
    const p = program()
    const good = specOf(idOf(on(p)))
    expect(settingChangeSpecProblem(good)).toBeNull()
    const off = { key: KEY, op: 'off', entry: SITE, origin: good.origin, removes: p.sha256, turns_off: true, requested_by: 'marveen' }
    const unlock = { key: KEY, op: 'unlock', entry: SITE, origin: good.origin, agents: ['alpha'], locked_at: 1, last_attempt_at: 1, last_result: 'wrong', requested_by: 'marveen' }
    expect([settingChangeSpecProblem(off), settingChangeSpecProblem(unlock)]).toEqual([null, null])
    const bad: Array<Record<string, unknown>> = [
      { ...good, op: 'constructor' }, { ...good, op: 'set' }, { ...good, password: 'x' }, { ...good, entry: '../x' }, { ...good, origin: 'https://a\nb' }, { ...good, agents: [] }, { ...good, agents: ['a b'] },
      { ...good, program: { ...p, path: 'login.py' } }, { ...good, replaces: 'x' }, { ...good, turns_on: 'yes' }, { ...good, wakes: ['x'] }, { ...good, turns_on: false, wakes: [good.origin] }, { ...good, requested_by: 'a b' },
      { ...off, removes: '' }, { ...off, turns_off: 1 }, { ...off, agents: ['alpha'] },
      { ...unlock, last_result: 'a b' }, { ...unlock, locked_at: '1' }, { ...unlock, last_attempt_at: 0 },
    ]
    for (const [i, spec] of bad.entries()) {
      const json = canonicalJson(spec as never)
      const id = `bad-${i}`
      db.createApproval({ id, agent_id: 'marveen', category: 'setting_change', action_description: 'x', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: sha(json) })
      db.getDb().prepare('INSERT INTO setting_change_specs (approval_id, setting_key, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, 1)').run(id, KEY, json, sha(json), 'marveen')
      expect(approve(id), json).toBe('refused:spec_invalid')
    }
    expect([row().program, programLoginEnabled()]).toEqual([null, false])
  })

  it('the start-up sweep says whether an interrupted change was written, and does not run it again', () => {
    for (const written of [true, false]) {
      db.initDatabase(':memory:'); store.clearOverride(KEY); h.messages.length = 0
      entry()
      const p = program()
      const id = idOf(on(p))
      db.getDb().prepare("UPDATE approvals SET status = 'approved', consumed_at = 1 WHERE id = ?").run(id)
      db.getDb().prepare('UPDATE setting_change_specs SET consumed_at = 1 WHERE approval_id = ?').run(id)
      if (written) { logins.setWebLoginProgram(SITE, p); store.setOverride(KEY, 'on') }
      expect(sc.sweepSettingChangeOnStart()).toEqual({ consumed: 0, interrupted: 1 })
      expect(h.messages.join('\n')).toContain(written ? 'az írás megtörtént' : 'az írás nem történt meg')
      expect(programLoginEnabled()).toBe(written)
    }
  })
})

describe('the cards', () => {
  const p = { path: '/srv/login.py', sha256: 'b'.repeat(64), args: ['login', '--json'], wrongCode: 3, notSentCode: 7 }
  const common = { key: KEY, entry: SITE, origin: 'https://site.example.com', requested_by: 'marveen' }
  const ON = { ...common, op: 'on', agents: ['alpha'], program: p, replaces: '', turns_on: true, wakes: [] }
  const OFF = { ...common, op: 'off', removes: p.sha256, turns_off: true }
  const UNLOCK = { ...common, op: 'unlock', agents: ['alpha'], locked_at: NOW, last_attempt_at: NOW, last_result: 'wrong' }
  const text = (s: unknown, lang: 'hu' | 'en') => renderSettingChange(s as never, 'c'.repeat(64), lang)

  it('on: who, where, the program whole, the risk, the way back; the switch is a sentence of its own', () => {
    const hu = text(ON, 'hu')
    for (const s of ['Belépés programmal erre az oldalra: https://site.example.com', 'Kérte: marveen (nem ellenőrzött', 'alpha kérésére', 'Mit kockáztatsz: a program látja a jelszót', 'Visszavonás:', 'Program: /srv/login.py', '["login","--json"]', p.sha256, 'Ellenőrző kód: cccccccc']) expect(hu, s).toContain(s)
    expect(hu.split('\n')).toContain('A program hibakódjai: 3 = az oldal hibás jelszót jelzett; 7 = a jelszó nem ment el, ilyenkor a belépés nem zárolódik.')
    expect(text(ON, 'en').split('\n')).toContain('Exit codes of the program: 3 = the site said the password is wrong; 7 = the password was not sent, the login is not locked then.')
    expect(hu.split('\n')).toContain('Ezzel a programmal végzett belépés az egész rendszerben bekapcsol. Most ki van kapcsolva.')
    expect(text({ ...ON, turns_on: false }, 'hu')).not.toContain('az egész rendszerben')
    expect(text(ON, 'en').split('\n')).toContain('With this, login by a program is turned on in the whole system. It is off now.')
  })

  it('unlock: the last result in words with the install\'s own time, and what a wrong password risks', () => {
    const hu = text(UNLOCK, 'hu')
    for (const s of ['2027. jan. 15. 9:00', 'az oldal hibás jelszót jelzett', 'ugyanazzal a jelszóval', 'letilthatja a fiókodat', 'nem old fel semmit']) expect(hu, s).toContain(s)
    expect(text({ ...UNLOCK, last_result: 'unknown' }, 'hu')).toContain('nem derült ki, sikerült-e a belépés')
    expect(text(UNLOCK, 'en')).toContain('the site said the password is wrong')
  })

  it('off, the titles, and no username or password on any of them', () => {
    expect(text(OFF, 'hu')).toContain('többé nem lép be programmal')
    expect([ON, OFF, UNLOCK].flatMap((s) => [settingChangeTitle(s as never, 'hu'), settingChangeTitle(s as never, 'en')])).toEqual([
      'Belépés programmal: bekapcsolás', 'Login by a program: turn on', 'Belépés programmal: kikapcsolás', 'Login by a program: turn off', 'Webes belépés feloldása', 'Unlock a web login',
    ])
    entry()
    const card = db.getApproval(idOf(on()))!.action_description
    expect(card).not.toContain('owner@example.com')
    expect(card).not.toContain(PASSWORD)
  })
})
