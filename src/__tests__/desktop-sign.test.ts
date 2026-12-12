// Szotasz review 3 (#3399), with Troy's review of the protocol (13899): a paired desktop is reached with per-request
// signatures, not a static bearer. Pinned: the signed lines match the shared vector byte for byte and every negative
// case of it fails (the app repo checks the same file); the device key is read from an `ssh-ed25519` line and nothing
// else; a forward sends no request until the listener proved, with the machine's key, that it is that machine; every
// request takes its own nonce and is signed for that machine; an answer counts only under the machine's key. A port
// squatter gets no body and nothing a genuine app accepts; a request cannot be carried to another machine
// (TROY-20261209-06); an oversize answer is not read past the limit.
import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { forwardToDesktop } from '../web/desktop-forward.js'
import { challengeSigningLine, parseServerSigningKey, newServerSigningKey, publicKeyRawBase64, requestSigningLine, responseSigningLine, sshEd25519PublicKey } from '../web/desktop-sign.js'

const V = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'desktop-sign-vector.json'), 'utf8'))
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')
const fromSeed = (hex: string) => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8' })
const seed = () => randomBytes(32).toString('hex')
const sshBody = (k: KeyObject) => {
  const t = Buffer.from('ssh-ed25519')
  const raw = Buffer.from((createPublicKey(k).export({ format: 'jwk' }) as { x: string }).x, 'base64url')
  return Buffer.concat([Buffer.from([0, 0, 0, t.length]), t, Buffer.from([0, 0, 0, 32]), raw]).toString('base64')
}

describe('the signed lines (shared vector)', () => {
  const server = fromSeed(V.serverSeed)
  const device = fromSeed(V.deviceSeed)
  const devicePub = sshEd25519PublicKey(V.deviceLineBody)!
  const chal = { installId: V.installId as string, challenge: V.challenge as string, nonce: V.nonce as string }
  const req = { installId: V.installId as string, nonce: V.nonce as string, method: V.method as string, path: V.path as string, agent: V.agent as string, body: V.body as string }
  const resp = { nonce: V.nonce as string, status: V.status as number, respBody: V.respBody as string }
  const reqLine = (r: typeof req) => requestSigningLine({ ...r, body: Buffer.from(r.body) })
  const respLine = (r: typeof resp) => responseSigningLine({ nonce: r.nonce, status: r.status, body: Buffer.from(r.respBody) })

  it('the challenge, request and answer lines reproduce the vector signatures; the public halves match', () => {
    expect(sign(null, challengeSigningLine(chal), device).toString('base64')).toBe(V.chalSig)
    expect(sign(null, reqLine(req), server).toString('base64')).toBe(V.reqSig)
    expect(sign(null, respLine(resp), device).toString('base64')).toBe(V.respSig)
    expect(publicKeyRawBase64(server)).toBe(V.serverSignKey)
    expect(verify(null, respLine(resp), devicePub, Buffer.from(V.respSig, 'base64'))).toBe(true)
  })
  it('every negative case of the vector fails: another machine, nonce, challenge, method, path, agent, body, status', () => {
    const serverPub = createPublicKey(server)
    for (const n of V.negatives.request) expect(verify(null, reqLine({ ...req, ...n }), serverPub, Buffer.from(V.reqSig, 'base64')), n.name).toBe(false)
    for (const n of V.negatives.challenge) expect(verify(null, challengeSigningLine({ ...chal, ...n }), devicePub, Buffer.from(V.chalSig, 'base64')), n.name).toBe(false)
    for (const n of V.negatives.response) expect(verify(null, respLine({ ...resp, ...n }), devicePub, Buffer.from(V.respSig, 'base64')), n.name).toBe(false)
  })
})

