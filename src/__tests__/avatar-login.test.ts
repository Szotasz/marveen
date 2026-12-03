// AVATARSROUTE1203 (Marveen 89305): the agents' and the owner's pictures need a login; only the main agent's picture
// stays public (favicon, apple-touch-icon, PWA manifest icon, loaded before a login). Measured through gateRequest:
// without a session the two gated pictures answer exactly like any other gated API (here GET /api/agents), with the
// dashboard's session cookie they pass, and the public picture passes either way.
import { describe, it, expect, beforeAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const { initDatabase, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { gateRequest, SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')

const TOKEN = 'main-dashboard-token-for-the-test-0123456789'
let cookie = ''

beforeAll(() => {
  initDatabase(':memory:')
  _clearSessionCacheForTest()
  const id = createDashboardUser('owner', 'x'.repeat(60)).id
  cookie = `${SESSION_COOKIE_NAME}=${createSession({ userId: id, username: 'owner' })}`
})

async function gate(path: string, headers: Record<string, string> = {}) {
  const req = Readable.from([]) as unknown as http.IncomingMessage
  req.headers = headers
  ;(req as any).method = 'GET'
  ;(req as any).url = path
  ;(req as any).socket = { remoteAddress: '127.0.0.1' }
  const out = { status: 0, headers: {} as Record<string, string>, body: '' }
  const res: any = {
    setHeader() {},
    writeHead(s: number, h: Record<string, string> = {}) { out.status = s; out.headers = h; return res },
    end(b?: string) { out.body = b ?? ''; return res },
  }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  const auth = await gateRequest(req, res, url, url.pathname, 'GET', { dashboardToken: TOKEN, mainAgentId: 'marveen' })
  return { passed: auth !== null, kind: auth?.kind ?? null, out }
}

describe('avatar routes behind the login (AVATARSROUTE1203)', () => {
  it('without a session the agent and the owner picture answer exactly like another gated API', async () => {
    const reference = await gate('/api/agents')
    expect(reference.passed).toBe(false)
    expect(reference.out.status).toBe(401)
    for (const p of ['/api/agents/zara/avatar', '/api/marveen/owner-avatar']) {
      const r = await gate(p)
      expect(r.passed, p).toBe(false)
      expect(r.out, p).toEqual(reference.out)
    }
  })

  it('with the dashboard session cookie both pictures pass (the page loads them as same-origin <img>)', async () => {
    for (const p of ['/api/agents/zara/avatar', '/api/marveen/owner-avatar']) {
      expect(await gate(p, { cookie }), p).toMatchObject({ passed: true, kind: 'session' })
    }
  })

  it('the main agent picture stays public, with and without a session', async () => {
    expect(await gate('/api/marveen/avatar')).toMatchObject({ passed: true, kind: 'none' })
    expect(await gate('/api/marveen/avatar', { cookie })).toMatchObject({ passed: true, kind: 'session' })
  })

  it('token mode (no session cookie): the agent card and the agent detail picture fall back to the initial', () => {
    const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../web/app.js'), 'utf-8')
    const fallback = ' onerror="this.replaceWith(document.createTextNode(this.alt.charAt(0).toUpperCase()))">'
    for (const start of [
      // AVATARTOKEN1203: the src comes from avatarSrcAttr (a blob: URL in token mode, avatar-token-mode.test.ts).
      '<img ${avatarSrcAttr(`/api/agents/${encodeURIComponent(agent.name)}/avatar${avatarBust()}`)} alt="${escapeHtml(label)}"',
      '<img ${avatarSrcAttr(`/api/agents/${encodeURIComponent(currentAgent.name)}/avatar`)} alt="${escapeHtml(detailLabel)}"',
    ]) {
      expect(app.split(start).length - 1).toBe(1)
      expect(app.includes(start + fallback)).toBe(true)
    }
  })
})
