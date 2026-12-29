// "Kulcs hozzáadása az ügynökömnek" (colleague-vault.ts, routes/colleague.ts /api/colleague/vault): a colleague puts a
// key into the vault for the one agent their board-access person names, write-only, and only that agent (and the main
// agent) may read it by default.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type http from 'node:http'

const H = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  return { store: mkdtempSync(join(tmpdir(), 'colleague-vault-')), vault: new Map<string, { label: string; value: string; createdAt: string; updatedAt: string }>(), tokensOn: true, main: 'm'.repeat(64), clock: 0 }
})
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), STORE_DIR: H.store, MAIN_AGENT_ID: 'marveen' }))
// An in-memory vault: the test checks what was written without a master key.
vi.mock('../web/vault.js', async (orig) => ({
  ...(await orig<typeof import('../web/vault.js')>()),
  listSecrets: () => [...H.vault.entries()].map(([id, e]) => ({ id, label: e.label, createdAt: e.createdAt, updatedAt: e.updatedAt })),
  setSecret: (id: string, label: string, value: string) => {
    const t = new Date(Date.UTC(2026, 0, 1, 0, 0, ++H.clock)).toISOString()
    H.vault.set(id, { label, value, createdAt: H.vault.get(id)?.createdAt ?? t, updatedAt: t })
  },
}))
vi.mock('../web/vault-bindings.js', async (orig) => ({ ...(await orig<typeof import('../web/vault-bindings.js')>()), syncSecret: () => ({ ok: true }) }))
vi.mock('../web/agent-tokens.js', async (orig) => {
  const o = await orig<typeof import('../web/agent-tokens.js')>()
  // The real loader over a temp agents dir, with a known main token: the route uses the auth gate's own rule.
  return {
    ...o,
    fleetAgentTokensEnabled: () => H.tokensOn,
    agentTokenPath: (a: string) => join(H.store, 'agents', a, '.dashboard-token'),
    loadAgentTokens: (base?: string, main?: string | null) => o.loadAgentTokens(base ?? join(H.store, 'agents'), main === undefined ? H.main : main),
  }
})
vi.mock('../web/agent-config.js', async (orig) => ({ ...(await orig<typeof import('../web/agent-config.js')>()), listAgentNames: () => ['gyula', 'pixelprof', 'roka'] }))

import { initDatabase } from '../db.js'
import { gateRequest, requiresAuth } from '../web/auth-gate.js'
import { boardGateDecision, readBoardAccess, normaliseBoardAccess } from '../web/board-access.js'
import { colleagueGateDecision } from '../web/colleague-gate.js'
import { COLLEAGUE_ACCOUNTS_PATH, createColleagueAccount } from '../web/colleague-accounts.js'
import { COLLEAGUE_COOKIE_NAME } from '../web/colleague-sessions.js'
import { tryHandleColleague, colleagueLoginThrottle } from '../web/routes/colleague.js'
import { tryHandleBoard } from '../web/routes/board.js'
import { _resetThrottleForTest } from '../web/login-throttle.js'
import { COLLEAGUE_VAULT_PATH, saveColleagueKey, listOwnKeys, ColleagueVaultError, colleagueSecretId, colleagueVaultReady, COLLEAGUE_KEYS_MAX } from '../web/colleague-vault.js'
import { symlinkSync } from 'node:fs'
import { VAULT_ACL_PATH, readVaultAcl, vaultReadRefused } from '../web/vault-acl.js'
import type { RouteContext } from '../web/routes/types.js'

const BOARD_FILE = join(H.store, 'board-access.json')
function writeTok(agent: string, value: string, base: string = join(H.store, 'agents')): string {
  const dir = join(base, agent)
  require('node:fs').mkdirSync(dir, { recursive: true })
  const p = join(dir, '.dashboard-token')
  writeFileSync(p, value)
  return p
}
const BOARD = {
  enabled: true,
  people: {
    burkus: { name: 'Burkus András', assignees: ['burkus'], role: 'self', vaultAgent: 'gyula' },
    peter: { name: 'Szabó Péter', assignees: ['peter'], role: 'self', vaultAgent: 'pixelprof' },
    noagent: { name: 'No Agent', assignees: ['noagent'], role: 'self' },
  },
  agents: {},
}
const writeBoard = (v: unknown): void => writeFileSync(BOARD_FILE, JSON.stringify(v))
const PW = 'correct horse battery'
const MAIN = 'm'.repeat(64)
const SECRET = 'test-value-THIS-IS-THE-SECRET-0123456789'

