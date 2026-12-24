// AGENTTOKENS1104: saving AGENT_TOKENS_FOR. Any change is the owner's; names that can never have their own token are refused
// at the save, and a name without an agent is reported.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

const settings = new Map<string, string>()
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (k: string) => settings.get(k) ?? '',
  getEffectiveSettingSource: (k: string) => ({ value: settings.get(k) ?? '', source: settings.has(k) ? 'override' : 'default' }),
  getSettingFallback: () => ({ value: '', source: 'default' }),
  getOverridesFileState: () => ({ state: 'readable' }),
  setOverride: (k: string, v: unknown) => { settings.set(k, String(v)); return { ok: true } },
  clearOverride: (k: string) => ({ ok: true, removed: settings.delete(k) }),
}))
vi.mock('../db.js', async (orig) => ({ ...(await orig<typeof import('../db.js')>()), logConfigChange: () => {} }))
vi.mock('../store-watcher.js', () => ({ setStoreWriteActor: () => {} }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['orsi', 'Tavoli'],
  readAgentRemoteHost: (n: string) => (n === 'Tavoli' ? 'masik-gep' : null),
}))

const { tryHandleSettings } = await import('../web/routes/settings.js')
const { MAIN_AGENT_ID } = await import('../config.js')
const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')

const KEY = 'AGENT_TOKENS_FOR'
let cookie = ''
async function call(method: 'POST' | 'DELETE', value: string | undefined, owner: boolean) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  const str = method === 'POST' ? JSON.stringify({ key: KEY, value }) : ''
  const req: any = { headers: owner ? { cookie } : {}, on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data' && str) cb(Buffer.from(str)); if (ev === 'end') cb() } }
  const url = new URL(`http://localhost/api/settings${method === 'DELETE' ? `/${KEY}` : ''}`)
  await tryHandleSettings({ req, res, path: url.pathname, method, url, auth: owner ? { kind: 'session', user: 'owner' } : { kind: 'token' } } as any)
  return out
}

beforeAll(() => { initDatabase(':memory:') })
beforeEach(() => {
  settings.clear()
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  cookie = `${SESSION_COOKIE_NAME}=${createSession({ userId: createDashboardUser('owner', 'x'.repeat(60)).id, username: 'owner' })}`
})

describe('POST and DELETE /api/settings for AGENT_TOKENS_FOR', () => {
  it('the shared token may neither add a name nor take one off', async () => {
    expect((await call('POST', 'orsi', false)).status).toBe(403)
    settings.set(KEY, 'orsi')
    expect((await call('POST', '', false)).status).toBe(403)
    expect((await call('DELETE', undefined, false)).status).toBe(403)
    expect(settings.get(KEY)).toBe('orsi')
  })
  it('the owner saves it, and a name without an agent comes back', async () => {
    expect((await call('POST', 'Orsi', true)).body).toMatchObject({ ok: true, unknownAgents: [] })
    expect((await call('POST', 'orsi, nincs ../x', true)).body.unknownAgents).toEqual(['nincs', '../x'])
    expect((await call('DELETE', undefined, true)).status).toBe(200)
  })
  it('the main agent, the heartbeat and a remote agent are refused; nothing is saved', async () => {
    for (const name of [MAIN_AGENT_ID, 'heartbeat', 'tavoli']) {
      const r = await call('POST', `orsi ${name}`, true)
      expect(r.status, name).toBe(400)
      expect(r.body.error, name).toContain(name)
    }
    expect(settings.has(KEY)).toBe(false)
  })
})
