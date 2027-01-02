// Agent package remote (MIOAGENTINSTALL1114, PR-I2; plan 5, 5.2, 6, 6.4, 6.5).
//
// The ONE network module of the agent package feature: the fixed origin, the
// outgoing calls (redeem, catalog, and the package download since PR-I3), the
// closed table that maps the publishing side's answers to ours, and the
// credential file (write, read, delete, tmp-leftover cleanup).
//
// The credential (the mdt_ device token) never leaves this module: no exported
// function returns it or takes it as a parameter, and only this module reads
// the file. A parse error of the redeem body or of the credential file is never
// passed on: JSON.parse quotes its input in the message, and the input is the
// token (T1); a fixed text of our own goes to the log instead.
//
// No environment and no test switch: the origin is the constant below, and a
// test builds its own Remote with makeRemote('https://...') and an in-memory
// fetchImpl. The route takes the instance from its deps, never from here.

import { lstatSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../../config.js'
import { logger } from '../../logger.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { PeerResponseTooLargeError, readBoundedBytes } from '../federation/http.js'
import { MAX_DELIVERY_BYTES, SLUG_RE, VERSION_RE } from './verify.js'

/**
 * The publishing side's origin (MIOAGENTORIGIN1203: the host is decided, api.marveen.io). A bare https origin, no
 * trailing slash or path: checkedOrigin accepts nothing else, and anything else would answer not_configured.
 */
export const PACKAGE_ORIGIN = 'https://api.marveen.io'

/** The whole request, body read included (plan 6). */
export const REQUEST_TIMEOUT_MS = 30_000
/** The redeem call (plan 6). */
export const REDEEM_TIMEOUT_MS = 15_000
/** The catalog's 200 body (plan 6.5). */
export const CATALOG_MAX_BYTES = 256 * 1024
/** An error body of the publishing side, and the redeem answer (plan 6). */
export const ERROR_BODY_MAX_BYTES = 4 * 1024

const REDEEM_PATH = '/functions/v1/device-link-redeem'
const CATALOG_PATH = '/functions/v1/agent-packages'
const DOWNLOAD_PATH = '/functions/v1/agent-package-download'
// INSTALLER20-1229: linking approved in the browser, and the list that needs no account.
const LINK_REQUEST_PATH = '/functions/v1/device-link-request'
const LINK_POLL_PATH = '/functions/v1/device-link-poll'
const PUBLIC_LIST_PATH = '/functions/v1/agent-packages-public'
const PICTURE_PATH = '/functions/v1/agent-package-avatar'

const CREDENTIAL_FILE = 'agent-package-credential.json'
const TOKEN_RE = /^mdt_[A-Za-z0-9_-]{43}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LINK_SECRET_RE = /^mdr_[A-Za-z0-9_-]{43}$/
const USER_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/
/** Plan 6: retryAfterSeconds is an integer of at most one day. */
const RETRY_AFTER_MAX_S = 86_400

/** What a call needs from its caller, given PER CALL (5.2): the route passes its deps. */
export interface CallDeps {
  fetchImpl: typeof fetch
  now: () => Date
}

/** An answer of ours: the status and the JSON body the route writes as it is. */
export interface Refusal {
  status: number
  body: { error: string } & Record<string, unknown>
}

/** The GET shape of the credential (6.4). Never the token. */
export type CredentialView =
  | { connected: false }
  | { connected: true; label: string; deviceTokenId: string; connectedAt: string }

export type RedeemResult =
  | { ok: true; view: CredentialView & { connected: true }; replaced: boolean; replacedDeviceTokenId: string | null }
  | { ok: false; refusal: Refusal }

export type CatalogResult = { ok: true; catalog: Record<string, unknown> } | { ok: false; refusal: Refusal }

/** The delivery document's bytes (contract 4.3), read with the 3 MiB bound; nothing in them is checked here. */
export type DownloadResult = { ok: true; bytes: Uint8Array } | { ok: false; refusal: Refusal }

/**
 * INSTALLER20-1229: the state of a link that is approved in the browser. `requestId` is public (it stands in the
 * approval page's address) and `userCode` is only compared by eye; the poll secret is in neither and stays here.
 */
export type LinkView =
  | { status: 'none' }
  | { status: 'pending'; requestId: string; userCode: string; expiresAt: string }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'connected'; view: CredentialView & { connected: true } }