interface Resp { status: number; headers: Record<string, string>; body: any; raw: string }
function fakeRes(out: Resp): http.ServerResponse {
  const res = {
    writeHead(c: number, h?: Record<string, string>) { out.status = c; Object.assign(out.headers, h ?? {}); return res },
    setHeader(k: string, v: string) { out.headers[k] = v; return res },
    end(d?: unknown) { out.raw = String(d ?? ''); try { out.body = JSON.parse(out.raw) } catch { out.body = d } },
  } as unknown as http.ServerResponse
  return res
}
function fakeReq(headers: Record<string, string>, body?: unknown): http.IncomingMessage {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(req as unknown as { headers: Record<string, string> }).headers = headers
  ;(req as unknown as { socket: unknown }).socket = { remoteAddress: '192.0.2.10' }
  return req
}
async function http_(method: string, path: string, opts: { cookie?: string; bearer?: string; body?: unknown } = {}): Promise<Resp> {
  const out: Resp = { status: 0, headers: {}, body: undefined, raw: '' }
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`
  const req = fakeReq(headers, opts.body)
  const res = fakeRes(out)
  const url = new URL(`http://127.0.0.1${path}`)
  const auth = await gateRequest(req, res, url, url.pathname, method, { dashboardToken: MAIN, mainAgentId: 'main' })
  if (!auth) return out
  const c = colleagueGateDecision(auth, url.pathname, method)
  if (c) { out.status = c.status; out.body = c; return out }
  if (requiresAuth(url.pathname, method) && boardGateDecision(auth, url.pathname, () => readBoardAccess())) { out.status = 403; return out }
  const ctx: RouteContext = { req, res, path: url.pathname, method, url, auth: auth.kind === 'none' ? undefined : (auth as RouteContext['auth']) }
  if (await tryHandleColleague(ctx, '/nonexistent-webdir')) return out
  if (await tryHandleBoard(ctx)) return out
  out.status = 200
  out.body = { reached: 'some-other-handler', auth: auth.kind }
  return out
}
function cookieFrom(r: Resp): string {
  const m = new RegExp(`${COLLEAGUE_COOKIE_NAME}=([^;]*)`).exec(r.headers['Set-Cookie'] ?? '')
  return m ? `${COLLEAGUE_COOKIE_NAME}=${m[1]}` : ''
}
async function loginAs(username: string): Promise<string> {
  const r = await http_('POST', '/api/colleague/login', { body: { username, password: PW } })
  expect(r.status).toBe(200)
  return cookieFrom(r)
}

describe('board-access: people.<id>.vaultAgent', () => {
  it('keeps a valid agent name, drops anything else', () => {
    const cfg = normaliseBoardAccess({ enabled: true, people: {
      a: { vaultAgent: 'gyula' }, b: { vaultAgent: '../x' }, c: { vaultAgent: 42 }, d: {}, e: { vaultAgent: ' roka ' },
    } })
    expect(cfg.people.get('a')!.vaultAgent).toBe('gyula')
    expect(cfg.people.get('b')!.vaultAgent).toBeNull()
    expect(cfg.people.get('c')!.vaultAgent).toBeNull()
    expect(cfg.people.get('d')!.vaultAgent).toBeNull()
    expect(cfg.people.get('e')!.vaultAgent).toBe('roka')
  })
})