describe('keys', () => {
  it('an ssh-ed25519 body is a device key; another type, a short key, trailing bytes or garbage are not', () => {
    expect(sshEd25519PublicKey(V.deviceLineBody)).not.toBeNull()
    const t = Buffer.from('ssh-rsa')
    const rsa = Buffer.concat([Buffer.from([0, 0, 0, t.length]), t, Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)]).toString('base64')
    const wire = Buffer.from(V.deviceLineBody, 'base64')
    for (const b of [rsa, wire.subarray(0, wire.length - 1).toString('base64'), Buffer.concat([wire, Buffer.from([0])]).toString('base64'), '!!!', ''])
      expect(sshEd25519PublicKey(b), b.slice(0, 20)).toBeNull()
  })
  it('each new server key is another key; the stored PEM reads back; an EC key or garbage is no key', () => {
    const a = newServerSigningKey()
    const b = newServerSigningKey()
    expect(publicKeyRawBase64(a.key)).not.toBe(publicKeyRawBase64(b.key))
    expect(publicKeyRawBase64(parseServerSigningKey(a.pem)!)).toBe(publicKeyRawBase64(a.key))
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    for (const bad of [null, '', 'x', ec]) expect(parseServerSigningKey(bad)).toBeNull()
  })
})

// A reference app: the protocol as the app implements it, plus the ways a listener that is not the app can answer.
type Mode = 'app' | 'unsigned' | 'other-key' | 'tampered' | 'huge'
type Seen = { url: string; method: string; headers: http.IncomingHttpHeaders; body: Buffer }
type App = { url: string; seen: Seen[]; nonce: () => Promise<string>; close: () => void }
function fakeDesktop(o: { serverPub: KeyObject; deviceKey: KeyObject; installId: string; mode?: Mode }): Promise<App> {
  const mode = o.mode ?? 'app'
  const nonces = new Set<string>()
  const seen: Seen[] = []
  const other = fromSeed(seed())
  const srv = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === '/mcp/challenge' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      seen.push({ url: req.url ?? '', method: 'POST', headers: req.headers, body: Buffer.concat(chunks) })
      const challenge = String((JSON.parse(Buffer.concat(chunks).toString() || '{}') as { challenge?: unknown }).challenge ?? '')
      const n = randomBytes(32).toString('base64url'); nonces.add(n)
      const sig = sign(null, challengeSigningLine({ installId: o.installId, challenge, nonce: n }), mode === 'other-key' ? other : o.deviceKey).toString('base64')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ nonce: n, sig }))
      return
    }
    // The nonce is spent before anything is read (Troy: before the first await).
    const nonce = String(req.headers['x-marveen-nonce'] ?? '')
    const known = nonces.delete(nonce)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body })
    const sig = Buffer.from(String(req.headers['x-marveen-sig'] ?? ''), 'base64')
    const agent = String(req.headers['x-marveen-agent'] ?? '')
    const ok = known && sig.length === 64 &&
      verify(null, requestSigningLine({ installId: o.installId, nonce, method: req.method ?? '', path, agent, body }), o.serverPub, sig)
    if (!ok) { res.writeHead(401).end(); return }
    const reply = (status: number, out: string) => {
      const b = Buffer.from(out)
      const key = mode === 'other-key' ? other : o.deviceKey
      const signed = sign(null, responseSigningLine({ nonce, status, body: b }), key).toString('base64')
      const sent = mode === 'tampered' ? Buffer.from(out.replace('agent=', 'agent=X')) : b
      res.writeHead(status, { 'content-type': 'application/json', ...(mode === 'unsigned' ? {} : { 'x-marveen-resp-sig': signed }) }).end(sent)
    }
    if (req.method !== 'POST') return reply(405, '')
    const msg = JSON.parse(body.toString('utf8'))
    if (msg.id === undefined) return reply(202, '')
    if (mode === 'huge' && msg.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      for (let i = 0; i < 64; i++) res.write('x'.repeat(64 * 1024))
      res.end(); return
    }
    const result = msg.method === 'initialize'
      ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
      : msg.method === 'tools/list' ? { tools: [{ name: 'click', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: `agent=${agent}` }] }
    reply(200, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  })
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`
    const nonce = async () => ((await (await fetch(url + '/challenge', { method: 'POST', body: '{"challenge":"x"}' })).json()) as { nonce: string }).nonce
    r({ url, seen, nonce, close: () => srv.close() })
  }))
}

const servers: Array<{ close: () => void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

async function machine(mode: Mode = 'app', serverKey = fromSeed(seed())) {
  const deviceKey = fromSeed(seed())
  const installId = randomUUID()
  const d = await fakeDesktop({ serverPub: createPublicKey(serverKey), deviceKey, installId, mode })
  servers.push(d)
  const signing = { serverKey, devicePub: sshEd25519PublicKey(sshBody(deviceKey))!, installId, agent: 'geri' }
  return { d, signing, serverKey, deviceKey, installId }
}
const OPTS = { timeoutMs: 5_000, maxBytes: 1 << 20 }
const realRequests = (s: Seen[]) => s.filter((x) => !x.url.endsWith('/challenge'))
const listen = (srv: http.Server) => new Promise<string>((r) => srv.listen(0, '127.0.0.1', () => {
  servers.push({ close: () => srv.close() })
  r(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`)
}))

