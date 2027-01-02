// A federation peer's base URL is the address alone: the three save paths refuse anything more, and an address saved
// earlier is used without the rest. With a user name or a password in it the peer also waits for its token again.
// All values are made up; no request leaves, fetch is a stub.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import type { RouteContext } from '../web/routes/types.js'

const ROOT = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const os = require('node:os') as typeof import('node:os')
  const path = require('node:path') as typeof import('node:path')
  return fs.mkdtempSync(path.join(os.tmpdir(), 'peer-address-'))
})
vi.mock('../config.js', async (orig) => ({
  ...await orig<typeof import('../config.js')>(),
  PROJECT_ROOT: ROOT,
  STORE_DIR: `${ROOT}/store`,
}))

const C = await import('../web/federation/config.js')
const { pollPeerManifests, resetFederationPollerCache } = await import('../web/federation/poller.js')
const { sendFederatedMessage, _resetBackoffForTest } = await import('../web/federation/bridge.js')
const { ensureFederationClaudeMdSection, FEDERATION_BLOCK_BEGIN, FEDERATION_BLOCK_END } = await import('../web/federation/onboarding.js')
const { tryHandleFederation } = await import('../web/routes/federation.js')
const { initDatabase } = await import('../db.js')
const { logger } = await import('../logger.js')

const STORE = join(ROOT, 'store')
const FILE = join(STORE, 'federation.json')
const CLAUDE_MD = join(ROOT, 'CLAUDE.md')
const REPO = process.cwd()
const OUT = 'o'.repeat(64)
const SECRET = /fakeuser|fakepass|fakekey|fakefrag/

const peer = (id: string, baseUrl: unknown) => ({ id, baseUrl, outboundToken: OUT, inboundToken: id.padEnd(40, 'i') })
const doc = (...peers: unknown[]) => ({ enabled: true, systemId: 'mine', peers })
const saved = () => JSON.parse(readFileSync(FILE, 'utf-8')) as { enabled: boolean; peers: Array<Record<string, unknown>> }
const store = (d: unknown) => { writeFileSync(FILE, JSON.stringify(d)); C.reloadFederationForTest() }
const loaded = (baseUrl: string) => { store(doc(peer('other', baseUrl))); return C.getFederationConfig().peers[0] }

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const req = new EventEmitter() as any
  req.headers = {}
  req.destroy = () => {}
  const out = { status: 200, text: '' }
  const res = { writeHead(code: number) { out.status = code; return res }, end(d?: unknown) { out.text = String(d ?? '') }, setHeader() {} } as any
  process.nextTick(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end') })
  const ctx = { req, res, path, method, url: new URL(`http://localhost${path}`), fedPeer: null, auth: { kind: 'session', user: 'owner' } } as unknown as RouteContext
  expect(await tryHandleFederation(ctx)).toBe(true)
  return { ...out, json: JSON.parse(out.text || '{}') }
}

/** Polls the peer and sends it one message; returns the addresses asked for and every text either of them produced. */
async function talk(): Promise<{ urls: string[]; tokens: unknown[]; kinds: string[]; texts: string }> {
  const urls: string[] = []
  const tokens: unknown[] = []
  const fetchStub = (async (url: string, init: RequestInit) => {
    urls.push(url)
    tokens.push((init.headers as Record<string, string>).Authorization)
    throw new Error(`cannot reach ${url}`)
  }) as unknown as typeof fetch
  const status = await pollPeerManifests(1, fetchStub)
  const sent = await sendFederatedMessage({ id: 1, from_agent: 'a', to_agent: 'other/b', content: 'x' }, 1, fetchStub)
  return { urls, tokens, kinds: [status[0]?.state ?? '', sent.kind], texts: JSON.stringify([status, sent]) }
}

