// A Bridge key issued on the server's own machine (`bridge-local-key`): without the owner's session beside it, it gets
// nothing beyond the shared token, and it has that token's first-run setup (localKeyAlone, routes/auth.ts). With the
// session, and for a key paired over SSH, nothing changes. Real resolveAuth, keys and sessions, on a throwaway store.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const ROOT = vi.hoisted(() => ({ dir: '' }))
vi.mock('../config.js', async (orig) => {
  const { mkdtempSync: mk } = await import('node:fs')
  const { tmpdir: td } = await import('node:os')
  const { join: j } = await import('node:path')
  ROOT.dir = mk(j(td(), 'local-device-key-'))
  return { ...(await orig<typeof import('../config.js')>()), PROJECT_ROOT: ROOT.dir, STORE_DIR: j(ROOT.dir, 'store') }
})
import { MAIN_AGENT_ID } from '../config.js'
import { getDashboardUser, getDb, initDatabase, listAgentMessages } from '../db.js'
import { VOICE_CHANNEL_AGENT_ID } from '../channel-coordinator/ingest.js'
import { resolveAuth, SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import { _clearDeviceKeyCacheForTest, mintBridgeDeviceKey } from '../web/auth-device-keys.js'
import { _clearSessionCacheForTest, createSession } from '../web/auth-sessions.js'
import { tryHandleAgents } from '../web/routes/agents.js'
import { localKeyAlone, mayActAsOwner, mayActAsOwnerOrFirstRun, tryHandleAuth } from '../web/routes/auth.js'
import { tryHandleClaudePlansLogin } from '../web/routes/claude-plans-login.js'
import { updatedByOf } from '../web/routes/custom-commands.js'
import { mayMarkUrgent, tryHandleMessages } from '../web/routes/messages.js'
import type { RouteContext } from '../web/routes/types.js'

const TOKEN = 'c'.repeat(64)
const LOCAL_ID = '11111111-2222-3333-4444-555555555555'
const PAIRED_ID = '99999999-8888-7777-6666-555555555555'
const STATUS = '/api/claude-plans/login/status'
const TRANSCRIPT = `/api/agents/${MAIN_AGENT_ID}/transcript`
let cookie = ''
let local = ''
let paired = ''

function request(bearer: string, path: string, opts: { cookie?: boolean; method?: string; body?: unknown } = {}): { req: http.IncomingMessage; auth: RouteContext['auth'] } {
  const method = opts.method ?? 'GET'
  const req = Readable.from(opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))]) as unknown as http.IncomingMessage
  req.headers = { authorization: `Bearer ${bearer}`, ...(opts.cookie ? { cookie: `${SESSION_COOKIE_NAME}=${cookie}` } : {}) }
  req.url = path
  req.method = method
  return { req, auth: resolveAuth(req, new URL(`http://127.0.0.1:3420${path}`), path, method, TOKEN) as RouteContext['auth'] }
}

