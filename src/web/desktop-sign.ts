// Szotasz review 3 (#3399): a paired desktop is no longer reached with a static bearer. Each HTTP request of a
// forward runs in two steps.
//   1. The challenge: the server sends a random value to POST <endpoint>/challenge; the app answers a one-use nonce
//      and its device-key signature over the machine's install id, that value and the nonce. Until that signature
//      checks out against the paired key, nothing of the request leaves the server: a process that took the listen
//      port gets no body, and a nonce relayed from another machine fails here (TROY-20261209-06).
//   2. The request: signed with the machine's OWN server key (made at pairing, kept at desktopSigningSecretId, one
//      per machine) over the install id, the nonce, the method, the path, the agent and the sha256 of the body. The
//      answer counts only with the device key's signature over the nonce, the status and the body.
//
// The signed lines are the protocol; the app (src/reqsign.ts) builds the same bytes, and a shared test vector pins
// both sides (src/__tests__/fixtures/desktop-sign-vector.json).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto'

export const NONCE_HEADER = 'x-marveen-nonce'
export const SIG_HEADER = 'x-marveen-sig'
export const RESP_SIG_HEADER = 'x-marveen-resp-sig'
export const AGENT_HEADER = 'x-marveen-agent'
/** The challenge answer is two short fields; anything longer is not the app. */
export const CHALLENGE_MAX_BYTES = 4096
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/

const sha256hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

/** The bytes the app signs for one challenge. */
export function challengeSigningLine(r: { installId: string; challenge: string; nonce: string }): Buffer {
  return Buffer.from(`marveen-desktop-chal-v1\n${r.installId}\n${r.challenge}\n${r.nonce}`, 'utf8')
}

/** The bytes the server signs for one request. */
export function requestSigningLine(r: { installId: string; nonce: string; method: string; path: string; agent: string; body: Uint8Array }): Buffer {
  return Buffer.from(`marveen-desktop-req-v1\n${r.installId}\n${r.nonce}\n${r.method.toUpperCase()}\n${r.path}\n${r.agent}\n${sha256hex(r.body)}`, 'utf8')
}

/** The bytes the app signs for one answer. */
export function responseSigningLine(r: { nonce: string; status: number; body: Uint8Array }): Buffer {
  return Buffer.from(`marveen-desktop-resp-v1\n${r.nonce}\n${r.status}\n${sha256hex(r.body)}`, 'utf8')
}

/** A fresh server key for one machine: the PEM goes to the vault, the public half into that machine's bundle. */
export function newServerSigningKey(): { pem: string; key: KeyObject } {
  const { privateKey } = generateKeyPairSync('ed25519')
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), key: privateKey }
}

/** The stored key, or null when it is not an ed25519 private key. */
export function parseServerSigningKey(pem: string | null): KeyObject | null {
  if (!pem) return null
  try {
    const k = createPrivateKey(pem)
    return k.asymmetricKeyType === 'ed25519' ? k : null
  } catch { return null }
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

/** Nothing the paired machine signed: the caller must not hand anything on. */
export class DesktopUnverified extends Error {}
/** A body over the limit; reading stopped there. */
export class DesktopTooLarge extends Error {}

/** Reads a body up to max bytes; past that the stream is cancelled and DesktopTooLarge thrown. */
export async function readLimited(res: Response, max: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.length
    if (n > max) { await reader.cancel().catch(() => {}); throw new DesktopTooLarge(`body over ${max} bytes`) }
    parts.push(value)
  }
  return Buffer.concat(parts)
}

type FetchInit = { method?: string; headers?: unknown; body?: unknown; signal?: AbortSignal | null; redirect?: string }

function bodyBytes(body: unknown): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array(0)
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof Uint8Array) return body
  throw new DesktopUnverified('unsupported request body')
}

export interface SignedFetchOptions {
  /** This machine's own server key. */
  serverKey: KeyObject
  /** The key of its authorized_keys line. */
  devicePub: KeyObject
  installId: string
  agent: string
  maxBytes: number
  fetchImpl?: typeof fetch
}

/**
 * A fetch for the MCP client of one forward. Each request first proves the listener is the paired machine (the signed
 * challenge), then goes out signed for that machine and nonce, and its answer is handed on only when the device key
 * signed it for the nonce. An unverified step throws DesktopUnverified, an oversize body DesktopTooLarge; nothing an
 * unverified listener says reaches the caller, and it never sees a request body.
 */
export function signedDesktopFetch(o: SignedFetchOptions) {
  const f = o.fetchImpl ?? fetch
  return async (url: string | URL, init: FetchInit = {}): Promise<Response> => {
    const u = new URL(String(url))
    const challenge = randomBytes(32).toString('base64url')
    const ch = await f(new URL(u.pathname.replace(/\/?$/, '/challenge'), u), {
      method: 'POST', redirect: 'manual', signal: init.signal ?? undefined,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge }),
    })
    const chRaw = await readLimited(ch, CHALLENGE_MAX_BYTES).catch(() => Buffer.alloc(0))
    let parsed: { nonce?: unknown; sig?: unknown } = {}
    try { parsed = JSON.parse(chRaw.toString('utf8')) as typeof parsed } catch { /* not the app */ }
    const nonce = typeof parsed.nonce === 'string' ? parsed.nonce : ''
    const chSig = Buffer.from(typeof parsed.sig === 'string' ? parsed.sig : '', 'base64')
    if (ch.status !== 200 || !NONCE_RE.test(nonce) || chSig.length !== 64 ||
        !verify(null, challengeSigningLine({ installId: o.installId, challenge, nonce }), o.devicePub, chSig)) {
      throw new DesktopUnverified('the challenge was not answered by the paired machine')
    }
    const method = (init.method ?? 'GET').toUpperCase()
    const body = bodyBytes(init.body)
    const headers = new Headers(init.headers as ConstructorParameters<typeof Headers>[0])
    headers.delete('authorization')
    headers.set(AGENT_HEADER, o.agent)
    headers.set(NONCE_HEADER, nonce)
    const line = requestSigningLine({ installId: o.installId, nonce, method, path: u.pathname, agent: o.agent, body })
    headers.set(SIG_HEADER, sign(null, line, o.serverKey).toString('base64'))
    const res = await f(u, { ...init, method, headers, body: init.body as BodyInit | null | undefined, redirect: 'manual' } as RequestInit)
    const raw = await readLimited(res, o.maxBytes)
    const sig = Buffer.from(res.headers.get(RESP_SIG_HEADER) ?? '', 'base64')
    if (sig.length !== 64 || !verify(null, responseSigningLine({ nonce, status: res.status, body: raw }), o.devicePub, sig)) {
      throw new DesktopUnverified('answer not signed by the paired machine')
    }
    const out = new Headers(res.headers)
    out.delete('content-length')
    return new Response(res.status === 204 || res.status === 304 ? null : new Uint8Array(raw), { status: res.status, statusText: res.statusText, headers: out })
  }
}