initDatabase(':memory:')
beforeEach(() => {
  rmSync(STORE, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  rmSync(CLAUDE_MD, { force: true })
  C._setFederationStoreDirForTest(STORE)
  _resetBackoffForTest()
  resetFederationPollerCache()
})
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

// What was saved, and the address alone.
const LOGIN: Array<[string, string, string]> = [
  ['a user name', 'https://fakeuser@peer.example', 'https://peer.example'],
  ['a password', 'https://:fakepass@peer.example/sub', 'https://peer.example/sub'],
  ['both', 'https://fakeuser:fakepass@peer.example:8443', 'https://peer.example:8443'],
  ['both, and a query', 'https://fakeuser:fakepass@peer.example/?key=fakekey', 'https://peer.example'],
]
const EXTRA: Array<[string, string, string]> = [
  ['a query', 'https://peer.example/sub?key=fakekey', 'https://peer.example/sub'],
  ['an empty query', 'https://peer.example/sub/?', 'https://peer.example/sub'],
  ['a fragment', 'https://peer.example#fakefrag', 'https://peer.example'],
  ['an empty fragment', 'https://peer.example/#', 'https://peer.example'],
]
// Saved, and what was used before this rule too.
const PLAIN: Array<[string, string]> = [
  ['https://peer.example', 'https://peer.example'],
  ['https://peer.example/', 'https://peer.example'],
  ['https://peer.example//', 'https://peer.example'],
  ['https://PEER.example:443/sub/', 'https://PEER.example:443/sub'],
  ['https://peer.example/team@home', 'https://peer.example/team@home'],
  ['http://127.0.0.1:3432', 'http://127.0.0.1:3432'],
  ['http://localhost:3432/', 'http://localhost:3432'],
]

describe('saving a peer address', () => {
  const refused: Array<[string, unknown]> = [
    ...[...LOGIN, ...EXTRA].map(([name, url]): [string, unknown] => [name, url]),
    ['a line break', 'https://peer.example/fakekey\nfakeuser'],
    ['a space', 'https://peer.example/fakekey fakeuser'],
    ['plain http to another machine', 'http://peer.example'],
    ['no address', 'peer.example'],
    ['no text', 42],
  ]

  it.each(refused)('POST, PATCH and PUT refuse %s, without repeating it, and change nothing', async (_name, baseUrl) => {
    store(doc(peer('other', 'https://peer.example')))
    const before = readFileSync(FILE, 'utf-8')
    for (const r of [
      await call('POST', '/api/federation/peers', { id: 'fresh', baseUrl }),
      await call('PATCH', '/api/federation/peers/other', { baseUrl }),
      await call('PUT', '/api/federation/peers', doc(peer('other', baseUrl))),
    ]) {
      expect(r.status).toBe(400)
      expect(r.text).not.toMatch(SECRET)
    }
    expect(readFileSync(FILE, 'utf-8')).toBe(before)
  })

  it.each(PLAIN)('all three take %s, and keep it as it is', async (baseUrl, used) => {
    store(doc())
    expect((await call('POST', '/api/federation/peers', { id: 'other', baseUrl })).status).toBe(201)
    expect(saved().peers[0].baseUrl).toBe(used)
    expect((await call('PATCH', '/api/federation/peers/other', { baseUrl })).status).toBe(200)
    expect(saved().peers[0].baseUrl).toBe(used)
    expect((await call('PUT', '/api/federation/peers', doc(peer('other', baseUrl)))).status).toBe(200)
    expect(saved().peers[0].baseUrl).toBe(used)
  })

  it('a PUT that switches off still switches off, whatever address it carries, and keeps the saved peers', async () => {
    store(doc(peer('other', 'https://peer.example')))
    const r = await call('PUT', '/api/federation/peers', { ...doc(peer('other', LOGIN[2][1])), enabled: false })
    expect(r.status).toBe(200)
    expect(r.json.enabled).toBe(false)
    expect(saved()).toMatchObject({ enabled: false, peers: [{ id: 'other', baseUrl: 'https://peer.example', outboundToken: OUT }] })
  })
})

describe('an address saved earlier', () => {
  it.each(LOGIN)('%s: the address alone is used, and nothing is sent until the token is entered again', async (_name, baseUrl, used) => {
    expect(loaded(baseUrl)).toMatchObject({ baseUrl: used, outboundToken: '', addressIssue: 'login' })
    const t = await talk()
    expect(t.urls).toEqual([])
    expect(t.kinds).toEqual(['unpaired', 'failed'])
    expect(t.texts).not.toMatch(SECRET)
  })

  it.each(EXTRA)('%s: the address alone is used, with the token it had', async (_name, baseUrl, used) => {
    expect(loaded(baseUrl)).toMatchObject({ baseUrl: used, outboundToken: OUT, addressIssue: 'extra' })
    const t = await talk()
    expect(t.urls).toEqual([`${used}/api/federation/manifest`, `${used}/api/federation/inbox`])
    expect(t.tokens).toEqual([`Bearer ${OUT}`, `Bearer ${OUT}`])
    expect(t.texts).not.toMatch(SECRET)
  })

  it.each(PLAIN)('%s works as before', async (baseUrl, used) => {
    const p = loaded(baseUrl)
    expect(p).toMatchObject({ baseUrl: used, outboundToken: OUT })
    expect(p).not.toHaveProperty('addressIssue')
    expect((await talk()).urls).toEqual([`${used}/api/federation/manifest`, `${used}/api/federation/inbox`])
  })

  it('with a line break or a space keeps working, on one line', async () => {
    for (const [baseUrl, used] of [['https://peer.example/a\nb', 'https://peer.example/ab'], ['https://peer.example/a b', 'https://peer.example/a%20b'], [' https://peer.example ', 'https://peer.example']]) {
      expect(loaded(baseUrl)).toMatchObject({ baseUrl: used, outboundToken: OUT })
    }
  })

  it('does not touch the other peers or the inbound side', () => {
    store(doc(peer('other', LOGIN[2][1]), peer('second', 'https://second.example')))
    const cfg = C.getFederationConfig()
    expect(cfg.enabled).toBe(true)
    expect(cfg.peers[0].inboundToken).toBe('other'.padEnd(40, 'i'))
    expect(cfg.peers[1]).toMatchObject({ baseUrl: 'https://second.example', outboundToken: OUT })
  })

  it('saving another peer removes the rest from the file, and the peer still waits for its token', async () => {
    store(doc(peer('other', LOGIN[2][1]), peer('third', EXTRA[0][1]), peer('second', 'https://second.example')))
    expect((await call('PATCH', '/api/federation/peers/second', { abandonWindowMinutes: 90 })).status).toBe(200)
    expect(readFileSync(FILE, 'utf-8')).not.toMatch(SECRET)
    expect(readFileSync(FILE, 'utf-8')).not.toContain('addressIssue')
    expect(saved().peers.map((p) => [p.baseUrl, p.outboundToken])).toEqual([
      ['https://peer.example:8443', ''], ['https://peer.example/sub', OUT], ['https://second.example', OUT],
    ])
    store(saved())
    expect((await talk()).urls.filter((u) => u.includes('8443'))).toEqual([])
  })

  it('entering the token again brings the peer back', async () => {
    store(doc(peer('other', LOGIN[0][1])))
    const fresh = 'n'.repeat(64)
    expect((await call('PATCH', '/api/federation/peers/other', { baseUrl: 'https://peer.example', outboundToken: fresh })).status).toBe(200)
    expect(await talk()).toMatchObject({ urls: ['https://peer.example/api/federation/manifest', 'https://peer.example/api/federation/inbox'], tokens: [`Bearer ${fresh}`, `Bearer ${fresh}`] })
  })

  it('the peer list names the issue, not the value', async () => {
    store(doc(peer('other', LOGIN[2][1]), peer('third', EXTRA[0][1]), peer('second', 'https://second.example')))
    const r = await call('GET', '/api/federation/peers')
    expect(r.json.peers.map((p: any) => [p.baseUrl, p.addressIssue, p.hasOutboundToken])).toEqual([
      ['https://peer.example:8443', 'login', false], ['https://peer.example/sub', 'extra', true], ['https://second.example', undefined, true],
    ])
    expect(r.text).not.toMatch(SECRET)
  })

  it('the block already in CLAUDE.md is rewritten with the address alone', () => {
    store(doc(peer('other', LOGIN[2][1]), peer('third', EXTRA[0][1])))
    writeFileSync(CLAUDE_MD, `# P\n\n${FEDERATION_BLOCK_BEGIN}\n- \`other\` (${LOGIN[2][1]})\n- \`third\` (${EXTRA[0][1]})\n${FEDERATION_BLOCK_END}\n`)
    expect(ensureFederationClaudeMdSection()).toBe(true)
    const text = readFileSync(CLAUDE_MD, 'utf-8')
    expect(text).not.toMatch(SECRET)
    expect(text).toMatch(/`other` \(https:\/\/peer\.example:8443\) \S /) // and it is marked as not addressable yet
    expect(text).toContain('`third` (https://peer.example/sub)\n')
  })

  it('is logged once per peer, without the value, and again after it was clean in between', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never)
    try {
      const withIssue = doc(peer('other', LOGIN[2][1]), peer('third', EXTRA[0][1]))
      store(withIssue)
      // writeFederationConfig reads the file again, as the watcher does after every write; the raw peers keep the issue.
      const readAgain = (d: unknown) => C.writeFederationConfig(d as Parameters<typeof C.writeFederationConfig>[0])
      readAgain(withIssue)
      readAgain(withIssue)
      const logged = () => warn.mock.calls.map(([fields]) => fields as Record<string, unknown>)
      expect(logged()).toEqual([{ peer: 'other', addressIssue: 'login' }, { peer: 'third', addressIssue: 'extra' }])
      readAgain(doc(peer('other', 'https://peer.example'), peer('third', EXTRA[0][1])))
      readAgain(withIssue)
      expect(logged().map((f) => f.peer)).toEqual(['other', 'third', 'other'])
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(SECRET)
    } finally { warn.mockRestore() }
  })
})