describe('saveColleagueKey (unit)', () => {
  const own = join(H.store, 'u-own.json')
  const acl = join(H.store, 'u-acl.json')
  let vault: Map<string, string>
  let times: Map<string, { createdAt: string; updatedAt: string }>
  let clock = 0
  /** The vault's own write: createdAt kept on a replace, updatedAt moves (vault.ts setSecret). Also the owner's edits. */
  const vset = (id: string, v: string) => {
    const t = new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString()
    times.set(id, { createdAt: times.get(id)?.createdAt ?? t, updatedAt: t })
    vault.set(id, v)
  }
  const vdel = (id: string) => { vault.delete(id); times.delete(id) }
  const deps = () => ({
    vaultEntries: () => new Map([...vault.keys()].map((id) => [id, times.get(id) ?? { createdAt: 't0', updatedAt: 't0' }] as [string, { createdAt: string; updatedAt: string }])),
    setSecret: (id: string, _l: string, v: string) => { vset(id, v) },
    agentExists: (a: string) => ['gyula', 'pixelprof'].includes(a), agentReady: () => true, mainAgent: 'marveen', ownershipPath: own, aclPath: acl,
  })
  beforeEach(() => { vault = new Map(); times = new Map(); rmSync(own, { force: true }); rmSync(acl, { force: true }) })

  it('Dani 6166015296 #1: the owner deletes the colleague key and saves their own under the same id: the colleague cannot overwrite it', () => {
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'OPENAI_KEY', value: 'colleague-1' }, deps()).created).toBe(true)
    vdel('gyula.OPENAI_KEY')                                   // 2. the owner deletes it ...
    vset('gyula.OPENAI_KEY', 'owner-secret')                   //    ... and saves their own under the same id
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'OPENAI_KEY', value: 'colleague-2' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'exists' }))   // 3. refused
    expect(vault.get('gyula.OPENAI_KEY')).toBe('owner-secret')
    expect(JSON.parse(readFileSync(own, 'utf-8'))).not.toHaveProperty(['gyula.OPENAI_KEY'])   // the stale row is gone
  })
  it('Dani #1: the owner EDITS the value of a key a colleague added: the colleague cannot replace it again', () => {
    saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'colleague-1' }, deps())
    vset('gyula.K', 'owner-edit')                              // updatedAt moves
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'colleague-2' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'exists' }))
    expect(vault.get('gyula.K')).toBe('owner-edit')
  })
  it('Dani #1: the colleague replaces their own key again and again while nobody else touched it', () => {
    saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'one-one-one' }, deps())
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'two-two-two' }, deps()).created).toBe(false)
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'three-three' }, deps()).created).toBe(false)
    expect(vault.get('gyula.K')).toBe('three-three')
  })
  it('Dani #1: the owner deleted the colleague key (nothing re-created): saving it again is a new key with readers', () => {
    saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'one-one-one' }, deps())
    vdel('gyula.K')
    writeFileSync(acl, JSON.stringify({}))
    const out = saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'two-two-two' }, deps())
    expect(out.created).toBe(true)
    expect(JSON.parse(readFileSync(acl, 'utf-8'))).toEqual({ 'gyula.K': ['gyula', 'marveen'] })
  })
  it('Dani #1: a row from before the vault times existed is never trusted for a replace', () => {
    vset('gyula.OLD', 'old-colleague-value')
    writeFileSync(own, JSON.stringify({ 'gyula.OLD': { username: 'burkus', person: 'burkus', agent: 'gyula', name: 'OLD', createdAt: 'x', updatedAt: 'x', length: 3 } }))
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'OLD', value: 'new-value' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'exists' }))
    expect(vault.get('gyula.OLD')).toBe('old-colleague-value')
  })
  it('Szotasz 6166077427 #1: an unwritable reader list stops the save BEFORE the vault write; the retry is a new key with readers', () => {
    const missingDir = join(H.store, 'no-such-dir', 'acl.json')
    rmSync(join(H.store, 'no-such-dir'), { recursive: true, force: true })
    expect(() => saveColleagueKey({ username: 'zara', person: 'zara', agent: 'gyula', name: 'OPENAI_KEY', value: 'zara-value' }, { ...deps(), aclPath: missingDir }))
      .toThrow()
    expect(vault.has('gyula.OPENAI_KEY')).toBe(false)                         // nothing saved without readers
    expect(existsSync(own) && JSON.parse(readFileSync(own, 'utf-8'))['gyula.OPENAI_KEY']).toBeFalsy()
    require('node:fs').mkdirSync(join(H.store, 'no-such-dir'), { recursive: true })
    const out = saveColleagueKey({ username: 'zara', person: 'zara', agent: 'gyula', name: 'OPENAI_KEY', value: 'zara-value' }, { ...deps(), aclPath: missingDir })
    expect(out.created).toBe(true)                                            // not a silent "replace"
    expect(JSON.parse(readFileSync(missingDir, 'utf-8'))).toEqual({ 'gyula.OPENAI_KEY': ['gyula', 'marveen'] })
    rmSync(join(H.store, 'no-such-dir'), { recursive: true, force: true })
  })
  it('Szotasz #1: the vault write fails after the reader list: the list entry is harmless and the retry finishes', () => {
    const failing = { ...deps(), setSecret: () => { throw new Error('vault down') } }
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'V', value: 'v-v-v' }, failing)).toThrow('vault down')
    expect(vault.has('gyula.V')).toBe(false)
    expect(JSON.parse(readFileSync(acl, 'utf-8'))).toEqual({ 'gyula.V': ['gyula', 'marveen'] })
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'V', value: 'v-v-v' }, deps()).created).toBe(true)
    expect(vault.get('gyula.V')).toBe('v-v-v')
  })
  it('Dani #2: at most COLLEAGUE_KEYS_MAX own keys; a replace of an existing one still works at the cap', () => {
    for (let i = 0; i < COLLEAGUE_KEYS_MAX; i++) saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K' + i, value: 'v-v-v' }, deps())
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'ONE_MORE', value: 'v-v-v' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'too-many' }))
    expect(vault.has('gyula.ONE_MORE')).toBe(false)
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K0', value: 'w-w-w' }, deps()).created).toBe(false)
    expect(saveColleagueKey({ username: 'other', person: 'o', agent: 'gyula', name: 'OTHER', value: 'v-v-v' }, deps()).created).toBe(true)   // per colleague
  })

  it('Szotasz delta review: the cap counts only keys still in the vault; keys the owner deleted free their slots', () => {
    for (let i = 0; i < COLLEAGUE_KEYS_MAX; i++) saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K' + i, value: 'v-v-v' }, deps())
    for (let i = 0; i < COLLEAGUE_KEYS_MAX; i++) vdel('gyula.K' + i)                  // 2. the owner deletes all of them
    expect(vault.size).toBe(0)
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'NEW', value: 'v-v-v' }, deps()).created).toBe(true)   // 3. a slot is free
    expect(vault.get('gyula.NEW')).toBe('v-v-v')
  })
  it('Szotasz delta review: one deleted key frees exactly one slot; the next new key is refused again', () => {
    for (let i = 0; i < COLLEAGUE_KEYS_MAX; i++) saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K' + i, value: 'v-v-v' }, deps())
    vdel('gyula.K7')
    expect(saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'FREED', value: 'v-v-v' }, deps()).created).toBe(true)
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'ONE_MORE', value: 'v-v-v' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'too-many' }))
    expect(vault.has('gyula.ONE_MORE')).toBe(false)
  })

  it('a new key: written, owned, readers [agent, main]; the value is nowhere but the vault', () => {
    writeFileSync(acl, JSON.stringify({ 'other-id': ['roka'] }))
    const out = saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'OPENAI_API_KEY', value: SECRET }, deps())
    expect(out.created).toBe(true)
    expect(out.key).toEqual(expect.objectContaining({ id: 'gyula.OPENAI_API_KEY', agent: 'gyula', length: SECRET.length }))
    expect(out.key).not.toHaveProperty('prefix')
    expect(readFileSync(own, 'utf-8')).not.toContain(SECRET.slice(0, 4))      // Revizor S2: no prefix stored
    expect(vault.get('gyula.OPENAI_API_KEY')).toBe(SECRET)
    expect(JSON.parse(readFileSync(acl, 'utf-8'))).toEqual({ 'other-id': ['roka'], 'gyula.OPENAI_API_KEY': ['gyula', 'marveen'] })
    expect(readFileSync(own, 'utf-8')).not.toContain(SECRET.slice(4))
    expect(JSON.stringify(out)).not.toContain(SECRET.slice(4))
  })
  it('Revizor S1: refused while the agent has no own token (per-agent tokens off), nothing written', () => {
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'v-v-v' }, { ...deps(), agentReady: () => false }))
      .toThrow(expect.objectContaining({ status: 409, code: 'agent-tokens-off' }))
    expect(vault.size).toBe(0)
    expect(existsSync(own)).toBe(false)
  })
  it('colleagueVaultReady uses the token loader\'s rule (Revizor 6693 a): only a token the auth gate accepts is ready', async () => {
    const real = await vi.importActual<typeof import('../web/agent-tokens.js')>('../web/agent-tokens.js')
    const base = join(H.store, 'ready')
    rmSync(base, { recursive: true, force: true })
    const main = 'm'.repeat(64)
    const mainFile = join(H.store, 'ready-main-token')
    writeFileSync(mainFile, main)
    writeTok('gyula', 'g'.repeat(64), base)                          // valid, own
    const lnDir = join(base, 'linked'); require('node:fs').mkdirSync(lnDir, { recursive: true })
    symlinkSync(join(base, 'gyula', '.dashboard-token'), join(lnDir, '.dashboard-token'))  // symlink
    writeTok('copied', main, base)                                   // a copy of the main token
    const hlDir = join(base, 'hardlink'); require('node:fs').mkdirSync(hlDir, { recursive: true })
    require('node:fs').linkSync(mainFile, join(hlDir, '.dashboard-token'))  // a hard link to the main token
    writeTok('short', 'x'.repeat(8), base)                           // malformed (too short)
    writeTok('empty', '', base)                                      // empty
    writeTok('twin-a', 't'.repeat(64), base)                         // the same value in two agents:
    writeTok('twin-b', 't'.repeat(64), base)                         //   another agent's token, neither is ready
    const deps = (on: boolean) => ({ agentTokensOn: () => on, agentTokens: () => real.loadAgentTokens(base, main) })
    expect(colleagueVaultReady('gyula', deps(true))).toBe(true)
    expect(colleagueVaultReady('gyula', deps(false))).toBe(false)
    for (const a of ['linked', 'copied', 'hardlink', 'short', 'empty', 'twin-a', 'twin-b', 'nofile']) {
      expect(colleagueVaultReady(a, deps(true)), a).toBe(false)
    }
    expect(colleagueVaultReady(null, deps(true))).toBe(false)
    // Dani 6166015296 #3: own-token reads in 'audit' mode would let any agent read a colleague key: not ready
    expect(colleagueVaultReady('gyula', { ...deps(true), agentVaultMode: () => 'audit' })).toBe(false)
    expect(colleagueVaultReady('gyula', { ...deps(true), agentVaultMode: () => 'enforce' })).toBe(true)
  })
  it('replacing an own key keeps the reader list the owner changed since', () => {
    saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'one-one-one' }, deps())
    writeFileSync(acl, JSON.stringify({ 'gyula.K': ['gyula'] }))                   // the owner removed marveen
    const out = saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'two-two-two' }, deps())
    expect(out.created).toBe(false)
    expect(vault.get('gyula.K')).toBe('two-two-two')
    expect(JSON.parse(readFileSync(acl, 'utf-8'))).toEqual({ 'gyula.K': ['gyula'] })
  })
  it('another colleague cannot overwrite it; the owner\'s own vault entry is never overwritten', () => {
    saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'mine-mine' }, deps())
    expect(() => saveColleagueKey({ username: 'mallory', person: 'x', agent: 'gyula', name: 'K', value: 'evil' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'not-yours' }))
    expect(vault.get('gyula.K')).toBe('mine-mine')
    vault.set('gyula.OWNER', 'owner-secret')
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'OWNER', value: 'x-x-x' }, deps()))
      .toThrow(expect.objectContaining({ status: 409, code: 'exists' }))
    expect(vault.get('gyula.OWNER')).toBe('owner-secret')
  })
  it('refuses: no agent, unknown agent, bad name, empty, too long, an id no agent could read', () => {
    const base = { username: 'burkus', person: 'burkus', agent: 'gyula' as string | null, name: 'K', value: 'v-v-v' }
    expect(() => saveColleagueKey({ ...base, agent: null }, deps())).toThrow(expect.objectContaining({ status: 403, code: 'no-agent' }))
    expect(() => saveColleagueKey({ ...base, agent: 'nobody' }, deps())).toThrow(expect.objectContaining({ status: 409, code: 'agent-missing' }))
    for (const name of ['', '../x', 'a/b', '-x', 'x'.repeat(65), 42]) {
      expect(() => saveColleagueKey({ ...base, name }, deps()), String(name)).toThrow(expect.objectContaining({ code: 'bad-name' }))
    }
    expect(() => saveColleagueKey({ ...base, value: '   ' }, deps())).toThrow(expect.objectContaining({ code: 'empty-value' }))
    expect(() => saveColleagueKey({ ...base, value: 'x'.repeat(8193) }, deps())).toThrow(expect.objectContaining({ code: 'too-long' }))
    expect(vault.size).toBe(0)
  })
  it('a broken ACL or ownership file refuses the write and is not overwritten', () => {
    writeFileSync(acl, '{ broken')
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'v-v-v' }, deps()))
      .toThrow(expect.objectContaining({ status: 503, code: 'acl-unreadable' }))
    expect(readFileSync(acl, 'utf-8')).toBe('{ broken')
    rmSync(acl)
    writeFileSync(own, '[1,2]')
    expect(() => saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'K', value: 'v-v-v' }, deps()))
      .toThrow(expect.objectContaining({ status: 503, code: 'ownership-unreadable' }))
    expect(vault.size).toBe(0)
    expect(existsSync(acl)).toBe(false)
  })
  it('listOwnKeys shows only the caller\'s keys', () => {
    saveColleagueKey({ username: 'burkus', person: 'burkus', agent: 'gyula', name: 'A', value: 'a-a-a' }, deps())
    saveColleagueKey({ username: 'peter', person: 'peter', agent: 'pixelprof', name: 'B', value: 'b-b-b' }, deps())
    expect(listOwnKeys('burkus', own).map((k) => k.id)).toEqual(['gyula.A'])
    expect(listOwnKeys('peter', own).map((k) => k.id)).toEqual(['pixelprof.B'])
    expect(listOwnKeys('nobody', own)).toEqual([])
  })
})

