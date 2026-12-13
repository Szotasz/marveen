// AGENTEFFORT1211: the dashboard's ultracode toggle on the real route (PUT /api/agents/:name/ultracode) and the state it
// shows (GET /api/agents/:name/effort -> ultracodeState). Pins: the owner gate (the owner session, or the shared token
// WITH the owner's session cookie; never the bare token, never a sub-agent's token), on with a duration, keep, off, an
// unknown agent (404), a bad body or duration (400), a CLI refusal (409), and that it runs the chat command's own path
// (agent-ultracode.ts on liveUltracodeDeps): a busy session's request is applied by the same sweep.
//
// Sandbox: PROJECT_ROOT and STORE_DIR are a temp dir (the checkout is never written); liveUltracodeDeps is replaced by a
// fake session (no tmux, no notification leaves the test); the database is in memory.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sandbox = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as typeof import('node:os')
  const realRoot = path.resolve(__dirname, '..', '..')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ultracode-route-'))
  for (const d of ['templates', 'scripts', 'src']) fs.symlinkSync(path.join(realRoot, d), path.join(root, d))
  fs.mkdirSync(path.join(root, 'agents'))
  fs.mkdirSync(path.join(root, 'store'))
  // The fake session the route's liveUltracodeDeps drives: what the CLI answers, whether it is busy, what was typed.
  const session = { running: true, busy: null as string | null, answer: 'ok' as 'ok' | 'refuse', pane: '❯ ', since: 1 }
  const box = { now: 1_000_000_000_000, sent: [] as string[], notes: [] as string[], session }
  return { root, box }
})
vi.mock('../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config.js')>()
  return { ...actual, PROJECT_ROOT: sandbox.root, STORE_DIR: join(sandbox.root, 'store') }
})
vi.mock('../web/agent-model-commands.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-model-commands.js')>()
  const { box } = sandbox
  const s = box.session
  const fake: import('../web/agent-ultracode.js').UltracodeDeps = {
    now: () => box.now,
    file: join(sandbox.root, 'store', 'agent-ultracode.json'),
    runState: () => (s.running ? 'running' : 'stopped'),
    sessionId: () => `pane-${s.since}`,
    exists: () => true,
    quiet: () => (s.busy ? { quiet: false, reason: s.busy } : { quiet: true }),
    send: async (_agent, cmd) => {
      box.sent.push(cmd)
      if (cmd.endsWith(' on')) {
        s.pane += s.answer === 'ok'
          ? '\n  ⎿  Ultracode on (this session only): dynamic workflows on every task. Effort stays high.\n'
          : '\n  ⎿  Ultracode needs dynamic workflows turned on (see /config). Options: low, medium\n'
      } else s.pane += '\n  ⎿  Ultracode off. Effort stays high.\n'
    },
    pane: () => s.pane,
    sleep: async () => {},
    notify: async (t) => { box.notes.push(t); return true },
    humanBusy: (r) => `foglalt (${r})`,
    scheduleExpiry: () => {},
    scheduledTasksFor: () => [],
  }
  return { ...actual, liveUltracodeDeps: fake }
})

const { initDatabase, getDb, createDashboardUser } = await import('../db.js')
const { createSession, _clearSessionCacheForTest } = await import('../web/auth-sessions.js')
const { SESSION_COOKIE_NAME } = await import('../web/auth-gate.js')
const { tryHandleAgents } = await import('../web/routes/agents.js')
const { liveUltracodeDeps } = await import('../web/agent-model-commands.js')
const { readUltracodeState, sweepUltracode, _resetUltracodeForTest } = await import('../web/agent-ultracode.js')

const AGENT = 'uc-route-agent'
const { box } = sandbox
const FILE = liveUltracodeDeps.file

type Auth = { kind: 'token' | 'session'; tokenAgent?: string } | undefined
async function hit(method: string, path: string, auth: Auth, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Readable.from(raw) as unknown as http.IncomingMessage
  req.headers = headers
  ;(req as unknown as { url: string }).url = path
  ;(req as unknown as { method: string }).method = method
  const out: { status: number; body: any } = { status: 0, body: null } // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  const url = new URL(`http://127.0.0.1:3420${path}`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect(await tryHandleAgents({ req, res, path: url.pathname, method, url, auth } as any, join(sandbox.root, 'web'))).toBe(true)
  return { status: out.status || 200, body: out.body }
}

