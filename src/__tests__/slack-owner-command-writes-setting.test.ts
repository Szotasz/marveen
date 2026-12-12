// SLACKCMD1211 (the owner's decision 5 of 12-11): WRITE commands from the owner's Slack DM sit behind a NEW switch,
// SLACK_OWNER_COMMAND_WRITES, off by default. Switching it ON lets a Slack message change the main session, so it takes
// the owner's dashboard session (the `loosens` owner gate, as APPROVAL_SLACK_*): the shared fleet token alone is
// refused. Switching it off stays open to every caller.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

const settings = new Map<string, string>()
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (k: string) => settings.get(k) ?? (k === 'SLACK_OWNER_COMMAND_WRITES' ? 'off' : ''),
  getEffectiveSettingSource: (k: string) => ({ value: settings.get(k) ?? 'off', source: settings.has(k) ? 'override' : 'default' }),
  getSettingFallback: () => ({ value: 'off', source: 'default' }),
  setOverride: (k: string, v: unknown) => { settings.set(k, String(v)); return { ok: true } },
  clearOverride: (k: string) => { const had = settings.delete(k); return { ok: true, removed: had } },
}))
vi.mock('../db.js', async (orig) => ({ ...(await orig<typeof import('../db.js')>()), logConfigChange: () => {} }))
vi.mock('../store-watcher.js', () => ({ setStoreWriteActor: () => {} }))
vi.mock('../web/claude-rotation-heartbeat.js', () => ({ syncRotationHeartbeatTask: () => {} }))

const { tryHandleSettings } = await import('../web/routes/settings.js')
const { SETTINGS_REGISTRY, isOverridesOnly } = await import('../config-registry.js')
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')
const { SLACK_COMMAND_WRITES_KEY } = await import('../owner-identity.js')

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
const KEY = 'SLACK_OWNER_COMMAND_WRITES'
const set = (value: string, auth: Auth, headers: Record<string, string> = {}) => call('POST', '/api/settings', { key: KEY, value }, auth, headers)
let ownerId = 0
const ownerCookie = () => `${SESSION_COOKIE_NAME}=${createSession({ userId: ownerId, username: 'owner' })}`

beforeAll(() => { initDatabase(':memory:') })

describe('SLACK_OWNER_COMMAND_WRITES: the registry entry', () => {
  it('a new key, off by default, on/off only, overrides-only; turning it on loosens, turning it off does not', () => {
    expect(SLACK_COMMAND_WRITES_KEY).toBe(KEY)
    const d = SETTINGS_REGISTRY.find((x) => x.key === KEY)!
    expect(d).toMatchObject({ type: 'string', default: 'off', module: 'channels', secret: false })
    expect(isOverridesOnly(d)).toBe(true)
    expect(d.loosens!('off', 'on')).toBe(true)
    expect(d.loosens!('off', ' ON ')).toBe(true)
    expect(d.loosens!('on', 'off')).toBe(false)
    expect(d.loosens!('on', 'on')).toBe(false)
    expect(d.validate!('on')).toBeNull()
    expect(d.validate!('off')).toBeNull()
    for (const bad of ['igen', '1', 'true', '']) expect(d.validate!(bad), bad).not.toBeNull()
  })
})

describe('SLACK_OWNER_COMMAND_WRITES: the owner gate on POST /api/settings', () => {
  beforeEach(() => {
    settings.clear()
    getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
    _clearSessionCacheForTest()
    ownerId = createDashboardUser('owner', 'x'.repeat(60)).id
  })

  it('the shared bearer token alone may NOT switch it on (403 owner_session_required); the value stays off', async () => {
    const r = await set('on', { kind: 'token' })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('owner_session_required')
    expect((await set('on', { kind: 'token' }, { cookie: `${SESSION_COOKIE_NAME}=not-a-session` })).status).toBe(403)
    expect((await set('on', { kind: 'device', scope: 'full' })).status).toBe(403)
    expect(settings.has(KEY)).toBe(false)
  })

  it('before the first dashboard login exists, the token may not switch it on either', async () => {
    getDb().exec('DELETE FROM dashboard_users')
    const r = await set('on', { kind: 'token' })
    expect(r.status).toBe(403)
    expect(settings.has(KEY)).toBe(false)
  })

  it('the owner\'s session switches it on (also from a browser sending the token with its session cookie)', async () => {
    expect((await set('on', { kind: 'session', user: 'owner' })).status).toBe(200)
    expect(settings.get(KEY)).toBe('on')
    settings.clear()
    expect((await set('on', { kind: 'token' }, { cookie: ownerCookie() })).status).toBe(200)
    expect(settings.get(KEY)).toBe('on')
  })

  it('switching it off (or resetting it to the default) is open to the token: it only tightens', async () => {
    settings.set(KEY, 'on')
    expect((await set('off', { kind: 'token' })).status).toBe(200)
    expect(settings.get(KEY)).toBe('off')
    settings.set(KEY, 'on')
    expect((await call('DELETE', `/api/settings/${KEY}`, undefined, { kind: 'token' })).status).toBe(200)
    expect(settings.has(KEY)).toBe(false)
  })

  it('an invalid value is a 400, nothing stored', async () => {
    const r = await set('igen', { kind: 'session', user: 'owner' })
    expect(r.status).toBe(400)
    expect(settings.has(KEY)).toBe(false)
  })
})
