// A web login done by the entry's own program (VAULT_PROGRAM_LOGIN). The programs here are real Python scripts run by the
// real runner; the vault is a map. What is pinned: who may call it (a listed sub-agent's OWN token, nobody else), that a
// program which is not byte for byte the owner's never starts and the password is not even read, that the password is on
// stdin only, one attempt before the lock, and that only a success or a "not sent" exit lifts the lock.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import type http from 'node:http'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

const h = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  reads: [] as string[],
  logs: [] as string[],
  on: 'on',
}))

vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  setSecret: (id: string, _label: string, value: string) => { h.vault.set(id, value) },
  getSecret: (id: string) => { h.reads.push(id); return h.vault.get(id) ?? null },
  deleteSecret: (id: string) => h.vault.delete(id),
}))
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), listAgentNames: () => ['alpha', 'beta'] }))
vi.mock('../settings-store.js', async (orig) => {
  const real = await orig<typeof import('../settings-store.js')>()
  return { ...real, getEffectiveSettingValue: (key: string) => (key === 'VAULT_PROGRAM_LOGIN' ? h.on : real.getEffectiveSettingValue(key)) }
})
vi.mock('../logger.js', async (orig) => {
  const real = await orig<typeof import('../logger.js')>()
  const rec = (lvl: string) => (...a: unknown[]) => { h.logs.push(`${lvl} ${JSON.stringify(a)}`) }
  return { ...real, logger: { ...real.logger, info: rec('info'), warn: rec('warn'), error: rec('error') } }
})

const { initDatabase, getDb } = await import('../db.js')
const { tryHandleVaultWebLogins, webLoginDeps } = await import('../web/routes/vault-web-logins.js')
const { getSettingDefinition } = await import('../config-registry.js')
const { isAgentAllowed } = await import('../web/auth-gate.js')
const { MAIN_AGENT_ID } = await import('../config.js')

const SECRET = 'S3cret-program-' + 'árvíz-q7Zx'
const USER = 'owner@example.com'
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'owner' }
const own = (agent: string): RouteContext['auth'] => ({ kind: 'token', agent, tokenAgent: agent })

async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = { 'content-type': 'application/json' }
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string | Buffer) { if (d !== undefined) out.body += d.toString() },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await tryHandleVaultWebLogins({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth, fedPeer: null })).toBe(true)
  return { status: out.status || 200, text: out.body, json: () => JSON.parse(out.body || '{}') as Record<string, any> }
}

let dir = ''
let seen = ''

/** A script that writes what it got to `seen` (stdin, argv, environment, its own folder), then runs `body`. */
function script(body: string, name = 'login.py'): Record<string, unknown> {
  const path = join(dir, name)
  const text = [
    'import json, os, sys, time, subprocess',
    `SEEN = ${JSON.stringify(seen)}`,
    'data = sys.stdin.buffer.read().decode("utf-8")',
    'json.dump({"stdin": data, "argv": sys.argv[1:], "orig": getattr(sys, "orig_argv", sys.argv), "env": dict(os.environ), "cwd": os.getcwd(), "isolated": sys.flags.isolated}, open(SEEN, "w"))',
    body,
    '',
  ].join('\n')
  writeFileSync(path, text, { mode: 0o600 })
  chmodSync(path, 0o600)
  return { path, sha256: createHash('sha256').update(text).digest('hex'), args: ['login', '--stdin'], wrongCode: 3, notSentCode: 7 }
}
const got = (): Record<string, any> => JSON.parse(readFileSync(seen, 'utf-8'))