let ownerId = 0
const ownerCookie = () => ({ cookie: `${SESSION_COOKIE_NAME}=${createSession({ userId: ownerId, username: 'owner' })}` })
const SESSION: Auth = { kind: 'session' }
const TOKEN: Auth = { kind: 'token' }
const SUBAGENT: Auth = { kind: 'token', tokenAgent: 'samu' }
const put = (body: unknown, auth: Auth = SESSION, headers: Record<string, string> = {}, agent = AGENT) =>
  hit('PUT', `/api/agents/${agent}/ultracode`, auth, body, headers)
const entry = () => readUltracodeState(FILE).state[AGENT]
const refusedByOwnerGate = (r: { status: number; body: any }) => r.status === 403 && r.body?.code === 'owner_session_required' // eslint-disable-line @typescript-eslint/no-explicit-any

beforeAll(() => {
  initDatabase(':memory:')
  mkdirSync(join(sandbox.root, 'agents', AGENT), { recursive: true })
  writeFileSync(join(sandbox.root, 'agents', AGENT, 'agent-config.json'), '{}')
})
beforeEach(() => {
  getDb().exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
  ownerId = createDashboardUser('owner', 'x'.repeat(60)).id
  rmSync(FILE, { force: true })
  _resetUltracodeForTest()
  box.sent.length = 0
  box.notes.length = 0
  Object.assign(box.session, { running: true, busy: null, answer: 'ok', pane: '❯ ', since: 1 })
})
afterAll(() => rmSync(sandbox.root, { recursive: true, force: true }))

describe('PUT /api/agents/:name/ultracode: the owner gate', () => {
  for (const [lane, auth, headers] of [
    ['bare shared token', TOKEN, () => ({})],
    ['sub-agent token + owner cookie', SUBAGENT, ownerCookie],
  ] as const) {
    it(`${lane}: 403, nothing written, nothing typed`, async () => {
      for (const body of [{ on: true, duration: '2h' }, { on: false }]) {
        const r = await put(body, auth, headers())
        expect(refusedByOwnerGate(r)).toBe(true)
      }
      expect(existsSync(FILE)).toBe(false)
      expect(box.sent).toEqual([])
    })
  }

  it('the owner session and the token with the owner cookie pass', async () => {
    expect((await put({ on: true, duration: '1h' }, SESSION)).status).toBe(200)
    expect((await put({ on: false }, TOKEN, ownerCookie())).status).toBe(200)
  })

  it('an unknown agent is 404 for the owner; the bare token is refused before the lookup (no probing names); nothing written', async () => {
    expect((await put({ on: true }, SESSION, {}, 'no-such-agent')).status).toBe(404)
    expect(refusedByOwnerGate(await put({ on: true }, TOKEN, {}, 'no-such-agent'))).toBe(true)
    // the effort PUT too
    expect((await hit('PUT', '/api/agents/no-such-agent/effort', SESSION, { level: 'high' })).status).toBe(404)
    expect(refusedByOwnerGate(await hit('PUT', '/api/agents/no-such-agent/effort', TOKEN, { level: 'high' }))).toBe(true)
    expect(existsSync(FILE)).toBe(false)
  })
})

