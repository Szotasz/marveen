// AGENTEFFORT1211 (review 8): AGENT_EFFORT_LEVEL is owner-gated on the Settings route too. Before this the shared fleet
// token (every agent holds it) could set any agent's effort through POST /api/settings, around the owner gate of
// PUT /api/agents/:name/effort. Now any change, a reset included, needs the owner; the .env line keeps working
// (ownerGated does not make the key overrides-only).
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

const { tryHandleSettings } = await import('../web/routes/settings.js')
const registry = await import('../config-registry.js')
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')

const KEY = 'AGENT_EFFORT_LEVEL'
type Auth = { kind: 'token' | 'session' | 'device'; scope?: 'full' | 'operator'; user?: string; tokenAgent?: string }
async function call(method: 'POST' | 'DELETE', path: string, body: unknown, auth: Auth, headers: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 0, body: null } // eslint-disable-line @typescript-eslint/no-explicit-any
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } } // eslint-disable-line @typescript-eslint/no-explicit-any
  const str = body === undefined ? '' : JSON.stringify(body)
  const req: any = { headers, on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data' && str) cb(Buffer.from(str)); if (ev === 'end') cb() } } // eslint-disable-line @typescript-eslint/no-explicit-any
  const url = new URL(`http://localhost${path}`)
  expect(await tryHandleSettings({ req, res, path: url.pathname, method, url, auth } as any)).toBe(true) // eslint-disable-line @typescript-eslint/no-explicit-any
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

describe(`${KEY} on the Settings route`, () => {
  it('is ownerGated, not loosens and not a network target (its .env line stays in effect)', () => {
    const def = registry.getSettingDefinition(KEY)!
    expect(def.ownerGated).toBe(true)
    expect(def.loosens).toBeUndefined()
    expect(def.netTarget).toBeFalsy()
    expect(registry.isOverridesOnly(def)).toBe(false)
  })

  it('the shared token, a sub-agent token and the token beside a sub-agent cookie get 403 for a set and a reset; nothing written', async () => {
    settings.set(KEY, 'vince=high')
    for (const auth of [{ kind: 'token' as const }, { kind: 'token' as const, tokenAgent: 'samu' }]) {
      const r = await call('POST', '/api/settings', { key: KEY, value: 'vince=max' }, auth)
      expect(r.status).toBe(403)
      expect(r.body.code).toBe('owner_session_required')
      // its own reason (review round 2): not the network-target text, which is not true for an effort level
      expect(r.body.error).toMatch(/effort level\), a cost decision/)
      expect(r.body.error).not.toMatch(/where the token, a prompt or memory text is sent/)
      const del = await call('DELETE', `/api/settings/${KEY}`, undefined, auth)
      expect(del.status).toBe(403)
      expect(del.body.error).toMatch(/a cost decision/)
    }
    expect((await call('POST', '/api/settings', { key: KEY, value: 'vince=max' }, { kind: 'token', tokenAgent: 'samu' }, { cookie: ownerCookie() })).status).toBe(403)
    expect(settings.get(KEY)).toBe('vince=high')
  })

  it('the owner session, and the token with the owner cookie, may set and reset it', async () => {
    expect((await call('POST', '/api/settings', { key: KEY, value: 'vince=xhigh' }, { kind: 'session', user: 'owner' })).status).toBe(200)
    expect(settings.get(KEY)).toBe('vince=xhigh')
    expect((await call('POST', '/api/settings', { key: KEY, value: '*=medium,vince=max' }, { kind: 'token' }, { cookie: ownerCookie() })).status).toBe(200)
    expect(settings.get(KEY)).toBe('*=medium,vince=max')
    expect((await call('DELETE', `/api/settings/${KEY}`, undefined, { kind: 'session', user: 'owner' })).status).toBe(200)
    expect(settings.has(KEY)).toBe(false)
  })
})
