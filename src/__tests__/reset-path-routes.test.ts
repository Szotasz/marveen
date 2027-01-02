// PWRESETPATH1205 (customer case JUDITBRIDGEPW1205): a dashboard password is not set silently while a forgotten
// password's reset code has nowhere to go. Creating a login and changing the password answer 428 no_reset_path (the
// reason and the fix) until the owner confirms; the reset-code request's 409 names the reason; GET /api/auth/reset-path
// tells the Security card. ownerPrivateRoute is stubbed here (its own rule: owner-reset-path.test.ts); nothing is sent.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import type { OwnerPrivateRoute } from '../notify.js'
import type { RouteContext } from '../web/routes/types.js'

const route: { value: OwnerPrivateRoute } = { value: { ok: true, via: 'telegram' } }
const lang = { value: 'hu' }
vi.mock('../notify.js', () => ({
  notifyChannel: vi.fn(async () => {}),
  notifyTelegram: vi.fn(async () => {}),
  notifySecurityEvent: vi.fn(async () => {}),
  notifyOwner: vi.fn(async () => {}),
  sendOwnerPrivate: vi.fn(async () => ({ sent: false, reason: 'no_private_channel' })),
  ownerPrivateRoute: vi.fn(async () => route.value),
}))
vi.mock('../settings-store.js', async (orig) => ({
  ...(await orig<typeof import('../settings-store.js')>()),
  getEffectiveSettingValue: (k: string) => (k === 'DASHBOARD_LANG' ? lang.value : ''),
}))

const { initDatabase, getDb, getDashboardUser } = await import('../db.js')
const { tryHandleAuth } = await import('../web/routes/auth.js')
const { requiresAuth, publicListenerOpenPath } = await import('../web/auth-gate.js')
const { verifyPassword } = await import('../web/password-hash.js')
const { _resetThrottleForTest } = await import('../web/login-throttle.js')
const { _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { sendOwnerPrivate, ownerPrivateRoute } = await import('../notify.js')

type Res = { statusCode: number; headers: Record<string, unknown>; body: string }
async function call(method: string, path: string, opts: { body?: unknown; auth?: RouteContext['auth'] } = {}) {
  const r = Readable.from(opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))]) as unknown as http.IncomingMessage
  ;(r as unknown as { headers: object }).headers = {}
  const res: Res & { writeHead: (s: number, h?: object) => unknown; setHeader: (k: string, v: string) => void; end: (d?: string) => void } = {
    statusCode: 0, headers: {}, body: '',
    writeHead(s, h) { this.statusCode = s; Object.assign(this.headers, h ?? {}); return this },
    setHeader(k, v) { this.headers[k] = v },
    end(d) { if (d !== undefined) this.body += d },
  }
  const ctx: RouteContext = { req: r, res: res as unknown as http.ServerResponse, path, method, url: new URL(`http://127.0.0.1:3420${path}`), auth: opts.auth }
  expect(await tryHandleAuth(ctx)).toBe(true)
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') as Record<string, unknown> }
}

const TOKEN: RouteContext['auth'] = { kind: 'token' }
const SESSION: RouteContext['auth'] = { kind: 'session', user: 'alice' }
const PW = 'super-secret-pw'
const NEW_PW = 'brand-new-password-1'
const NO_ROUTE: OwnerPrivateRoute = { ok: false, reason: 'several_private_chats' }

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})

beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users; DELETE FROM config_change_log')
  _clearSessionCacheForTest()
  _resetThrottleForTest()
  route.value = { ok: true, via: 'telegram' }
  lang.value = 'hu'
  vi.mocked(ownerPrivateRoute).mockClear()
})

describe('creating a login (POST /api/auth/users)', () => {
  it('with a route: created at once, no confirmation asked', async () => {
    expect((await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW } })).status).toBe(201)
    expect(ownerPrivateRoute).toHaveBeenCalledTimes(1)
  })

  it('without one: 428 with the reason and the fix, and NO login is created until the owner confirms', async () => {
    route.value = NO_ROUTE
    const first = await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW } })
    expect(first.status).toBe(428)
    expect(first.body).toMatchObject({ code: 'no_reset_path', reason: 'several_private_chats' })
    expect(String(first.body.error)).toContain('több ember')
    expect(String(first.body.error)).toContain('OWNER_ALERT_CHAT_ID')
    expect(getDashboardUser('alice')).toBeUndefined()
    // only a literal true confirms
    expect((await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW, confirm_no_reset_path: 'yes' } })).status).toBe(428)
    expect(getDashboardUser('alice')).toBeUndefined()
    const confirmed = await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW, confirm_no_reset_path: true } })
    expect(confirmed.status).toBe(201)
    expect(getDashboardUser('alice')).toBeDefined()
  })

  it('the text follows the dashboard language', async () => {
    route.value = { ok: false, reason: 'group_chat' }
    lang.value = 'en'
    const r = await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW } })
    expect(r.status).toBe(428)
    expect(String(r.body.error)).toMatch(/^Save this password in a password manager: if you forget it, a reset code cannot reach you right now\. A group/)
  })

  it('a bad password or a taken name is answered first: the check does not hide them', async () => {
    route.value = NO_ROUTE
    expect((await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: 'x' } })).status).toBe(400)
    expect(ownerPrivateRoute).not.toHaveBeenCalled()
  })
})