export type LinkResult = { ok: true; link: LinkView } | { ok: false; refusal: Refusal }

/** A published agent as anyone may see it: no version, no files, no entitlement. */
export interface PublicPackage {
  slug: string
  name: { hu: string; en: string }
  summary: { hu: string; en: string }
  image: string | null
}

export type PublicListResult = { ok: true; packages: PublicPackage[] } | { ok: false; refusal: Refusal }

export interface Remote {
  /** POST device-link-redeem with a normalized code; on success the credential file is (over)written. */
  redeem(code: string, deps: CallDeps): Promise<RedeemResult>
  /** GET agent-packages with the stored credential. */
  catalog(deps: CallDeps): Promise<CatalogResult>
  /** POST agent-package-download for `slug`, with X-Marveen-Version: `ownVersion` and the stored credential. */
  download(slug: string, ownVersion: string, deps: CallDeps): Promise<DownloadResult>
  /** GET agent-packages-public, without a credential. */
  publicList(deps: CallDeps): Promise<PublicListResult>
  /** POST device-link-request: the open request again while its code is valid, a new code once it is not. */
  linkStart(label: string, deps: CallDeps): Promise<LinkResult>
  /** POST device-link-poll for the open request; once approved, the credential file is written. */
  linkPoll(deps: CallDeps): Promise<LinkResult>
  /** Forgets the open request on this side; it lapses on the publishing side. */
  linkCancel(): void
  /** False when the origin is not a usable https origin (every call answers not_configured). */
  configured(): boolean
  /** The usable https origin, or null (MIOAGENTB4-1122: the dashboard loads a package picture from here only). */
  origin(): string | null
}

// ---------------------------------------------------------------------------
// The closed answer table (plan 6, the A-side table; 6.4 for the redeem call)
// ---------------------------------------------------------------------------

export type TransportReason = 'network' | 'timeout' | 'redirect' | 'too_large' | 'not_configured' | 'upstream'
/** Which call answered: redeem and the browser link have their own error codes; catalog and download share the table. */
export type CallKind = 'redeem' | 'package' | 'link'

const TRANSPORT_ERROR: Record<CallKind, string> = { redeem: 'redeem_failed', package: 'download_failed', link: 'link_failed' }

/** A failure before or outside an answer we can map: no host, transport, redirect, size, unreadable body. */
export function transportRefusal(kind: CallKind, reason: TransportReason): Refusal {
  return { status: 502, body: { error: TRANSPORT_ERROR[kind], reason } }
}

function retryAfterSeconds(headers: Headers): number | null {
  const v = (headers.get('retry-after') ?? '').trim()
  if (!/^[0-9]{1,10}$/.test(v)) return null
  return Math.min(Number(v), RETRY_AFTER_MAX_S)
}

function errorOf(body: unknown): string | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined
  const e = (body as { error?: unknown }).error
  return typeof e === 'string' ? e : undefined
}

/**
 * Maps a non-2xx, non-3xx answer of the publishing side to ours. `body` is the
 * parsed error body, or undefined when it was not JSON. Everything the table
 * does not name is 502 upstream; every field passed on is checked by type.
 */
