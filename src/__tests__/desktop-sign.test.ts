// Szotasz review 3 (#3399): a paired desktop is reached with per-request signatures, not a static bearer. Pinned: the
// signed lines match the shared vector byte for byte (the app repo checks the same file); the device key is read from
// an `ssh-ed25519` line and nothing else; a forward takes a fresh nonce for every request, signs it with the agent
// and the body, sends no bearer, and hands an answer on only when the paired machine's key signed it for that nonce.
// A listener on the port (the tunnel dropped) gets nothing a genuine app accepts, and cannot answer in its name.
import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { forwardToDesktop } from '../web/desktop-forward.js'
import { publicKeyRawBase64, requestSigningLine, responseSigningLine, sshEd25519PublicKey } from '../web/desktop-sign.js'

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
  it('the request and the answer lines reproduce the vector signatures; the public halves match', () => {
    const server = fromSeed(V.serverSeed)
    const device = fromSeed(V.deviceSeed)
    const req = requestSigningLine({ nonce: V.nonce, method: V.method, path: V.path, agent: V.agent, body: Buffer.from(V.body) })
    const resp = responseSigningLine({ nonce: V.nonce, status: V.status, body: Buffer.from(V.respBody) })
    expect(sign(null, req, server).toString('base64')).toBe(V.reqSig)
    expect(sign(null, resp, device).toString('base64')).toBe(V.respSig)
    expect(publicKeyRawBase64(server)).toBe(V.serverSignKey)
    expect(verify(null, resp, sshEd25519PublicKey(V.deviceLineBody)!, Buffer.from(V.respSig, 'base64'))).toBe(true)
  })
  it('every field is in the line: a change to any of them breaks the signature', () => {
    const server = fromSeed(V.serverSeed)
    const base = { nonce: V.nonce, method: V.method, path: V.path, agent: V.agent, body: Buffer.from(V.body) }
    for (const d of [{ nonce: 'x'.repeat(43) }, { method: 'GET' }, { path: '/mcp/x' }, { agent: 'dani' }, { body: Buffer.from(V.body + ' ') }]) {
      expect(verify(null, requestSigningLine({ ...base, ...d }), createPublicKey(server), Buffer.from(V.reqSig, 'base64')), JSON.stringify(Object.keys(d))).toBe(false)
    }
  })
})

describe('the device key from an authorized_keys line', () => {
  it('an ssh-ed25519 body is a key; another type, a short key, trailing bytes or garbage are not', () => {
    expect(sshEd25519PublicKey(V.deviceLineBody)).not.toBeNull()
    const t = Buffer.from('ssh-rsa')
    const rsa = Buffer.concat([Buffer.from([0, 0, 0, t.length]), t, Buffer.from([0, 0, 0, 32]), Buffer.alloc(32)]).toString('base64')
    const wire = Buffer.from(V.deviceLineBody, 'base64')
    for (const b of [rsa, wire.subarray(0, wire.length - 1).toString('base64'), Buffer.concat([wire, Buffer.from([0])]).toString('base64'), '!!!', ''])
      expect(sshEd25519PublicKey(b), b.slice(0, 20)).toBeNull()
  })
})

