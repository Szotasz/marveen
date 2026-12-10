// ONBSETUPTOKEN1208: the setup wizard's login, /api/claude-plans/login/* with target 'onboarding'. The relay is a fake
// (setup-token-login.test.ts and setup-token-pty-relay.test.ts cover it), the probe a stub, the vault an in-memory Map.
// The owner gates are the REAL ones (mayActAsOwnerOrFirstRun over an in-memory database). From onboarding.ts only the
// three pieces the route uses are replaced: "is there a Claude credential" reads a fake fleet token file in the
// sandbox, and the store records its call instead of writing .env (POST /api/onboarding/claude-auth's own tests cover
// the write; storeClaudeCredential is that code, moved).
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { mkdirSync, mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-onb-login-test-'))
mkdirSync(join(tmpRoot, 'store'), { recursive: true })
const FLEET_FILE = join(tmpRoot, 'store', '.claude-oauth-token')

vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), PROJECT_ROOT: tmpRoot }))

const vaultSecrets = new Map<string, string>()
vi.mock('../web/vault.js', () => ({
  setSecret: (id: string, _label: string, value: string) => { vaultSecrets.set(id, value) },
  deleteSecret: (id: string) => vaultSecrets.delete(id),
  getSecret: (id: string) => vaultSecrets.get(id) ?? null,
}))

const logged: unknown[] = []
vi.mock('../logger.js', () => {
  const rec = (...args: unknown[]) => { logged.push(args) }
  return { logger: { info: rec, warn: rec, error: rec, debug: rec, child: () => ({ info: rec, warn: rec, error: rec, debug: rec }) } }
})

const stored: Array<{ cred: { token: string; apiKey: string }; verified: boolean; hadAuthBefore: boolean }> = []
let storeAnswer: { status: number; payload: Record<string, unknown> } = { status: 200, payload: { ok: true, verified: true, restarted: false, fleetRestart: false } }
vi.mock('../web/routes/onboarding.js', () => ({
  noClaudeCredentialYet: async () => !existsSync(FLEET_FILE),
  claudeAuthPresent: async () => existsSync(FLEET_FILE),
  storeClaudeCredential: async (cred: { token: string; apiKey: string }, verified: boolean, hadAuthBefore: boolean) => {
    stored.push({ cred, verified, hadAuthBefore })
    return storeAnswer
  },
}))

const { initDatabase, getDb } = await import('../db.js')
const { _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { tryHandleAuth } = await import('../web/routes/auth.js')
const { tryHandleClaudePlansLogin, setClaudePlanLoginDepsForTest } = await import('../web/routes/claude-plans-login.js')
const { CLAUDE_PLANS_PATH } = await import('../web/claude-plans.js')
import type { LaunchResult, RelayProcess } from '../web/setup-token-login.js'
import type { RouteContext } from '../web/routes/types.js'

// A made-up value in the shape the relay's parser accepts; not a credential.
const TOKEN = 'sk-ant-oat01-' + 'Fk3_-n'.repeat(16)
const LOGIN_URL = 'https://claude.com/cai/oauth/authorize?code=true&state=' + 'w'.repeat(43)
const TOKEN_AUTH: RouteContext['auth'] = { kind: 'token' }
const SESSION_AUTH: RouteContext['auth'] = { kind: 'session', user: 'owner' }

const responses: string[] = []
type Handler = (ctx: RouteContext) => Promise<boolean>
async function call(method: string, path: string, auth: RouteContext['auth'], body?: unknown, handler: Handler = tryHandleClaudePlansLogin) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 0, body: '' }
  const res = {
    writeHead(s: number) { out.status = s; return res },
    setHeader() {},
    end(d?: string) { if (d !== undefined) out.body += d },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await handler({ req, res: res as unknown as http.ServerResponse, path: url.pathname, method, url, auth })).toBe(true)
  responses.push(out.body)
  return { status: out.status, json: JSON.parse(out.body || '{}') as Record<string, any> }
}

let launches = 0
function fakeLaunch(): LaunchResult {
  launches++
  const dataCbs: Array<(s: string) => void> = []
  const exitCbs: Array<() => void> = []
  const relay: RelayProcess = {
    write: (d) => { if (d === '\r') setTimeout(() => dataCbs.forEach((cb) => cb(`\r\r\n\x1b[33m${TOKEN}\x1b[39m\r\r\n`)), 5) },
    end: () => { setTimeout(() => exitCbs.forEach((cb) => cb()), 1) },
    kill: () => {},
    onData: (cb) => { dataCbs.push(cb) },
    onExit: (cb) => { exitCbs.push(cb) },
  }
  setTimeout(() => dataCbs.forEach((cb) => cb(`\x1b]8;;${LOGIN_URL}\x07${LOGIN_URL}\x1b]8;;\x07\r\r\n`)), 5)
  return { ok: true, relay, cleanup: () => {} }
}

let probeResult: 'ok' | 'auth-rejected' | 'inconclusive' = 'ok'
const ONB = { target: 'onboarding' }
const PLAN = { id: 'second', label: 'Second Max', planType: 'personal', channelsAllowed: true }
const CODE = { code: 'AbCdEf123_xyz#state789' }

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})