export function refusalFor(kind: CallKind, status: number, headers: Headers, body: unknown): Refusal {
  if (status === 429) return { status: 429, body: { error: 'rate_limited', retryAfterSeconds: retryAfterSeconds(headers) } }
  const error = errorOf(body)
  const o = body as Record<string, unknown>
  if (kind === 'redeem') {
    if (status === 404 && error === 'invalid_code') return { status: 404, body: { error: 'invalid_code' } }
    if (status === 409 && error === 'token_limit') return { status: 409, body: { error: 'token_limit' } }
    return transportRefusal(kind, 'upstream')
  }
  if (kind === 'link') {
    // 404: the publishing side has no such call yet, or linking is switched off there. The typed code is the way then.
    if (status === 404) return { status: 404, body: { error: 'link_not_available' } }
    if (status === 409 && error === 'token_limit') return { status: 409, body: { error: 'token_limit' } }
    return transportRefusal(kind, 'upstream')
  }
  if (status === 401 && (error === 'token_expired' || error === 'invalid_token')) {
    // E6: never a 401 of ours (it would sign the owner out of the dashboard, M16).
    return { status: 409, body: { error: 'credential_rejected', reason: error } }
  }
  if (status === 403 && error === 'not_entitled' && (o.reason === 'free' || o.reason === 'trial_limit')) {
    const pick = o.trial_pick
    if (pick === null || (typeof pick === 'string' && SLUG_RE.test(pick))) {
      return { status: 409, body: { error: 'not_entitled', reason: o.reason, trialPick: pick } }
    }
  }
  if (status === 404 && error === 'not_found') return { status: 404, body: { error: 'package_not_found' } }
  if (status === 409 && error === 'incompatible' && typeof o.min_marveen_version === 'string'
    && VERSION_RE.test(o.min_marveen_version)) {
    return { status: 409, body: { error: 'incompatible', minMarveenVersion: o.min_marveen_version } }
  }
  if (status === 503) return { status: 503, body: { error: 'temporarily_unavailable' } }
  return transportRefusal(kind, 'upstream')
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

type Exchange =
  | { ok: true; status: number; headers: Headers; bytes: Buffer }
  | { ok: false; reason: TransportReason }

function reasonOf(err: unknown): TransportReason {
  if (err instanceof PeerResponseTooLargeError) return 'too_large'
  const name = (err as { name?: unknown } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network'
}

/**
 * One request to the fixed origin and its body, read with a bound that depends
 * on the status (a 2xx gets `okMaxBytes`, anything else ERROR_BODY_MAX_BYTES).
 * Redirects are never followed: a 3xx is the `redirect` reason, and no second
 * request is made. The timeout covers the body read too (the signal aborts it).
 */
async function exchange(url: string, init: RequestInit, timeoutMs: number, okMaxBytes: number, deps: CallDeps): Promise<Exchange> {
  let res: Response
  try {
    res = await deps.fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    return { ok: false, reason: reasonOf(err) }
  }
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    try { await res.body?.cancel() } catch { /* best effort */ }
    return { ok: false, reason: 'redirect' }
  }
  const ok = res.status >= 200 && res.status < 300
  try {
    const bytes = await readBoundedBytes(res, ok ? okMaxBytes : ERROR_BODY_MAX_BYTES)
    return { ok: true, status: res.status, headers: res.headers, bytes }
  } catch (err) {
    return { ok: false, reason: reasonOf(err) }
  }
}

/** Strict UTF-8 JSON; undefined when the bytes are not that. The parse error is dropped (T1). */
function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return undefined
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

// ---------------------------------------------------------------------------
// The credential file (6.4): store/agent-package-credential.json, 0600
// ---------------------------------------------------------------------------

interface StoredCredential {
  schema: 1
  token: string
  deviceTokenId: string
  label: string
  connectedAt: string
}

function credentialPath(): string {
  return join(STORE_DIR, CREDENTIAL_FILE)
}

/**
 * The stored credential, or null when the file is missing, corrupt, of another
 * shape, or readable by more than its owner (the skill client's rule,
 * src/skill-cli-fs.ts: a wider file is not loaded). A read or parse failure is
 * logged with a fixed text, never with the exception (T1).
 */
function loadCredential(): StoredCredential | null {
  const p = credentialPath()
  let raw: string
  try {
    // Not through a link (Dani, #2826 review 79824): the store's other files are read with lstat, and a link here
    // would let whoever can write the store point the credential read at any file of this user.
    const st = lstatSync(p)
    if (!st.isFile()) {
      logger.warn('agent package credential file is not a regular file (a link or a folder); not used')
      return null
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      logger.warn('agent package credential file is readable by others; not used (chmod 600 it, or connect again)')
      return null
    }
    raw = readFileSync(p, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'ENOENT') logger.warn('agent package credential file could not be read')
    return null
  }
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    logger.warn('agent package credential file is not valid JSON; treated as not connected')
    return null
  }
  if (!isPlainObject(v) || v.schema !== 1 || typeof v.token !== 'string' || !TOKEN_RE.test(v.token)
    || typeof v.deviceTokenId !== 'string' || !UUID_RE.test(v.deviceTokenId)
    || typeof v.label !== 'string' || typeof v.connectedAt !== 'string') {
    logger.warn('agent package credential file has an unexpected shape; treated as not connected')
    return null
  }
  // Masked on reading too: a file written by an earlier version holds the label as it was received.
  return { schema: 1, token: v.token, deviceTokenId: v.deviceTokenId, label: v.label.replaceAll(v.token, '***'), connectedAt: v.connectedAt }
}