describe('/api/colleague/vault (routes, through the gates)', () => {
  beforeAll(async () => {
    initDatabase(':memory:')
    writeBoard(BOARD)
    rmSync(COLLEAGUE_ACCOUNTS_PATH, { force: true })
    const exists = (pid: string) => readBoardAccess().people.has(pid)
    await createColleagueAccount({ username: 'burkus', person: 'burkus', password: PW }, exists)
    await createColleagueAccount({ username: 'peter', person: 'peter', password: PW }, exists)
    await createColleagueAccount({ username: 'noagent', person: 'noagent', password: PW }, exists)
  }, 30_000)
  beforeEach(() => {
    writeBoard(BOARD)
    H.tokensOn = true
    writeTok('gyula', 'g'.repeat(64))
    writeTok('pixelprof', 'p'.repeat(64))
    colleagueLoginThrottle.reset()
    _resetThrottleForTest()
    H.vault.clear()
    rmSync(COLLEAGUE_VAULT_PATH, { force: true })
    rmSync(VAULT_ACL_PATH, { force: true })
  })

  it('/me names the vault agent; a person without one gets null', async () => {
    const me = await http_('GET', '/api/colleague/me', { cookie: await loginAs('burkus') })
    expect(me.body.vault_agent).toBe('gyula')
    expect(me.body.vault_enabled).toBe(true)
    const none = await http_('GET', '/api/colleague/me', { cookie: await loginAs('noagent') })
    expect(none.body.vault_agent).toBeNull()
  })

  it('end to end: the colleague saves, its agent may read, another agent may not, the value never comes back', async () => {
    const ck = await loginAs('burkus')
    const r = await http_('POST', '/api/colleague/vault', { cookie: ck, body: { name: 'OPENAI_API_KEY', value: SECRET } })
    expect(r.status).toBe(201)
    expect(r.raw).not.toContain(SECRET.slice(4))
    expect(H.vault.get('gyula.OPENAI_API_KEY')?.value).toBe(SECRET)
    const id = colleagueSecretId('gyula', 'OPENAI_API_KEY')
    const acl = readVaultAcl()
    expect(acl[id]).toEqual(['gyula', 'marveen'])
    // The read rule (VAULT_ACL_MODE=enforce for a claimed agent; an agent's own token is always held to the list).
    expect(vaultReadRefused(id, { kind: 'token', tokenAgent: 'gyula' } as never, acl, 'enforce', 'enforce')).toBe(false)
    expect(vaultReadRefused(id, { kind: 'token', tokenAgent: 'pixelprof' } as never, acl, 'enforce', 'enforce')).toBe(true)
    expect(vaultReadRefused(id, { kind: 'token', agent: 'gyula' } as never, acl, 'enforce', 'enforce')).toBe(false)
    expect(vaultReadRefused(id, { kind: 'token', agent: 'roka' } as never, acl, 'enforce', 'enforce')).toBe(true)
    expect(vaultReadRefused(id, { kind: 'token', agent: 'marveen' } as never, acl, 'enforce', 'enforce')).toBe(false)
    const list = await http_('GET', '/api/colleague/vault', { cookie: ck })
    expect(list.status).toBe(200)
    expect(list.body.keys.map((k: { id: string }) => k.id)).toEqual([id])
    expect(list.raw).not.toContain(SECRET.slice(4))
  })

  it('a colleague sees neither another colleague\'s keys nor any vault value; the vault API stays closed', async () => {
    await http_('POST', '/api/colleague/vault', { cookie: await loginAs('burkus'), body: { name: 'A', value: 'aaaa-aaaa' } })
    const ck = await loginAs('peter')
    const list = await http_('GET', '/api/colleague/vault', { cookie: ck })
    expect(list.body).toEqual({ agent: 'pixelprof', enabled: true, keys: [] })
    for (const [m, p] of [['GET', '/api/vault'], ['GET', '/api/vault/gyula.A'], ['POST', '/api/vault'], ['GET', '/api/vault/resolve']] as const) {
      expect((await http_(m, p, { cookie: ck })).status, `${m} ${p}`).toBe(403)
    }
    // Peter's agent is pixelprof: the same name lands on pixelprof.A, never on gyula.A.
    const r = await http_('POST', '/api/colleague/vault', { cookie: ck, body: { name: 'A', value: 'pppp-pppp' } })
    expect(r.status).toBe(201)
    expect(r.body.key.id).toBe('pixelprof.A')
    expect(H.vault.get('gyula.A')?.value).toBe('aaaa-aaaa')
  })

  it('without a session, with the owner token, or for a person with no agent: refused', async () => {
    expect((await http_('POST', '/api/colleague/vault', { body: { name: 'K', value: 'v' } })).status).toBeGreaterThanOrEqual(401)
    expect((await http_('POST', '/api/colleague/vault', { bearer: MAIN, body: { name: 'K', value: 'v' } })).status).toBe(403)
    const r = await http_('POST', '/api/colleague/vault', { cookie: await loginAs('noagent'), body: { name: 'K', value: 'v-v-v' } })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('no-agent')
    expect(H.vault.size).toBe(0)
  })

  it('the existing colleague surface is unchanged (board still works, other APIs still 403)', async () => {
    const ck = await loginAs('burkus')
    expect((await http_('GET', '/api/board/cards', { cookie: ck })).status).toBe(200)
    expect((await http_('GET', '/api/agents', { cookie: ck })).status).toBe(403)
    expect((await http_('GET', '/api/colleague/me', { cookie: ck })).body).toMatchObject({ username: 'burkus', board_available: true })
  })

  it('Revizor 6693 c: the scoped board switched off closes the vault path too', async () => {
    const ck = await loginAs('burkus')
    writeBoard({ ...BOARD, enabled: false })
    expect((await http_('GET', '/api/colleague/me', { cookie: ck })).body).toMatchObject({ vault_agent: null, vault_enabled: false })
    expect((await http_('GET', '/api/colleague/vault', { cookie: ck })).body).toMatchObject({ agent: null, enabled: false, keys: [] })
    const r = await http_('POST', '/api/colleague/vault', { cookie: ck, body: { name: 'K', value: 'v-v-v-v' } })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('no-agent')
    expect(H.vault.size).toBe(0)
  })

  it('Revizor S1: with per-agent tokens off (or no own token) the page says so and the POST is 409', async () => {
    H.tokensOn = false
    const ck = await loginAs('burkus')
    expect((await http_('GET', '/api/colleague/me', { cookie: ck })).body).toMatchObject({ vault_agent: 'gyula', vault_enabled: false })
    const r = await http_('POST', '/api/colleague/vault', { cookie: ck, body: { name: 'K', value: 'v-v-v-v' } })
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('agent-tokens-off')
    expect(H.vault.size).toBe(0)
    H.tokensOn = true
    rmSync(join(H.store, 'agents', 'gyula', '.dashboard-token'))
    expect((await http_('GET', '/api/colleague/me', { cookie: ck })).body.vault_enabled).toBe(false)
    expect((await http_('POST', '/api/colleague/vault', { cookie: ck, body: { name: 'K', value: 'v-v-v-v' } })).status).toBe(409)
  })

  it('ColleagueVaultError carries status and code', () => {
    const e = new ColleagueVaultError(409, 'exists', 'x')
    expect([e.status, e.code]).toEqual([409, 'exists'])
  })
})