async function hit(handler: (ctx: RouteContext) => Promise<boolean>, bearer: string, path: string, opts: Parameters<typeof request>[2] = {}) {
  const { req, auth } = request(bearer, path, opts)
  const out = { status: 0, body: {} as Record<string, unknown> }
  const res: any = {
    writeHead(s: number) { out.status = s; return res }, setHeader() {}, getHeader() { return undefined },
    end(data?: unknown) { if (data) out.body = JSON.parse(String(data)) },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  expect(await handler({ req, res, path: url.pathname, method: opts.method ?? 'GET', url, fedPeer: null, auth } as RouteContext)).toBe(true)
  return out
}

const transcript = (bearer: string, withOwner = false) => hit((c) => tryHandleAgents(c, join(ROOT.dir, 'web')), bearer, TRANSCRIPT, { cookie: withOwner })
const voicePost = (bearer: string, withOwner = false) => hit(tryHandleMessages, bearer, '/api/messages', { cookie: withOwner, method: 'POST', body: { from: VOICE_CHANNEL_AGENT_ID, to: MAIN_AGENT_ID, content: 'hello from the voice lane' } })
const loginStatus = (bearer: string, withOwner = false) => hit(tryHandleClaudePlansLogin, bearer, STATUS, { cookie: withOwner })
/** A stored plan: from here on a plan login is the owner's (or a paired Bridge's), not first-run setup. */
const storePlan = () => writeFileSync(join(ROOT.dir, 'store', 'claude-plans.json'), JSON.stringify([{ id: 'first' }]))

async function createOwner(): Promise<void> {
  const url = new URL('http://127.0.0.1:3420/api/auth/users')
  const req = Readable.from([Buffer.from(JSON.stringify({ username: 'owner', password: 'super-secret-pw', confirm_no_reset_path: true }))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 0 }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end() {} }
  await tryHandleAuth({ req, res, path: url.pathname, method: 'POST', url, auth: { kind: 'token' } } as RouteContext)
  expect(out.status).toBe(201)
  cookie = createSession({ userId: getDashboardUser('owner')!.id, username: 'owner' })
}

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
  mkdirSync(join(ROOT.dir, 'store'), { recursive: true })
})
afterAll(() => { rmSync(ROOT.dir, { recursive: true, force: true }) })
beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users; DELETE FROM device_keys')
  _clearSessionCacheForTest()
  _clearDeviceKeyCacheForTest()
  rmSync(join(ROOT.dir, 'store', 'claude-plans.json'), { force: true })
  cookie = ''
  local = mintBridgeDeviceKey('Bridge 11111111 - local', LOCAL_ID, { local: true }).minted.key
  paired = mintBridgeDeviceKey('Bridge', PAIRED_ID).minted.key
})

describe('the principal', () => {
  it('carries local only for a local key, on both lanes a device key signs in on', () => {
    expect(request(local, '/api/agents').auth).toMatchObject({ kind: 'device', scope: 'full', local: true })
    // The same from the stored row, as after a restart (the CLI issues the key in its own process).
    _clearDeviceKeyCacheForTest()
    expect(request(local, '/api/agents').auth).toMatchObject({ kind: 'device', scope: 'full', local: true })
    expect(request(paired, '/api/agents').auth).not.toHaveProperty('local')
    const sse = `/api/agents/${MAIN_AGENT_ID}/pane/stream`
    const viaQuery = (key: string) => resolveAuth({ headers: {} } as http.IncomingMessage, new URL(`http://127.0.0.1:3420${sse}?token=${key}`), sse, 'GET', TOKEN)
    expect(viaQuery(local)).toMatchObject({ kind: 'device', local: true })
    expect(viaQuery(paired)).toMatchObject({ kind: 'device' })
    expect(viaQuery(paired)).not.toHaveProperty('local')
  })

  it('web.ts hands it on to the routes', () => {
    expect(readFileSync(join(__dirname, '..', 'web.ts'), 'utf8')).toContain('...(auth.local ? { local: true as const } : {})')
  })

  it('is fixed when the request signs in: issuing the key again meanwhile does not lift it', () => {
    const { req, auth } = request(local, '/api/messages', { method: 'POST' })
    mintBridgeDeviceKey('Bridge', LOCAL_ID)
    expect(localKeyAlone(auth, req)).toBe(true)
  })
})