function viewOf(c: StoredCredential): CredentialView & { connected: true } {
  return { connected: true, label: c.label, deviceTokenId: c.deviceTokenId, connectedAt: c.connectedAt }
}

/** True when a usable credential is stored (6.1 step 5). Never the token. */
export function hasCredential(): boolean {
  return loadCredential() !== null
}

/** GET /api/agent-packages/credential (6.4): the stored credential without its token, or connected:false. */
export function readCredentialView(): CredentialView {
  const c = loadCredential()
  return c === null ? { connected: false } : viewOf(c)
}

/**
 * DELETE /api/agent-packages/credential (6.4): removes the local copy; idempotent. Revoking it is the account page's.
 * A directory in the file's place is not a credential and stays. Throws when an existing file could not be removed.
 */
export function deleteCredential(): void {
  try {
    if (lstatSync(credentialPath()).isDirectory()) return
  } catch {
    return
  }
  rmSync(credentialPath(), { force: true })
}

/**
 * T3: removes what an interrupted atomic write of the credential left in the
 * store (atomicWriteFileSync's tmp is `<file>.<pid>.<ms>.<hex>.tmp`, and it
 * holds the token). Names starting with the credential file name and ending in
 * `.tmp`. Called once at server start. Returns how many it removed.
 */
export function removeCredentialTmpLeftovers(): number {
  let names: string[]
  try {
    names = readdirSync(STORE_DIR)
  } catch {
    return 0
  }
  let removed = 0
  for (const n of names) {
    if (n === CREDENTIAL_FILE || !n.startsWith(CREDENTIAL_FILE) || !n.endsWith('.tmp')) continue
    try {
      unlinkSync(join(STORE_DIR, n))
      removed++
    } catch { /* a directory or already gone: nothing to do */ }
  }
  return removed
}

// ---------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------

/** The origin if it is a bare https origin, else null (every call then answers not_configured). */
function checkedOrigin(origin: string): string | null {
  try {
    const u = new URL(origin)
    return u.protocol === 'https:' && u.origin === origin ? origin : null
  } catch {
    return null
  }
}

async function redeemAt(origin: string | null, code: string, deps: CallDeps): Promise<RedeemResult> {
  if (origin === null) return { ok: false, refusal: transportRefusal('redeem', 'not_configured') }
  const x = await exchange(origin + REDEEM_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  }, REDEEM_TIMEOUT_MS, ERROR_BODY_MAX_BYTES, deps)
  if (!x.ok) return { ok: false, refusal: transportRefusal('redeem', x.reason) }
  const body = parseJson(x.bytes)
  if (x.status !== 200) return { ok: false, refusal: refusalFor('redeem', x.status, x.headers, body) }
  return storeRedeemed('redeem', body, deps)
}

/**
 * Checks a token answer (a redeemed code or an approved link) and writes the credential file. The label goes back to the
 * page, so the token and `pollSecret` are masked in it.
 */