async function create(program: unknown, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://shop.example.com', username: USER, password: SECRET, allowedAgents: ['alpha'], program, ...extra })
  expect(r.status, r.text).toBe(201)
  h.reads.length = 0
  return r.json().login.id as string
}
const login = (id: string, auth: RouteContext['auth'] = own('alpha')) => call('POST', `/api/vault/web-logins/${id}/program-login`, auth)
const row = (id: string) => getDb().prepare('SELECT * FROM vault_web_logins WHERE id = ?').get(id) as Record<string, any>
const copies = () => readdirSync(tmpdir()).filter((n) => n.startsWith('program-login-'))
const passwordReads = () => h.reads.filter((id) => id.startsWith('web-login-'))

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})
beforeEach(() => {
  getDb().exec('DELETE FROM vault_web_logins')
  h.vault.clear(); h.reads.length = 0; h.logs.length = 0; h.on = 'on'
  dir = mkdtempSync(join(tmpdir(), 'vpl-test-'))
  seen = join(dir, 'seen.json')
  webLoginDeps.syncMcp = async () => []
  webLoginDeps.programTimeoutMs = 20_000
  webLoginDeps.ensureBrowser = async () => null
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('a login by the entry\'s program', () => {
  it('hands over two lines on stdin and answers with the outcome only', async () => {
    const id = await create(script(`print(data); print(data, file=sys.stderr)`))
    const before = copies()
    const poison = { PYTHONPATH: dir, PYTHONSTARTUP: seen, HTTPS_PROXY: 'http://127.0.0.1:1', DASHBOARD_MARK: 'x' }
    Object.assign(process.env, poison)
    const r = await login(id).finally(() => { for (const k of Object.keys(poison)) delete process.env[k] })
    expect(r.status).toBe(200)
    expect(r.json()).toEqual({ outcome: 'success' })
    const g = got()
    expect(g.stdin).toBe(`${USER}\n${SECRET}\n`)
    expect(g.argv).toEqual(['login', '--stdin'])
    expect(g.isolated).toBe(1)
    // macOS's own python3 launcher adds a few developer variables; nothing of the server's environment gets in.
    expect(g.env.HOME).toBeTruthy()
    for (const k of [...Object.keys(poison), 'NODE_ENV', 'USER', 'PATH']) expect(g.env, k).not.toHaveProperty(k)
    expect(JSON.stringify([g.orig, g.env, g.cwd])).not.toContain(SECRET)
    expect(copies()).toEqual(before)
    expect(row(id)).toMatchObject({ locked_at: null, last_result: 'success', last_agent: 'alpha' })
  })

  it('neither the password, the username nor the program\'s output reaches the log; the program\'s sum does', async () => {
    const p = script(`print("OUTPUT-MARK", data); print("ERR-MARK", data, file=sys.stderr); sys.exit(1)`)
    const id = await create(p)
    const r = await login(id)
    const log = h.logs.join('\n')
    for (const s of [SECRET, USER, 'OUTPUT-MARK', 'ERR-MARK']) expect(log + r.text).not.toContain(s)
    expect(h.logs.filter((l) => l.includes('vault-program-login') && l.includes(String(p.sha256)) && l.includes('"exitCode":1'))).toHaveLength(1)
    expect(h.logs.some((l) => l.includes('vault-web-login-created') && l.includes(String(p.sha256)))).toBe(true)
  })

  it.each([
    ['sys.exit(3)', 'wrong'],
    ['sys.exit(1)', 'unknown'],
    ['raise SystemError("x")', 'unknown'],
    ['os.kill(os.getpid(), 9)', 'unknown'],
  ])('%s: %s, and the entry is locked for the browser login too', async (body, outcome) => {
    const id = await create(script(body))
    expect((await login(id)).json()).toEqual({ outcome })
    expect(row(id).locked_at).not.toBeNull()
    rmSync(seen)
    const again = await login(id)
    expect(again.status).toBe(423)
    expect(again.json()).toEqual({ outcome: 'locked' })
    expect((await call('POST', `/api/vault/web-logins/${id}/login`, own('alpha'))).status).toBe(423)
    expect(existsSync(seen)).toBe(false)
  })

  it('the "not sent" exit code only starts the cool-down', async () => {
    const id = await create(script('sys.exit(7)'))
    expect((await login(id)).json()).toEqual({ outcome: 'not-sent' })
    expect(row(id).locked_at).toBeNull()
    expect((await login(id)).status).toBe(429)
    expect((await call('POST', `/api/vault/web-logins/${id}/login`, own('alpha'))).status).toBe(429)
  })

  it('a locked entry starts nothing and reads no password', async () => {
    const id = await create(script(''))
    getDb().prepare('UPDATE vault_web_logins SET locked_at = 1 WHERE id = ?').run(id)
    expect((await login(id)).status).toBe(423)
    expect(passwordReads()).toEqual([])
    expect(existsSync(seen)).toBe(false)
  })

  it('the entry is locked while the program runs; a second call, by program or browser, is busy', async () => {
    const id = await create(script('time.sleep(1)'))
    const first = login(id)
    expect(row(id)).toMatchObject({ last_result: 'unknown' })
    expect(row(id).locked_at).not.toBeNull()
    expect((await login(id)).status).toBe(409)
    expect((await first).json()).toEqual({ outcome: 'success' })
    expect(row(id).locked_at).toBeNull()
    expect(passwordReads()).toHaveLength(1)
  })

  it('an unlock while the program runs does not survive a refused password', async () => {
    const id = await create(script('time.sleep(1); sys.exit(3)'))
    const first = login(id)
    getDb().prepare('UPDATE vault_web_logins SET locked_at = NULL WHERE id = ?').run(id)
    expect((await first).json()).toEqual({ outcome: 'wrong' })
    expect(row(id).locked_at).not.toBeNull()
    expect((await login(id)).status).toBe(423)
    expect(passwordReads()).toHaveLength(1)
  })

  it('a browser login in progress keeps the program out', async () => {
    const id = await create(script(''))
    let release = (): void => {}
    webLoginDeps.ensureBrowser = () => new Promise((r) => { release = () => r(null) })
    const browser = call('POST', `/api/vault/web-logins/${id}/login`, own('alpha'))
    expect((await login(id)).status).toBe(409)
    release()
    await browser
    expect((await login(id)).json()).toEqual({ outcome: 'success' })
  })

  it('a program that does not end is killed with its children before the answer, and the entry is locked', async () => {
    const pids = join(dir, 'pids')
    const id = await create(script(`c = subprocess.Popen(["/bin/sleep", "60"]); open(${JSON.stringify(pids)}, "w").write(f"{os.getpid()} {c.pid}"); time.sleep(60)`))
    webLoginDeps.programTimeoutMs = 2500
    const before = copies()
    expect((await login(id)).json()).toEqual({ outcome: 'unknown' })
    const [parent, child] = readFileSync(pids, 'utf-8').split(' ').map(Number)
    for (const pid of [parent!, child!]) expect(() => process.kill(pid, 0)).toThrow()
    expect(row(id).locked_at).not.toBeNull()
    expect(copies()).toEqual(before)
  })
})

describe('who may call it', () => {
  it.each([
    ['the shared token', { kind: 'token' }, 'own-token-required'],
    ['the shared token claiming the listed agent', { kind: 'token', agent: 'alpha' }, 'own-token-required'],
    ['the shared token naming the main agent', { kind: 'token', agent: MAIN_AGENT_ID }, 'own-token-required'],
    ['the owner session', SESSION, 'own-token-required'],
    ['another agent\'s own token', own('beta'), 'not-allowed'],
    ['another agent\'s own token claiming the listed one', { kind: 'token', agent: 'alpha', tokenAgent: 'beta' }, 'not-allowed'],
  ] as Array<[string, RouteContext['auth'], string]>)('%s: 403, nothing starts', async (_l, auth, outcome) => {
    const id = await create(script(''))
    const r = await login(id, auth)
    expect([r.status, r.json()]).toEqual([403, { outcome }])
    expect(passwordReads()).toEqual([])
    expect(existsSync(seen)).toBe(false)
    expect(row(id).last_result).toBeNull()
  })

  it('the agent-token allowlist lets the call through, and still no change of the entry', () => {
    expect(isAgentAllowed('/api/vault/web-logins/shop-example-com/program-login', 'POST', 'alpha')).toBe(true)
    expect(isAgentAllowed('/api/vault/web-logins/shop-example-com', 'PUT', 'alpha')).toBe(false)
  })

  it('an agent sees nothing of the program in the list, the owner does', async () => {
    const p = script('')
    await create(p)
    for (const auth of [own('alpha'), { kind: 'token', agent: MAIN_AGENT_ID }] as Array<RouteContext['auth']>) {
      const t = (await call('GET', '/api/vault/web-logins', auth)).text
      for (const s of ['program', String(p.sha256), 'login.py']) expect(t).not.toContain(s)
    }
    expect((await call('GET', '/api/vault/web-logins', SESSION)).json().logins[0].program).toEqual(p)
  })

  it('only the owner may set a program', async () => {
    const id = await create(null)
    for (const auth of [{ kind: 'token' }, own('alpha')] as Array<RouteContext['auth']>) {
      expect((await call('PUT', `/api/vault/web-logins/${id}`, auth, { program: script('') })).status).toBe(403)
    }
    expect(row(id).program).toBeNull()
  })
})

describe('the switch', () => {
  it('is off by default, overrides-only and the owner\'s', () => {
    expect(getSettingDefinition('VAULT_PROGRAM_LOGIN')).toMatchObject({ default: 'off', overridesOnly: true, ownerGated: true })
  })

  it('off: no program can be set, none runs, and a stored one can still be removed', async () => {
    const id = await create(script(''))
    h.on = 'off'
    expect((await login(id)).status).toBe(404)
    expect((await call('PUT', `/api/vault/web-logins/${id}`, SESSION, { program: script('') })).status).toBe(400)
    expect((await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://b.example.com', username: 'u', password: 'p', program: script('') })).status).toBe(400)
    expect(passwordReads()).toEqual([])
    expect(existsSync(seen)).toBe(false)
    expect((await call('PUT', `/api/vault/web-logins/${id}`, SESSION, { program: null })).status).toBe(200)
    expect(row(id).program).toBeNull()
  })
})

describe('a program that is not exactly the owner\'s does not start, and the password is not read', () => {
  const refused = async (id: string) => {
    expect((await login(id)).json()).toEqual({ outcome: 'program-refused' })
    expect(passwordReads()).toEqual([])
    expect(existsSync(seen)).toBe(false)
    expect(row(id).locked_at).toBeNull()
  }

  it('one changed byte', async () => {
    const p = script('')
    const id = await create(p)
    writeFileSync(String(p.path), readFileSync(String(p.path), 'utf-8') + '#')
    await refused(id)
  })

  it('a missing file, a link to the right file, a file others can write, a folder', async () => {
    const p = script('')
    const id = await create(p)
    chmodSync(String(p.path), 0o620)
    await refused(id)
    chmodSync(String(p.path), 0o602)
    await refused(id)
    chmodSync(String(p.path), 0o600)
    symlinkSync(String(p.path), join(dir, 'link.py'))
    for (const path of [join(dir, 'link.py'), join(dir, 'none.py'), dir]) {
      expect((await call('PUT', `/api/vault/web-logins/${id}`, SESSION, { program: { ...p, path } })).status).toBe(200)
      await refused(id)
    }
  })

  it('an entry with an extra field, and an entry without a program', async () => {
    await refused(await create(script(''), { extraValue: 'Firm-1', extraSelector: '#c' }))
    const bare = await create(null, { origin: 'https://bare.example.com' })
    expect((await login(bare)).json()).toEqual({ outcome: 'no-program' })
    expect(existsSync(seen)).toBe(false)
  })
})

describe('a value that is not one line never reaches the program', () => {
  it.each(['a\nb', 'a\rb', 'a\u0085b', 'a\u2028b', 'a\x1cb', 'a\0b'])('password %j', async (password) => {
    const id = await create(script(''), { password })
    expect((await login(id)).json()).toEqual({ outcome: 'program-refused' })
    expect(existsSync(seen)).toBe(false)
    expect(row(id).locked_at).toBeNull()
  })

  it('a username with a line break: the password is not even read', async () => {
    const id = await create(script(''), { username: 'a\nb' })
    expect((await login(id)).json()).toEqual({ outcome: 'program-refused' })
    expect(passwordReads()).toEqual([])
  })
})

describe('what a program may look like', () => {
  it.each([
    [{ path: 'login.py' }, 'a relative path'],
    [{ path: '/opt/../etc/x.py' }, 'a path with dots'],
    [{ sha256: 'ABC' }, 'a wrong sum'],
    [{ args: 'login' }, 'arguments as one text'],
    [{ args: ['a\nb'] }, 'a line break in an argument'],
    [{ wrongCode: 0 }, 'success as a failure code'],
    [{ wrongCode: 7 }, 'the same code twice'],
    [{ notSentCode: undefined }, 'a missing code'],
    [{ notSentCode: 1 }, 'the code of a crash as the not-sent code'],
    [{ notSentCode: 2 }, 'the code of a wrong start as the not-sent code'],
    [{ interpreter: '/bin/sh' }, 'an unknown field'],
  ] as Array<[Record<string, unknown>, string]>)('refuses %j (%s)', async (change, _why) => {
    const r = await call('POST', '/api/vault/web-logins', SESSION, { origin: 'https://shop.example.com', username: 'u', password: 'p', program: { ...script(''), ...change } })
    expect(r.status).toBe(400)
    expect(h.vault.size).toBe(0)
  })
})