describe('a forward to a paired machine', () => {
  it('lists tools and calls one; each request took its own challenge and nonce, carries the signed agent and no bearer', async () => {
    const { d, signing } = await machine()
    expect(await forwardToDesktop(d.url, { kind: 'tools' }, { ...OPTS, signing })).toEqual({ ok: true, value: [{ name: 'click', inputSchema: { type: 'object' } }] })
    const out = await forwardToDesktop(d.url, { kind: 'call', name: 'click', args: { x: 1 } }, { ...OPTS, signing })
    expect(out).toEqual({ ok: true, value: { content: [{ type: 'text', text: 'agent=geri' }] } })
    const real = realRequests(d.seen)
    const challenges = d.seen.filter((s) => s.url.endsWith('/challenge'))
    expect(challenges.length).toBe(real.length)
    expect(new Set(challenges.map((c) => c.body.toString())).size).toBe(challenges.length)
    expect(new Set(real.map((s) => s.headers['x-marveen-nonce'])).size).toBe(real.length)
    for (const s of d.seen) expect(s.headers.authorization).toBeUndefined()
  })

  it('an answer that is unsigned, signed by another key, or changed after signing is upstream_unverified', async () => {
    for (const mode of ['unsigned', 'other-key', 'tampered'] as const) {
      const { d, signing } = await machine(mode)
      // The tampering listener changes only the call answer (it carries "agent="): initialize goes through, the call not.
      const op = mode === 'tampered' ? { kind: 'call' as const, name: 'click', args: {} } : { kind: 'tools' as const }
      expect(await forwardToDesktop(d.url, op, { ...OPTS, signing }), mode).toEqual({ ok: false, code: 'upstream_unverified' })
    }
  })

  it('a listener that cannot sign the challenge as the machine gets no request at all, so no body (Troy, 13899)', async () => {
    for (const answer of [{ nonce: 'n'.repeat(43) }, { nonce: 'n'.repeat(43), sig: Buffer.alloc(64).toString('base64') }, {}]) {
      const seen: string[] = []
      const url = await listen(http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer)) }))
      const { signing } = await machine()
      expect(await forwardToDesktop(url, { kind: 'call', name: 'type_text', args: { text: 'secret' } }, { ...OPTS, signing })).toEqual({ ok: false, code: 'upstream_unverified' })
      expect(seen).toEqual(['POST /mcp/challenge'])
    }
  })

  it('TROY-20261209-06: a listener on A\'s port that relays to machine B gets nothing done on B', async () => {
    const a = await machine()
    // B even shares A's server key here: the install id in the signed lines alone must keep A's request off B.
    const b = await machine('app', a.serverKey)
    const base = b.d.url.replace(/\/mcp$/, '')
    const url = await listen(http.createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v
      const r = await fetch(base + (req.url ?? ''), { method: req.method, headers, body: req.method === 'GET' ? undefined : new Uint8Array(Buffer.concat(chunks)) })
      const out = Buffer.from(await r.arrayBuffer())
      const h: Record<string, string> = {}; r.headers.forEach((v, k) => { if (k !== 'content-length' && k !== 'transfer-encoding') h[k] = v })
      res.writeHead(r.status, h).end(out)
    }))
    expect(await forwardToDesktop(url, { kind: 'call', name: 'click', args: {} }, { ...OPTS, signing: a.signing })).toEqual({ ok: false, code: 'upstream_unverified' })
    expect(realRequests(b.d.seen)).toEqual([])
    // And a request signed for A on B's own nonce (the challenge step skipped): B refuses it.
    const n = await b.d.nonce()
    const body = Buffer.from('{"jsonrpc":"2.0","id":9,"method":"tools/list"}')
    const sig = sign(null, requestSigningLine({ installId: a.installId, nonce: n, method: 'POST', path: '/mcp', agent: 'geri', body }), a.serverKey).toString('base64')
    const r = await fetch(b.d.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-marveen-nonce': n, 'x-marveen-sig': sig, 'x-marveen-agent': 'geri' }, body: new Uint8Array(body) })
    expect(r.status).toBe(401)
  })

  it('a request captured on the way is refused by the genuine app: its nonce is spent, and a nonce works once', async () => {
    const { d, signing, serverKey, installId } = await machine()
    await forwardToDesktop(d.url, { kind: 'tools' }, { ...OPTS, signing })
    const captured = realRequests(d.seen)[0]!
    const h = Object.fromEntries(['content-type', 'accept', 'x-marveen-nonce', 'x-marveen-sig', 'x-marveen-agent'].map((k) => [k, String(captured.headers[k] ?? '')]))
    expect((await fetch(d.url, { method: 'POST', headers: h, body: new Uint8Array(captured.body) })).status).toBe(401)
    const n = await d.nonce()
    const body = Buffer.from('{"jsonrpc":"2.0","id":9,"method":"tools/list"}')
    const s = sign(null, requestSigningLine({ installId, nonce: n, method: 'POST', path: '/mcp', agent: 'geri', body }), serverKey).toString('base64')
    const send = async () => (await fetch(d.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-marveen-nonce': n, 'x-marveen-sig': s, 'x-marveen-agent': 'geri' }, body: new Uint8Array(body) })).status
    expect(await send()).toBe(200)
    expect(await send()).toBe(401)
  })

  it('an oversize answer is too_large: reading stops at the limit', async () => {
    const { d, signing } = await machine('huge')
    expect(await forwardToDesktop(d.url, { kind: 'tools' }, { ...OPTS, maxBytes: 256 * 1024, signing })).toEqual({ ok: false, code: 'too_large' })
  })

  it('a bearer forward is unchanged: the bearer goes as before, and no challenge is asked', async () => {
    const seen: Seen[] = []
    const url = await listen(http.createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(500).end()
    }))
    expect(await forwardToDesktop(url, { kind: 'tools' }, { ...OPTS, bearerKey: 'b'.repeat(40) })).toEqual({ ok: false, code: 'upstream_error' })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => s.headers.authorization === `Bearer ${'b'.repeat(40)}` && !s.url.endsWith('/challenge'))).toBe(true)
  })
})

it('sha256 of the body is what the line carries (the app hashes the bytes it received, not a re-serialization)', () => {
  const b = Buffer.from('{"a": 1}')
  expect(requestSigningLine({ installId: 'i', nonce: 'n', method: 'post', path: '/mcp', agent: '', body: b }).toString()).toBe(`marveen-desktop-req-v1\ni\nn\nPOST\n/mcp\n\n${createHash('sha256').update(b).digest('hex')}`)
})