function storeRedeemed(kind: 'redeem' | 'link', body: unknown, deps: CallDeps, pollSecret?: string): RedeemResult {
  if (!isPlainObject(body) || typeof body.token !== 'string' || !TOKEN_RE.test(body.token)
    || typeof body.device_token_id !== 'string' || !UUID_RE.test(body.device_token_id)
    || typeof body.label !== 'string') {
    return { ok: false, refusal: transportRefusal(kind, 'upstream') }
  }
  let label = body.label.replaceAll(body.token, '***')
  if (pollSecret) label = label.replaceAll(pollSecret, '***')
  const fresh: StoredCredential = {
    schema: 1,
    token: body.token,
    deviceTokenId: body.device_token_id,
    label,
    connectedAt: deps.now().toISOString(),
  }
  let replaced = false
  try {
    statSync(credentialPath())
    replaced = true
  } catch { /* no previous credential */ }
  const previous = replaced ? loadCredential() : null
  try {
    atomicWriteFileSync(credentialPath(), JSON.stringify(fresh) + '\n', { mode: 0o600 })
  } catch {
    // Redeemed on the publishing side, not stored here: the owner revokes it by this id on the account page.
    logger.error({ deviceTokenId: fresh.deviceTokenId }, 'agent package credential redeemed but not stored; revoke this device token on the account page')
    return { ok: false, refusal: { status: 500, body: { error: 'credential_store_failed' } } }
  }
  return { ok: true, view: viewOf(fresh), replaced, replacedDeviceTokenId: previous?.deviceTokenId ?? null }
}

async function catalogAt(origin: string | null, deps: CallDeps): Promise<CatalogResult> {
  const c = loadCredential()
  if (c === null) return { ok: false, refusal: { status: 409, body: { error: 'not_connected' } } }
  if (origin === null) return { ok: false, refusal: transportRefusal('package', 'not_configured') }
  const x = await exchange(origin + CATALOG_PATH, {
    method: 'GET',
    headers: { authorization: `Bearer ${c.token}` },
  }, REQUEST_TIMEOUT_MS, CATALOG_MAX_BYTES, deps)
  if (!x.ok) return { ok: false, refusal: transportRefusal('package', x.reason) }
  const body = parseJson(x.bytes)
  if (x.status !== 200) return { ok: false, refusal: refusalFor('package', x.status, x.headers, body) }
  if (!isPlainObject(body)) return { ok: false, refusal: transportRefusal('package', 'upstream') }
  // T4: the only place an A-side body goes out unchanged; never with our token in it.
  if (JSON.stringify(body).includes(c.token)) return { ok: false, refusal: transportRefusal('package', 'upstream') }
  return { ok: true, catalog: body }
}

async function downloadAt(origin: string | null, slug: string, ownVersion: string, deps: CallDeps): Promise<DownloadResult> {
  const c = loadCredential()
  if (c === null) return { ok: false, refusal: { status: 409, body: { error: 'not_connected' } } }
  if (origin === null) return { ok: false, refusal: transportRefusal('package', 'not_configured') }
  const x = await exchange(origin + DOWNLOAD_PATH, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json', 'x-marveen-version': ownVersion },
    body: JSON.stringify({ slug }),
  }, REQUEST_TIMEOUT_MS, MAX_DELIVERY_BYTES, deps)
  if (!x.ok) return { ok: false, refusal: transportRefusal('package', x.reason) }
  if (x.status !== 200) return { ok: false, refusal: refusalFor('package', x.status, x.headers, parseJson(x.bytes)) }
  return { ok: true, bytes: new Uint8Array(x.bytes) }
}

// ---------------------------------------------------------------------------
// INSTALLER20-1229: the public list and the link approved in the browser
// ---------------------------------------------------------------------------

/** The picture's address: our origin, the picture call and its three fields, nothing else; otherwise no picture. */
function pictureUrl(raw: unknown, origin: string): string | null {
  if (typeof raw !== 'string' || raw.length > 512 || !raw.startsWith(PICTURE_PATH + '?')) return null
  let u: URL
  try { u = new URL(raw, origin) } catch { return null }
  if (u.origin !== origin || u.pathname !== PICTURE_PATH || u.hash !== '') return null
  return [...u.searchParams.keys()].sort().join() === 'exp,sig,slug' ? u.href : null
}

