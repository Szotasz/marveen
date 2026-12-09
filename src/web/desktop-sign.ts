// Szotasz review 3 (#3399): a paired desktop is no longer reached with a static bearer. Every HTTP request of a
// forward is signed for a one-use nonce the app hands out (POST <endpoint>/challenge), and every answer is signed by
// the app's device key (the ed25519 key of its authorized_keys line) over that same nonce. A process that binds the
// listen port after the tunnel dropped gets nothing it can replay, and cannot answer in the app's name.
//
// The signed lines are the protocol; the app (src/reqsign.ts) builds the same bytes, and a shared test vector pins
// both sides (src/__tests__/fixtures/desktop-sign-vector.json).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { getSecret, setSecret } from './vault.js'

export const SERVER_SIGNING_SECRET_ID = 'desktop-server-signing-key'
export const NONCE_HEADER = 'x-marveen-nonce'
export const SIG_HEADER = 'x-marveen-sig'
export const RESP_SIG_HEADER = 'x-marveen-resp-sig'
export const AGENT_HEADER = 'x-marveen-agent'

const sha256hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/** The bytes the server signs for one request. */
export function requestSigningLine(r: { nonce: string; method: string; path: string; agent: string; body: Uint8Array }): Buffer {
  return Buffer.from(`marveen-desktop-req-v1\n${r.nonce}\n${r.method.toUpperCase()}\n${r.path}\n${r.agent}\n${sha256hex(r.body)}`, 'utf8')
}

/** The bytes the app signs for one answer. */
export function responseSigningLine(r: { nonce: string; status: number; body: Uint8Array }): Buffer {
  return Buffer.from(`marveen-desktop-resp-v1\n${r.nonce}\n${r.status}\n${sha256hex(r.body)}`, 'utf8')
}

/** This server's desktop signing key: made once and kept in the vault, so a restart keeps the paired apps valid. */
export function serverSigningKey(): KeyObject {
  const stored = getSecret(SERVER_SIGNING_SECRET_ID)
  if (stored) return createPrivateKey(stored)
  const { privateKey } = generateKeyPairSync('ed25519')
  setSecret(SERVER_SIGNING_SECRET_ID, 'Desktop request signing key (server)', privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
  return privateKey
}

/** The public half as the bundle carries it: the raw 32 bytes, base64. */
export function publicKeyRawBase64(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: 'jwk' }) as { x: string }
  return Buffer.from(jwk.x, 'base64url').toString('base64')
}

/** An ed25519 public key from the base64 body of an `ssh-ed25519 <body>` line; null when it is not one. */
export function sshEd25519PublicKey(body: string): KeyObject | null {
  let wire: Buffer
  try { wire = Buffer.from(body, 'base64') } catch { return null }
  const field = (off: number): [Buffer, number] | null => {
    if (wire.length < off + 4) return null
    const n = wire.readUInt32BE(off)
    if (wire.length < off + 4 + n) return null
    return [wire.subarray(off + 4, off + 4 + n), off + 4 + n]
  }
  const t = field(0)
  if (!t || t[0].toString('latin1') !== 'ssh-ed25519') return null
  const k = field(t[1])
  if (!k || k[0].length !== 32 || k[1] !== wire.length) return null
  try { return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k[0].toString('base64url') }, format: 'jwk' }) } catch { return null }
}

export class DesktopUnverified extends Error {}

type FetchInit = { method?: string; headers?: unknown; body?: unknown; signal?: AbortSignal | null; redirect?: string }

function bodyBytes(body: unknown): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array(0)
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return body
  throw new DesktopUnverified('unsupported request body')
}

/**
 * A fetch for the MCP client of one forward: each request first takes a nonce from the app, goes out signed for it,
 * and its answer is handed on only when the device key signed it for that nonce. Anything else throws
 * DesktopUnverified, so nothing an unverified listener says reaches the caller.
 */
export function signedDesktopFetch(o: { serverKey: KeyObject; devicePub: KeyObject; agent: string; maxBytes: number; fetchImpl?: typeof fetch }) {
  const f = o.fetchImpl ?? fetch
  return async (url: string | URL, init: FetchInit = {}): Promise<Response> => {
    const u = new URL(String(url))
    const challenge = await f(new URL(u.pathname.replace(/\/?$/, '/challenge'), u), { method: 'POST', redirect: 'manual', signal: init.signal ?? undefined })
    const nonce = challenge.ok ? String(((await challenge.json().catch(() => ({}))) as { nonce?: unknown }).nonce ?? '') : ''
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw new DesktopUnverified('no nonce')
    const method = (init.method ?? 'GET').toUpperCase()
    const body = bodyBytes(init.body)
    const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0])
    headers.delete('authorization')
    headers.set(AGENT_HEADER, o.agent)
    headers.set(NONCE_HEADER, nonce)
    headers.set(SIG_HEADER, sign(null, requestSigningLine({ nonce, method, path: u.pathname, agent: o.agent, body }), o.serverKey).toString('base64'))
    const res = await f(u, { ...init, method, headers, body: init.body as BodyInit | null | undefined, redirect: 'manual' } as RequestInit)
    const raw = Buffer.from(await res.arrayBuffer())
    if (raw.length > o.maxBytes) throw new DesktopUnverified('too large')
    const sig = Buffer.from(res.headers.get(RESP_SIG_HEADER) ?? '', 'base64')
    if (sig.length !== 64 || !verify(null, responseSigningLine({ nonce, status: res.status, body: raw }), o.devicePub, sig)) {
      throw new DesktopUnverified('answer not signed by the paired machine')
    }
    const out = new Headers(res.headers)
    out.delete('content-length')
    return new Response(res.status === 204 || res.status === 304 ? null : raw, { status: res.status, statusText: res.statusText, headers: out })
  }
}