describe('a local key without the owner session is the shared token', () => {
  beforeEach(async () => { await createOwner(); storePlan() })

  it('transcript: refused as the token is; with the session, and for a paired key, the caller gate opens', async () => {
    const refused = await transcript(TOKEN)
    expect(refused.status).toBe(403)
    expect(await transcript(local)).toEqual(refused)
    expect((await transcript(local, true)).body).not.toEqual(refused.body)
    expect((await transcript(paired)).body).not.toEqual(refused.body)
  })

  it('voice channel sender: refused as the token is, and nothing is stored; with the session, and for a paired key, it is sent', async () => {
    const before = listAgentMessages(1000).length
    const refused = await voicePost(TOKEN)
    expect(refused.status).toBe(403)
    expect(await voicePost(local)).toEqual(refused)
    expect(listAgentMessages(1000).length).toBe(before)
    expect((await voicePost(local, true)).status).toBe(200)
    expect((await voicePost(paired)).status).toBe(200)
    expect(listAgentMessages(1000).length).toBe(before + 2)
  })

  it('plan login: refused as the token is; with the session, and for a paired key, allowed', async () => {
    const refused = await loginStatus(TOKEN)
    expect(refused.status).toBe(403)
    expect(await loginStatus(local)).toEqual(refused)
    expect((await loginStatus(local, true)).status).toBe(200)
    expect((await loginStatus(paired)).status).toBe(200)
  })

  it('urgent rows: a listed local key needs the session, a listed paired key does not', () => {
    const l = request(local, '/api/messages')
    const o = request(local, '/api/messages', { cookie: true })
    const p = request(paired, '/api/messages')
    const listed = new Set([l.auth!.deviceId!, p.auth!.deviceId!])
    expect(mayMarkUrgent(l.auth, listed, l.req)).toBe(false)
    expect(mayMarkUrgent(l.auth, listed)).toBe(false)
    expect(mayMarkUrgent(o.auth, listed, o.req)).toBe(true)
    expect(mayMarkUrgent(p.auth, listed, p.req)).toBe(true)
  })

  it('a custom command names the owner as its author only with the session, or for a paired key', () => {
    const l = request(local, '/api/custom-commands')
    const o = request(local, '/api/custom-commands', { cookie: true })
    const p = request(paired, '/api/custom-commands')
    expect(updatedByOf(l.auth, l.req)).toBe('device:Bridge 11111111 - local')
    expect(updatedByOf(o.auth, o.req)).toBe('owner:device:Bridge 11111111 - local')
    expect(updatedByOf(p.auth, p.req)).toBe('owner:device:Bridge')
  })

  it('is never the owner, and first-run setup is over once a login exists', () => {
    const l = request(local, '/api/agents')
    const o = request(local, '/api/agents', { cookie: true })
    expect(mayActAsOwner(l.auth, l.req)).toBe(false)
    expect(mayActAsOwner(o.auth, o.req)).toBe(true)
    expect(mayActAsOwnerOrFirstRun(l.auth, l.req, 'agent-create')).toBe(false)
  })
})

describe('first-run setup, before any dashboard login exists', () => {
  it('the first plan login opens for a local key as for the token, until a plan is stored', async () => {
    expect((await loginStatus(TOKEN)).status).toBe(200)
    expect((await loginStatus(local)).status).toBe(200)
    storePlan()
    // Still first-run by the users, but no longer the first plan: the token and the local key are refused alike.
    const refused = await loginStatus(TOKEN)
    expect(refused.status).toBe(403)
    expect(await loginStatus(local)).toEqual(refused)
  })

  it('the setup steps open for a local key as for the token; a paired key keeps only the first login', () => {
    const l = request(local, '/api/agents')
    const p = request(paired, '/api/agents')
    const t = request(TOKEN, '/api/agents')
    for (const why of ['agent-create', 'channel-setup', 'onboarding-identity', 'onboarding-claude-auth', 'first-login'] as const) {
      expect(mayActAsOwnerOrFirstRun(t.auth, t.req, why), why).toBe(true)
      expect(mayActAsOwnerOrFirstRun(l.auth, l.req, why), why).toBe(true)
      expect(mayActAsOwnerOrFirstRun(p.auth, p.req, why), why).toBe(why === 'first-login')
    }
    // A key has been issued, so a first device can no longer be paired this way by either.
    expect(mayActAsOwnerOrFirstRun(t.auth, t.req, 'first-device')).toBe(false)
    expect(mayActAsOwnerOrFirstRun(l.auth, l.req, 'first-device')).toBe(false)
  })
})