function bothLanguages(v: unknown, max: number): { hu: string; en: string } | null {
  if (!isPlainObject(v)) return null
  const { hu, en } = v
  const ok = (x: unknown): x is string => typeof x === 'string' && x.trim() !== '' && x.length <= max
  return ok(hu) && ok(en) ? { hu, en } : null
}

async function publicListAt(origin: string | null, deps: CallDeps): Promise<PublicListResult> {
  if (origin === null) return { ok: false, refusal: transportRefusal('package', 'not_configured') }
  const x = await exchange(origin + PUBLIC_LIST_PATH, { method: 'GET' }, REQUEST_TIMEOUT_MS, CATALOG_MAX_BYTES, deps)
  if (!x.ok) return { ok: false, refusal: transportRefusal('package', x.reason) }
  const body = parseJson(x.bytes)
  if (x.status !== 200) return { ok: false, refusal: refusalFor('package', x.status, x.headers, body) }
  if (!isPlainObject(body) || !Array.isArray(body.packages)) return { ok: false, refusal: transportRefusal('package', 'upstream') }
  const packages: PublicPackage[] = []
  for (const p of body.packages) {
    if (!isPlainObject(p) || typeof p.slug !== 'string' || !SLUG_RE.test(p.slug)) continue
    const name = bothLanguages(p.name, 120)
    const summary = bothLanguages(p.summary, 500)
    if (name && summary) packages.push({ slug: p.slug, name, summary, image: pictureUrl(p.image, origin) })
  }
  return { ok: true, packages }
}

const APPROVED_GRACE_MS = 2 * 60_000

/** The one open request of this process. It is not written to disk: after a restart the owner asks for a new one. */
interface OpenLink {
  requestId: string
  secret: string
  userCode: string
  expiresAtMs: number
  intervalMs: number
  lastPollMs: number
  /** The publishing side said the code is over; the next start renews this same request. */
  expired: boolean
}