afterAll(() => {
  setClaudePlanLoginDepsForTest(null)
  rmSync(tmpRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  if (existsSync(CLAUDE_PLANS_PATH)) rmSync(CLAUDE_PLANS_PATH)
  if (existsSync(FLEET_FILE)) rmSync(FLEET_FILE)
  vaultSecrets.clear()
  logged.length = 0
  responses.length = 0
  stored.length = 0
  launches = 0
  probeResult = 'ok'
  storeAnswer = { status: 200, payload: { ok: true, verified: true, restarted: false, fleetRestart: false } }
  setClaudePlanLoginDepsForTest({
    launch: fakeLaunch,
    probe: async () => probeResult,
    timeouts: { urlMs: 2000, codeMs: 5000, tokenMs: 2000, killMs: 100 },
  })
})

function fleetTokenPresent() { writeFileSync(FLEET_FILE, 'an-existing-fleet-credential', { mode: 0o600 }) }

function noTokenAnywhere() {
  for (const body of responses) expect(body).not.toContain(TOKEN)
  // An Error serializes to "{}": its message and stack are written out (Dani 92197, M4).
  const text = JSON.stringify(logged, (_k, v: unknown) => (v instanceof Error ? { message: v.message, stack: v.stack } : v))
  expect(text).not.toContain(TOKEN)
  expect(text).not.toContain(CODE.code)
}

describe('the gate of the wizard login (Samu 92036, condition 2)', () => {
  it('(a) a fleet token and no plan: the shared token cannot start the wizard login', async () => {
    fleetTokenPresent()
    const r = await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('owner_session_required')
    expect(launches).toBe(0)
  })

  it('(a) ... the owner session can', async () => {
    fleetTokenPresent()
    await call('POST', '/api/auth/users', TOKEN_AUTH, { username: 'owner', password: 'super-secret-pw', confirm_no_reset_path: true }, tryHandleAuth)
    const r = await call('POST', '/api/claude-plans/login/start', SESSION_AUTH, ONB)
    expect(r.status).toBe(200)
    expect(r.json.url).toBe(LOGIN_URL)
    await call('POST', '/api/claude-plans/login/cancel', SESSION_AUTH)
  })

  it('(b) no Claude credential at all: the first-run wizard login starts, and the token goes to the store', async () => {
    const r = await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    expect(r.status).toBe(200)
    expect(r.json.url).toBe(LOGIN_URL)
    const c = await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(c.status).toBe(200)
    expect(c.json).toEqual({ ok: true, verified: true, restarted: false, fleetRestart: false })
    expect(stored).toEqual([{ cred: { token: TOKEN, apiKey: '' }, verified: true, hadAuthBefore: false }])
    noTokenAnywhere()
  })

  it('(c) the plan login\'s gate is unchanged: with a fleet token and no plan, the shared token still starts a plan login', async () => {
    fleetTokenPresent()
    const r = await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, PLAN)
    expect(r.status).toBe(200)
    await call('POST', '/api/claude-plans/login/cancel', TOKEN_AUTH)
  })

  it('(c) ... and with a dashboard login it is the owner\'s, as before', async () => {
    await call('POST', '/api/auth/users', TOKEN_AUTH, { username: 'owner', password: 'super-secret-pw', confirm_no_reset_path: true }, tryHandleAuth)
    for (const body of [PLAN, ONB]) {
      const r = await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, body)
      expect(r.status).toBe(403)
    }
    expect(launches).toBe(0)
  })

  it('a credential stored while the wizard login waits: the code step takes the gate again', async () => {
    const r = await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    expect(r.status).toBe(200)
    fleetTokenPresent()
    const c = await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(c.status).toBe(403)
    expect(stored).toEqual([])
    await call('POST', '/api/claude-plans/login/cancel', TOKEN_AUTH)
  })
})

describe('the target field (condition 3)', () => {
  it('an unknown or wrongly typed target is refused before anything starts', async () => {
    for (const target of ['fleet', 'Onboarding', '', null, 1, ['onboarding']]) {
      const r = await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, { ...PLAN, target })
      expect(r.status, JSON.stringify(target)).toBe(400)
      expect(r.json.code).toBe('invalid-target')
    }
    expect(launches).toBe(0)
  })

  it('no target is a plan login (the Settings form, the agent card and the Bridge send none)', async () => {
    await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, PLAN)
    const c = await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(c.status).toBe(201)
    expect(c.json.id).toBe('second')
    expect(stored).toEqual([])
  })
})

describe('where the wizard login puts the token', () => {
  it('no plan is made, no plan token enters the vault', async () => {
    await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(stored).toHaveLength(1)
    expect(existsSync(CLAUDE_PLANS_PATH)).toBe(false)
    expect(vaultSecrets.size).toBe(0)
  })

  it('a token the probe proves dead is not stored', async () => {
    probeResult = 'auth-rejected'
    await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    const c = await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(c.status).toBe(400)
    expect(c.json.code).toBe('verify-failed')
    expect(stored).toEqual([])
    noTokenAnywhere()
  })

  it('the install\'s auth state is read before the probe, as on the paste route (Samu 92107 N1)', async () => {
    // A credential that appears while the probe runs must not count as "had auth before": the restart rule reads the
    // state before the save.
    setClaudePlanLoginDepsForTest({
      launch: fakeLaunch,
      probe: async () => { fleetTokenPresent(); return 'ok' },
      timeouts: { urlMs: 2000, codeMs: 5000, tokenMs: 2000, killMs: 100 },
    })
    await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(stored.map((s) => s.hadAuthBefore)).toEqual([false])
  })

  it('an inconclusive probe stores it unverified', async () => {
    probeResult = 'inconclusive'
    await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(stored.map((s) => s.verified)).toEqual([false])
  })

  it('the store\'s answer is passed on as it is (a failed write too)', async () => {
    storeAnswer = { status: 500, payload: { error: 'Nem sikerult elmenteni az .env-be.', reason: 'write-failed' } }
    await call('POST', '/api/claude-plans/login/start', TOKEN_AUTH, ONB)
    const c = await call('POST', '/api/claude-plans/login/code', TOKEN_AUTH, CODE)
    expect(c.status).toBe(500)
    expect(c.json.reason).toBe('write-failed')
    noTokenAnywhere()
  })
})
