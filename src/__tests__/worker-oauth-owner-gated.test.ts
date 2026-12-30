// WORKEROAUTHFILE review (Dani, 6013480928, B1): WORKER_OAUTH_TOKEN_FILE and WORKER_OAUTH_TOKEN_FILE_FAST choose the
// setup-token the background workers run (and bill) on. The shared fleet token is held by every sub-agent, so through
// POST/DELETE /api/settings any change of them needs the owner (ownerGated), the same rule as the network targets
// (NETTARGETENV1104). Like those, the flag does not make them overrides-only: the documented .env line keeps working.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

const settings = new Map<string, string>()
vi.mock('../settings-store.js', async (orig) => ({
  ...(await orig<typeof import('../settings-store.js')>()),
  getEffectiveSettingValue: (k: string) => settings.get(k) ?? '',
  getEffectiveSettingSource: (k: string) => ({ value: settings.get(k) ?? '', source: settings.has(k) ? 'override' : 'default' }),
  getSettingFallback: () => ({ value: '', source: 'default' }),
  setOverride: (k: string, v: unknown) => { settings.set(k, String(v)); return { ok: true } },
  clearOverride: (k: string) => { const had = settings.delete(k); return { ok: true, removed: had } },
}))
vi.mock('../db.js', async (orig) => ({ ...(await orig<typeof import('../db.js')>()), logConfigChange: () => {} }))
vi.mock('../store-watcher.js', () => ({ setStoreWriteActor: () => {} }))
vi.mock('../web/claude-rotation-heartbeat.js', () => ({ syncRotationHeartbeatTask: () => {} }))

const { tryHandleSettings } = await import('../web/routes/settings.js')
const registry = await import('../config-registry.js')
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')

const KEYS = ['WORKER_OAUTH_TOKEN_FILE', 'WORKER_OAUTH_TOKEN_FILE_FAST']
const SHARED_RULES = 'CLAUDEMD_SHARED_RULES' // #3790: switches on a text that goes into every agent's CLAUDE.md

type Auth = { kind: 'token' | 'session' | 'device'; scope?: 'full' | 'operator'; user?: string }
async function call(method: 'POST' | 'DELETE', path: string, body: unknown, auth: Auth, headers: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  const str = body === undefined ? '' : JSON.stringify(body)
  const req: any = { headers, on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data' && str) cb(Buffer.from(str)); if (ev === 'end') cb() } }
  const url = new URL(`http://localhost${path}`)
  expect(await tryHandleSettings({ req, res, path: url.pathname, method, url, auth } as any)).toBe(true)
  return out
}
let ownerId = 0
const ownerCookie = () => `${SESSION_COOKIE_NAME}=${createSession({ userId: ownerId, username: 'owner' })}`

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  settings.clear()
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  ownerId = createDashboardUser('owner', 'x'.repeat(60)).id
})

describe('registry: the worker credential keys are ownerGated, not loosens, not a network target', () => {
  it.each(KEYS)('%s', (key) => {
    const def = registry.getSettingDefinition(key)!
    expect(def.ownerGated).toBe(true)
    expect(def.loosens).toBeUndefined()
    expect(def.netTarget).toBeFalsy()
    expect(registry.isOverridesOnly(def)).toBe(false)
  })
})

describe('route: any change of a worker credential key needs the owner', () => {
  it.each(KEYS)('%s: the shared token and a device key get 403 for a set and a reset; the value stays', async (key) => {
    settings.set(key, '/Users/owner/.config/worker.token')
    const r = await call('POST', '/api/settings', { key, value: '/Users/someone/else.token' }, { kind: 'token' })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('owner_session_required')
    // clearing it is a change too (back to the fleet token): also the owner's
    expect((await call('POST', '/api/settings', { key, value: '' }, { kind: 'token' })).status).toBe(403)
    expect((await call('DELETE', `/api/settings/${key}`, undefined, { kind: 'token' })).status).toBe(403)
    expect((await call('POST', '/api/settings', { key, value: '/Users/someone/else.token' }, { kind: 'device', scope: 'full' })).status).toBe(403)
    expect(settings.get(key)).toBe('/Users/owner/.config/worker.token')
  })

  it.each(KEYS)('%s: the owner session may set and reset it', async (key) => {
    const owner = { kind: 'session' as const, user: 'owner' }
    expect((await call('POST', '/api/settings', { key, value: '/Users/owner/.config/worker.token' }, owner, { cookie: ownerCookie() })).status).toBe(200)
    expect(settings.get(key)).toBe('/Users/owner/.config/worker.token')
    expect((await call('DELETE', `/api/settings/${key}`, undefined, owner, { cookie: ownerCookie() })).status).toBe(200)
    expect(settings.has(key)).toBe(false)
  })

  it('CLAUDEMD_SHARED_RULES: only the owner session switches it, either way', async () => {
    const def = registry.getSettingDefinition(SHARED_RULES)!
    expect([def.ownerGated, def.loosens, registry.isOverridesOnly(def)]).toEqual([true, undefined, false])
    settings.set(SHARED_RULES, '0')
    const r = await call('POST', '/api/settings', { key: SHARED_RULES, value: '1' }, { kind: 'token' })
    expect([r.status, r.body.code]).toEqual([403, 'owner_session_required'])
    expect((await call('DELETE', `/api/settings/${SHARED_RULES}`, undefined, { kind: 'token' })).status).toBe(403)
    expect(settings.get(SHARED_RULES)).toBe('0')
    expect((await call('POST', '/api/settings', { key: SHARED_RULES, value: '1' }, { kind: 'session', user: 'owner' }, { cookie: ownerCookie() })).status).toBe(200)
  })

  it('KONTROLL: a plain key stays open to the token', async () => {
    expect((await call('POST', '/api/settings', { key: 'KANBAN_WIP_WARN_PCT', value: 60 }, { kind: 'token' })).status).toBe(200)
  })
})