describe('changing the password (POST /api/auth/password)', () => {
  it('without a route: 428 and the old password stays; confirmed: changed', async () => {
    expect((await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW } })).status).toBe(201)
    route.value = NO_ROUTE
    const body = { current_password: PW, new_password: NEW_PW }
    const first = await call('POST', '/api/auth/password', { auth: SESSION, body })
    expect(first.status).toBe(428)
    expect(first.body.code).toBe('no_reset_path')
    expect(await verifyPassword(PW, getDashboardUser('alice')!.password_hash)).toBe(true)
    const confirmed = await call('POST', '/api/auth/password', { auth: SESSION, body: { ...body, confirm_no_reset_path: true } })
    expect(confirmed.status).toBe(200)
    expect(await verifyPassword(NEW_PW, getDashboardUser('alice')!.password_hash)).toBe(true)
  })

  it('a wrong current password is still a 401, before the check', async () => {
    expect((await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW } })).status).toBe(201)
    route.value = NO_ROUTE
    vi.mocked(ownerPrivateRoute).mockClear()
    expect((await call('POST', '/api/auth/password', { auth: SESSION, body: { current_password: 'wrong-one-xx', new_password: NEW_PW } })).status).toBe(401)
    expect(ownerPrivateRoute).not.toHaveBeenCalled()
  })
})

describe('the reset-code request\'s 409', () => {
  it('names the reason and the fix, never a chat id', async () => {
    expect((await call('POST', '/api/auth/users', { auth: TOKEN, body: { username: 'alice', password: PW } })).status).toBe(201)
    for (const reason of ['several_private_chats', 'no_private_chat', 'group_chat', 'no_channel'] as const) {
      route.value = { ok: false, reason }
      getDb().exec('DELETE FROM config_change_log') // the 3-an-hour cap counts from it
      const r = await call('POST', '/api/auth/password-reset/request', { auth: TOKEN, body: { username: 'alice' } })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ code: 'no_private_channel', reason })
      expect(String(r.body.error)).toMatch(/^A visszaállító kód nem küldhető el\. /)
      expect(String(r.body.error)).not.toMatch(/\d{6,}/)
    }
    expect(sendOwnerPrivate).toHaveBeenCalled()
  })
})

describe('GET /api/auth/reset-path', () => {
  it('the channel when there is a route, the reason and the fix when not; nothing sent', async () => {
    vi.mocked(sendOwnerPrivate).mockClear()
    expect((await call('GET', '/api/auth/reset-path', { auth: TOKEN })).body).toEqual({ ok: true, via: 'telegram' })
    route.value = { ok: false, reason: 'no_private_chat' }
    const r = await call('GET', '/api/auth/reset-path', { auth: SESSION })
    expect(r.body).toMatchObject({ ok: false, reason: 'no_private_chat' })
    expect(String(r.body.problem)).toContain('nincs privát chat')
    expect(sendOwnerPrivate).not.toHaveBeenCalled()
  })

  it('needs a principal: no caller, an operator key and an approver are refused; never public', async () => {
    expect((await call('GET', '/api/auth/reset-path')).status).toBe(403)
    expect((await call('GET', '/api/auth/reset-path', { auth: { kind: 'device', device: 'op', deviceId: 1, scope: 'operator' } })).status).toBe(403)
    expect((await call('GET', '/api/auth/reset-path', { auth: { kind: 'approver', user: 'bob' } as RouteContext['auth'] })).status).toBe(403)
    expect(requiresAuth('/api/auth/reset-path', 'GET')).toBe(true)
    expect(publicListenerOpenPath('/api/auth/reset-path', 'GET')).toBe(false)
  })
})