describe('PUT /api/agents/:name/ultracode: what it does (the chat command path)', () => {
  it('on with a duration: typed into the quiet session, window from the duration, shown by GET /effort', async () => {
    const r = await put({ on: true, duration: '30m' })
    expect(r).toMatchObject({ status: 200, body: { ok: true, kind: 'applied', ultracode: { on: true, until: box.now + 30 * 60_000, applied: true, offPending: false } } })
    expect(r.body.text).toMatch(/Ultracode bekapcsolva: uc-route-agent/)
    expect(box.sent).toEqual(['/effort ultracode on'])
    expect(entry()).toMatchObject({ on: true, until: box.now + 30 * 60_000, applied_at: box.now })
    const g = await hit('GET', `/api/agents/${AGENT}/effort`, TOKEN)
    expect(g.status).toBe(200)
    expect(g.body.ultracodeState).toEqual({ on: true, until: box.now + 30 * 60_000, applied: true, offPending: false })
    expect(g.body.ultracode).toMatch(/^be, /)
  })

  it('on without a duration: the 2 hour default; keep: no end', async () => {
    expect((await put({ on: true })).body.ultracode.until).toBe(box.now + 120 * 60_000)
    const k = await put({ on: true, duration: 'keep' })
    expect(k).toMatchObject({ status: 200, body: { kind: 'kept', ultracode: { on: true, until: null } } })
    expect(entry().until).toBeNull()
    expect(box.sent).toEqual(['/effort ultracode on']) // the second on found it already typed in this session
  })

  it('off: typed, the entry is gone, GET shows it off', async () => {
    await put({ on: true, duration: '4h' })
    const r = await put({ on: false })
    expect(r).toMatchObject({ status: 200, body: { ok: true, kind: 'applied', ultracode: null } })
    expect(box.sent).toEqual(['/effort ultracode on', '/effort ultracode off'])
    expect(entry()).toBeUndefined()
    expect((await hit('GET', `/api/agents/${AGENT}/effort`, TOKEN)).body.ultracodeState).toBeNull()
  })

  it('a busy session: saved, not typed; the main sweep (same state file, same deps) applies it and tells the owner', async () => {
    box.session.busy = 'pane-busy'
    const r = await put({ on: true, duration: '8h' })
    expect(r).toMatchObject({ status: 200, body: { kind: 'busy', ultracode: { on: true, applied: false } } })
    expect(box.sent).toEqual([])
    box.session.busy = null
    await sweepUltracode(box.now, liveUltracodeDeps)
    expect(box.sent).toEqual(['/effort ultracode on'])
    expect(box.notes).toEqual([expect.stringMatching(/^Ultracode bekapcsolva: uc-route-agent/)])
    expect(entry().applied_at).toBe(box.now)
  })

  it('the CLI refuses (dynamic workflows off): 409 with its words, nothing stays on', async () => {
    box.session.answer = 'refuse'
    const r = await put({ on: true })
    expect(r).toMatchObject({ status: 409, body: { kind: 'refused', why: expect.stringMatching(/Ultracode needs dynamic workflows turned on/), ultracode: null } })
    expect(entry()).toBeUndefined()
  })

  // The #3480 review blocker: the route only checks that the agent's directory exists, and readUltracodeState drops a
  // name outside AGENT_NAME_RE, so an on for such a name was typed but could never be read back: the sweep never saw its
  // end and the session stayed in ultracode. Now refused (on and off alike) before anything is written or typed.
  it('a name outside the agent-name rule (its directory exists): on and off are refused, nothing written, nothing typed', async () => {
    for (const bad of ['_uc-bad', 'u'.repeat(51)]) {
      mkdirSync(join(sandbox.root, 'agents', bad), { recursive: true })
      const on = await put({ on: true, duration: '30m' }, SESSION, {}, bad)
      expect(on, bad).toMatchObject({ status: 409, body: { kind: 'invalid-name', ultracode: null } })
      expect(on.body.error).toMatch(/^Nem kapcsoltam be: .*ügynöknév-szabálynak/)
      const off = await put({ on: false }, SESSION, {}, bad)
      expect(off, bad).toMatchObject({ status: 409, body: { kind: 'invalid-name' } })
      expect(off.body.error).toMatch(/^Nem kapcsoltam ki: /)
      // nothing for a later sweep to pick up either
      await sweepUltracode(box.now + 24 * 3600_000, liveUltracodeDeps)
    }
    expect(box.sent).toEqual([])
    expect(box.notes).toEqual([])
    expect(existsSync(FILE)).toBe(false)
  })

  it('400 for a bad body or duration; nothing written, nothing typed', async () => {
    for (const body of [
      { on: true, duration: 'soon' }, { on: true, duration: '0' }, { on: true, duration: '9999h' }, { on: true, duration: 30 },
      { on: false, duration: '2h' }, { duration: '2h' }, { on: 'yes' }, { on: true, extra: 1 }, [], 'x',
    ]) {
      const r = await put(body)
      expect(r.status, JSON.stringify(body)).toBe(400)
    }
    expect((await hit('PUT', `/api/agents/${AGENT}/ultracode`, SESSION, '{not json')).status).toBe(400)
    expect(existsSync(FILE)).toBe(false)
    expect(box.sent).toEqual([])
  })
})