function makeBrowserLink(origin: string | null): Pick<Remote, 'linkStart' | 'linkPoll' | 'linkCancel'> {
  let open: OpenLink | null = null
  let starting: Promise<LinkResult> | null = null
  let polling: Promise<LinkResult> | null = null

  const pendingView = (l: OpenLink): LinkResult => ({
    ok: true,
    link: { status: 'pending', requestId: l.requestId, userCode: l.userCode, expiresAt: new Date(l.expiresAtMs).toISOString() },
  })

  function post(path: string, body: Record<string, string>, deps: CallDeps): Promise<Exchange> {
    return exchange(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, REDEEM_TIMEOUT_MS, ERROR_BODY_MAX_BYTES, deps)
  }

  async function start(label: string, deps: CallDeps): Promise<LinkResult> {
    const old = open
    // An approval given in the last seconds is still handed out for two minutes; our clock alone must not cut it off.
    if (old && !old.expired && deps.now().getTime() < old.expiresAtMs + APPROVED_GRACE_MS) return pendingView(old)
    // Renewed with its own secret the request keeps its id: whoever registers comes back from the confirmation mail to
    // the same approval address. A request that cannot be renewed (404) gives way to a new one.
    let x = old ? await post(LINK_REQUEST_PATH, { request_id: old.requestId, poll_secret: old.secret }, deps) : null
    if (x === null || (x.ok && x.status === 404)) x = await post(LINK_REQUEST_PATH, { label }, deps)
    if (!x.ok) return { ok: false, refusal: transportRefusal('link', x.reason) }
    const b = parseJson(x.bytes)
    if (x.status !== 200) return { ok: false, refusal: refusalFor('link', x.status, x.headers, b) }
    if (!isPlainObject(b) || typeof b.request_id !== 'string' || !UUID_RE.test(b.request_id)
      || typeof b.poll_secret !== 'string' || !LINK_SECRET_RE.test(b.poll_secret)
      || typeof b.user_code !== 'string' || !USER_CODE_RE.test(b.user_code)
      || typeof b.expires_in !== 'number' || !(b.expires_in > 0 && b.expires_in <= RETRY_AFTER_MAX_S)
      || typeof b.interval !== 'number' || !(b.interval >= 1 && b.interval <= 60)) {
      return { ok: false, refusal: transportRefusal('link', 'upstream') }
    }
    const fresh: OpenLink = {
      requestId: b.request_id,
      secret: b.poll_secret,
      userCode: b.user_code,
      expiresAtMs: deps.now().getTime() + b.expires_in * 1000,
      intervalMs: b.interval * 1000,
      lastPollMs: 0,
      expired: false,
    }
    open = fresh
    return pendingView(fresh)
  }

  async function poll(l: OpenLink, deps: CallDeps): Promise<LinkResult> {
    l.lastPollMs = deps.now().getTime()
    const x = await post(LINK_POLL_PATH, { request_id: l.requestId, poll_secret: l.secret }, deps)
    const forget = () => { if (open === l) open = null }
    if (!x.ok) return { ok: false, refusal: transportRefusal('link', x.reason) }
    const b = parseJson(x.bytes)
    if (x.status === 404) { forget(); return { ok: true, link: { status: 'expired' } } }
    if (x.status !== 200) return { ok: false, refusal: refusalFor('link', x.status, x.headers, b) }
    const status = isPlainObject(b) ? b.status : undefined
    // "pending" long after the end would keep the page waiting for good: past the grace time the code is over.
    if (status === 'pending' && deps.now().getTime() < l.expiresAtMs + APPROVED_GRACE_MS) return pendingView(l)
    if (status === 'pending' || status === 'expired') { l.expired = true; return { ok: true, link: { status: 'expired' } } }
    if (status === 'denied') { forget(); return { ok: true, link: { status: 'denied' } } }
    if (status !== 'approved') return { ok: false, refusal: transportRefusal('link', 'upstream') }
    // The token is handed out once, so it is stored even if the page was closed meanwhile: the owner approved it. Not
    // when the request was cancelled while the answer was on its way, nor over an account connected in the meantime.
    const cancelled = open?.requestId !== l.requestId
    if (!cancelled) open = null
    const held = loadCredential()
    if (cancelled || held !== null) {
      const id = isPlainObject(b) && typeof b.device_token_id === 'string' && UUID_RE.test(b.device_token_id) ? b.device_token_id : null
      logger.warn({ deviceTokenId: id }, 'agent package link approved too late, not stored; revoke this device token on the account page')
      return { ok: true, link: held !== null ? { status: 'connected', view: viewOf(held) } : { status: 'none' } }
    }
    const r = storeRedeemed('link', b, deps, l.secret)
    return r.ok ? { ok: true, link: { status: 'connected', view: r.view } } : r
  }

  return {
    async linkStart(label, deps) {
      if (origin === null) return { ok: false, refusal: transportRefusal('link', 'not_configured') }
      starting ??= start(label, deps).finally(() => { starting = null })
      return starting
    },
    async linkPoll(deps) {
      if (polling) return polling
      const l = open
      if (l === null) return { ok: true, link: { status: 'none' } }
      // Connected meanwhile with a typed code: this request is not asked about any more, so no token is handed out for it.
      const held = loadCredential()
      if (held !== null) { open = null; return { ok: true, link: { status: 'connected', view: viewOf(held) } } }
      if (l.expired) return { ok: true, link: { status: 'expired' } }
      // Two open pages ask twice as often; the publishing side is asked at its own pace.
      if (deps.now().getTime() - l.lastPollMs < l.intervalMs) return pendingView(l)
      polling = poll(l, deps).finally(() => { polling = null })
      return polling
    },
    linkCancel() { open = null },
  }
}

/** A Remote bound to `origin`. Only an https origin with nothing after it is used; any other answers not_configured. */
export function makeRemote(origin: string): Remote {
  const o = checkedOrigin(origin)
  return {
    redeem: (code, deps) => redeemAt(o, code, deps),
    catalog: (deps) => catalogAt(o, deps),
    download: (slug, ownVersion, deps) => downloadAt(o, slug, ownVersion, deps),
    publicList: (deps) => publicListAt(o, deps),
    ...makeBrowserLink(o),
    configured: () => o !== null,
    origin: () => o,
  }
}