describe('the peer form and card', () => {
  const app = readFileSync(join(REPO, 'web', 'app.js'), 'utf-8')
  const save = app.slice(app.indexOf('async function fedSavePeerModal'), app.indexOf('async function fedRemoveAll'))

  it('the form stops before either request', async () => {
    const run = async (baseUrl: string) => {
      const requests: string[] = []
      const toasts: unknown[][] = []
      const fields: Record<string, string> = { fedPeerId: 'other', fedPeerBaseUrl: baseUrl }
      const helperStart = app.indexOf('function providerUrlHoldsMore(')
      const helper = app.slice(helperStart, app.indexOf('\n}\n', helperStart) + 2)
      const context = {
        URL, JSON, String, encodeURIComponent, parseInt,
        fedPeerModalEditId: null, fedParseAllowedAgents: () => [], refusalReason: () => '',
        t: (k: string) => k, showToast: (...a: unknown[]) => toasts.push(a),
        fetch: async (u: string) => { requests.push(u); return { ok: true, json: async () => ({}) } },
        fedShowInboundTokenDialog: async () => {}, closeModal: () => {}, fedRefreshAndReload: () => {},
        document: { getElementById: (id: string) => ({ value: fields[id] ?? '', focus() {} }) },
      }
      await vm.runInNewContext(`${helper}\n${save}\nfedSavePeerModal()`, context)
      return { requests, toasts }
    }
    for (const [name, baseUrl] of [...LOGIN, ...EXTRA]) {
      expect(await run(baseUrl), name).toEqual({ requests: [], toasts: [['federation.modal.url_address_only', 'warn']] })
    }
    expect((await run('https://peer.example/sub')).requests).toEqual(['/api/federation/peers'])
  })

  it('has its texts in both languages', () => {
    for (const lang of ['hu', 'en']) {
      const texts = readFileSync(join(REPO, 'web', 'lang', `${lang}.js`), 'utf-8')
      for (const key of ['federation.modal.url_address_only', 'federation.address.login', 'federation.address.extra']) {
        expect(texts.split(`'${key}':`), `${lang} ${key}`).toHaveLength(2)
        expect(app).toContain(`'${key}'`)
      }
    }
  })
})