// A reference app: the protocol as the app implements it, plus the ways a listener that is not the app can answer.
type Mode = 'app' | 'unsigned' | 'other-key' | 'tampered'
type Seen = { url: string; method: string; headers: http.IncomingHttpHeaders; body: Buffer }
function fakeDesktop(serverPub: KeyObject, deviceKey: KeyObject, mode: Mode) {
  const nonces = new Set<string>()
  const seen: Seen[] = []
  const other = fromSeed(seed())
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body })
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === '/mcp/challenge' && req.method === 'POST') {
      const n = randomBytes(32).toString('base64url'); nonces.add(n)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ nonce: n })); return
    }
    const nonce = String(req.headers['x-marveen-nonce'] ?? '')
    const sig = Buffer.from(String(req.headers['x-marveen-sig'] ?? ''), 'base64')
    const agent = String(req.headers['x-marveen-agent'] ?? '')
    const ok = nonces.delete(nonce) && sig.length === 64 &&
      verify(null, requestSigningLine({ nonce, method: req.method ?? '', path, agent, body }), serverPub, sig)
    const reply = (status: number, out: string, type = 'application/json') => {
      const b = Buffer.from(out)
      const key = mode === 'other-key' ? other : deviceKey
      const signed = sign(null, responseSigningLine({ nonce, status, body: b }), key).toString('base64')
      const sent = mode === 'tampered' ? Buffer.from(out.replace('agent=', 'agent=X')) : b
      res.writeHead(status, { 'content-type': type, ...(mode === 'unsigned' ? {} : { 'x-marveen-resp-sig': signed }) }).end(sent)
    }
    if (!ok) return reply(401, '')
    if (req.method !== 'POST') return reply(405, '')
    const msg = JSON.parse(body.toString('utf8'))
    if (msg.id === undefined) return reply(202, '')
    const result = msg.method === 'initialize'
      ? { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
      : msg.method === 'tools/list' ? { tools: [{ name: 'click', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: `agent=${agent}` }] }
    reply(200, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  })
  return new Promise<{ url: string; seen: Seen[]; close: () => void }>((r) => srv.listen(0, '127.0.0.1', () =>
    r({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`, seen, close: () => srv.close() })))
}

const servers: Array<{ close: () => void }> = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

async function setup(mode: Mode) {
  const serverKey = fromSeed(seed())
  const deviceKey = fromSeed(seed())
  const d = await fakeDesktop(createPublicKey(serverKey), deviceKey, mode)
  servers.push(d)
  const signing = { serverKey, devicePub: sshEd25519PublicKey(sshBody(deviceKey))!, agent: 'geri' }
  return { d, signing, serverKey, deviceKey }
}
const OPTS = { timeoutMs: 5_000, maxBytes: 1 << 20 }

describe('a forward to a paired machine', () => {
  it('lists tools and calls one; each request took its own nonce, carries the signed agent and no bearer', async () => {
    const { d, signing } = await setup('app')
    expect(await forwardToDesktop(d.url, { kind: 'tools' }, { ...OPTS, signing })).toEqual({ ok: true, value: [{ name: 'click', inputSchema: { type: 'object' } }] })
    const out = await forwardToDesktop(d.url, { kind: 'call', name: 'click', args: { x: 1 } }, { ...OPTS, signing })
    expect(out).toEqual({ ok: true, value: { content: [{ type: 'text', text: 'agent=geri' }] } })
    const real = d.seen.filter((s) => !s.url.endsWith('/challenge'))
    const challenges = d.seen.filter((s) => s.url.endsWith('/challenge'))
    expect(challenges.length).toBe(real.length)
    expect(new Set(real.map((s) => s.headers['x-marveen-nonce'])).size).toBe(real.length)
    for (const s of d.seen) expect(s.headers.authorization).toBeUndefined()
  })

  it('an answer that is unsigned, signed by another key, or changed after signing is upstream_unverified', async () => {
    for (const mode of ['unsigned', 'other-key', 'tampered'] as const) {
      const { d, signing } = await setup(mode)
      // The tampering listener changes only the call answer (it carries "agent="): initialize goes through, the call not.
      const op = mode === 'tampered' ? { kind: 'call' as const, name: 'click', args: {} } : { kind: 'tools' as const }
      expect(await forwardToDesktop(d.url, op, { ...OPTS, signing }), mode).toEqual({ ok: false, code: 'upstream_unverified' })
    }
  })

  it('a listener that hands out no nonce gets no signed request: nothing but the challenge reaches it', async () => {
    const seen: string[] = []
    const srv = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'application/json' }).end('{}') })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    servers.push({ close: () => srv.close() })
    const { signing } = await setup('app')
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`
    expect(await forwardToDesktop(url, { kind: 'tools' }, { ...OPTS, signing })).toEqual({ ok: false, code: 'upstream_unverified' })
    expect(seen).toEqual(['POST /mcp/challenge'])
  })

  it('a request a port squatter captured is refused by the genuine app: its nonce was not the app\'s, and it is used once', async () => {
    const serverKey = fromSeed(seed())
    const deviceKey = fromSeed(seed())
    const squatter = await fakeDesktop(createPublicKey(serverKey), deviceKey, 'unsigned')
    const app = await fakeDesktop(createPublicKey(serverKey), deviceKey, 'app')
    servers.push(squatter, app)
    const signing = { serverKey, devicePub: sshEd25519PublicKey(sshBody(deviceKey))!, agent: 'geri' }
    await forwardToDesktop(squatter.url, { kind: 'tools' }, { ...OPTS, signing })
    const captured = squatter.seen.find((s) => !s.url.endsWith('/challenge'))!
    expect(captured.headers['x-marveen-sig']).toBeTruthy()
    const replay = async () => {
      const h = Object.fromEntries(['content-type', 'accept', 'x-marveen-nonce', 'x-marveen-sig', 'x-marveen-agent'].map((k) => [k, String(captured.headers[k] ?? '')]))
      return (await fetch(app.url, { method: 'POST', headers: h, body: new Uint8Array(captured.body) })).status
    }
    expect(await replay()).toBe(401)
    // Even a nonce the app did hand out is good once: take one, sign for it, use it twice.
    const n = (await (await fetch(app.url + '/challenge', { method: 'POST' })).json()).nonce as string
    const body = Buffer.from('{"jsonrpc":"2.0","id":9,"method":"tools/list"}')
    const s = sign(null, requestSigningLine({ nonce: n, method: 'POST', path: '/mcp', agent: 'geri', body }), serverKey).toString('base64')
    const send = async () => (await fetch(app.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-marveen-nonce': n, 'x-marveen-sig': s, 'x-marveen-agent': 'geri' }, body })).status
    expect(await send()).toBe(200)
    expect(await send()).toBe(401)
  })

  it('a bearer forward is unchanged: the bearer goes as before, and no challenge is asked', async () => {
    const seen: Seen[] = []
    const srv = http.createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer)
      seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(500).end()
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
    servers.push({ close: () => srv.close() })
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`
    expect(await forwardToDesktop(url, { kind: 'tools' }, { ...OPTS, bearerKey: 'b'.repeat(40) })).toEqual({ ok: false, code: 'upstream_error' })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => s.headers.authorization === `Bearer ${'b'.repeat(40)}` && !s.url.endsWith('/challenge'))).toBe(true)
  })
})

it('sha256 of the body is what the line carries (the app hashes the bytes it received, not a re-serialization)', () => {
  const b = Buffer.from('{"a": 1}')
  expect(requestSigningLine({ nonce: 'n', method: 'post', path: '/mcp', agent: '', body: b }).toString()).toBe(`marveen-desktop-req-v1\nn\nPOST\n/mcp\n\n${createHash('sha256').update(b).digest('hex')}`)
})
