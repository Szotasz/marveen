// GROMZOOWNERQR1030: the dashboard's client for marveen-mxd's dash.sock, and the
// owner QR codes built from it (first registration + a new phone's login).
//
// dash.sock (marveen-mxd src/dash.rs, src/main.rs serve_conn) is newline-delimited
// JSON over a Unix socket: one request line -> one reply line. mxd checks the
// peer uid against its configured dashboard user and answers anyone else with
// {"ok":false,"error":"forbidden"}.
//
// THE SECRETS. owner_invite returns `owner_secret` (registers the owner's account)
// and owner_login_code returns `login_secret` (`mol_...`, signs a new app in to the
// existing owner account). Each one is a live credential for the owner's chat
// account, issued by the controller and rate-limited there. Therefore, in this
// module and in its route:
//   - a secret is never logged, never put in an error, never stored, never cached;
//   - it leaves this module only inside the `uri` of an OwnerQr;
//   - every failure is reported as a fixed code, never with reply bytes in it.
// Each call to owner_invite / owner_login_code spends a real, rate-limited issue on
// the live controller: tests must use a fake socket (see the VITEST guard below).

import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readEnvFile } from '../env.js'
import { logger } from '../logger.js'

/** mxd's dash.sock where the installers put it (the agent.sock sibling, see
 *  agent-extra-channels.ts MXD_AGENT_SOCK_DEFAULT). mxd's socket_dir has no default
 *  of its own (config.rs): this is the packaged layout. */
export const MXD_DASH_SOCK_DARWIN = '/Library/Application Support/Marveen/mxd-run/dash.sock'
export const MXD_DASH_SOCK_LINUX = '/run/marveen-mxd/dash.sock'
export const MXD_DASH_SOCK_DEFAULT = process.platform === 'darwin' ? MXD_DASH_SOCK_DARWIN : MXD_DASH_SOCK_LINUX

/** One request -> one reply within this many ms, or the call fails with `timeout`. */
export const MXD_DASH_TIMEOUT_MS = 5_000
/** The longest reply line accepted. mxd's replies here are a few hundred bytes. */
export const MXD_DASH_MAX_REPLY = 64 * 1024

/** Where to reach dash.sock: MXD_DASH_SOCK in the install's .env (read per call:
 *  launchd does not pass .env into process.env), else the platform default. */
export function resolveMxdDashSock(): string {
  const v = (readEnvFile(['MXD_DASH_SOCK'])['MXD_DASH_SOCK'] ?? '').trim()
  return v || MXD_DASH_SOCK_DEFAULT
}

export type MxdDashFailure =
  | 'not_running' // no socket, or nobody listening
  | 'no_access' // the socket exists but this user may not open it
  | 'timeout'
  | 'oversized' // the reply line is longer than MXD_DASH_MAX_REPLY
  | 'malformed' // not one JSON object
  | 'closed' // the connection ended before a full line
  | 'io'
  | 'test_guard' // a test reached for the real socket
  | 'bad_token' // MXDHARDEN1213 (4): mxd refused dash.sock's token twice, the second time after a fresh read

/** A transport failure. The message is the code only: never reply bytes. */
export class MxdDashError extends Error {
  readonly code: MxdDashFailure
  constructor(code: MxdDashFailure) {
    super(`mxd dash.sock: ${code}`)
    this.name = 'MxdDashError'
    this.code = code
  }
}

export interface MxdDashOptions {
  socketPath?: string
  timeoutMs?: number
  maxReply?: number
}

export type MxdDashReply = Record<string, unknown>
export type MxdDashRequest = { verb: string } & Record<string, unknown>
export type MxdDashCall = (request: MxdDashRequest) => Promise<MxdDashReply>

// ---------------------------------------------------------------------------
// MXDHARDEN1213 (4): dash.sock's own token, the TRANSITIONAL step.
//
// mxd writes a new random token at every start to <sockdir>/tokens/.dash.token (marveen-mxd agent_tokens.rs
// DASH_FILE), before it binds dash.sock. A connection whose FIRST line is {"verb":"auth","token":...} with that token
// is answered {"ok":true}; a wrong token is bad_token and the connection is closed. A connection without the auth is
// still served in this step, but mxd counts and logs it (status.dash_tokenless); a later release refuses it.
//
// So the client, per call (Samu 97313 2, 97341):
//   - reads the token FRESH from the file on every call, never keeps it in memory (mxd re-issues it at every start);
//   - no readable file (an older mxd writes none): the call goes without auth;
//   - bad_token: the file is read again and the call tried ONCE more (an mxd restart between the read and the
//     connect), then it fails with bad_token;
//   - exactly unknown_verb on the auth (an mxd before the auth verb, which closes the connection): ONE new connection
//     without auth. Any other answer to the auth (the uid check's forbidden) is the call's answer, with no retry;
//   - each fallback is logged once per process, on the change (and again when the auth works after one);
//   - the token goes into the auth line only: never into a log line, an error, or a return value.
// The closing step removes both fallbacks (no file, unknown_verb).

/** The token file's name in mxd's tokens dir (marveen-mxd agent_tokens.rs DASH_FILE). */
export const MXD_DASH_TOKEN_FILE = '.dash.token'

/** Where mxd writes dash.sock's token: the `tokens` dir beside the socket. */
export function mxdDashTokenPath(socketPath: string): string {
  return join(dirname(socketPath), 'tokens', MXD_DASH_TOKEN_FILE)
}

/** mxd's tokens are 32 random bytes in unpadded base64url (43 characters); a little room either way. */
const DASH_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/

/** The token as the file holds it now, or null (no file, unreadable, or not a token's shape). Read per call. */
export function readMxdDashToken(path: string): string | null {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const t = raw.trim()
  return DASH_TOKEN_RE.test(t) ? t : null
}

/** How this process last reached dash.sock: with the token, without a token file, or past an mxd without auth. */
export type MxdDashAuthState = 'auth' | 'no_token' | 'old_mxd'
let dashAuthState: MxdDashAuthState | null = null

function noteDashAuth(state: MxdDashAuthState, tokenPath: string): void {
  if (state === dashAuthState) return
  const before = dashAuthState
  dashAuthState = state
  if (state === 'no_token') {
    logger.warn({ tokenPath }, 'mxd dash.sock: no readable token file, calling without auth (transitional; a later mxd refuses this)')
  } else if (state === 'old_mxd') {
    logger.warn('mxd dash.sock: this mxd has no auth verb (unknown_verb), calling without auth (transitional)')
  } else if (before !== null) {
    logger.info('mxd dash.sock: calling with the token again')
  }
}

/** Tests only: the last state, and a reset so each test starts from "nothing logged yet". */
export function mxdDashAuthStateForTest(): MxdDashAuthState | null {
  return dashAuthState
}
export function resetMxdDashAuthStateForTest(): void {
  dashAuthState = null
}

/**
 * Sends ONE request to dash.sock and reads ONE reply line (after the auth line and its answer, when there is a token).
 * Resolves with the parsed reply object (ok:true or ok:false alike); rejects only with an MxdDashError.
 */
export async function mxdDashCall(request: MxdDashRequest, opts: MxdDashOptions = {}): Promise<MxdDashReply> {
  const socketPath = opts.socketPath ?? resolveMxdDashSock()
  const timeoutMs = opts.timeoutMs ?? MXD_DASH_TIMEOUT_MS
  const maxReply = opts.maxReply ?? MXD_DASH_MAX_REPLY
  // A unit test must never mint a real owner secret on the live controller: the
  // installed paths are refused under vitest whatever the caller passed.
  if (process.env.VITEST && (socketPath === MXD_DASH_SOCK_DARWIN || socketPath === MXD_DASH_SOCK_LINUX)) {
    throw new MxdDashError('test_guard')
  }
  const tokenPath = mxdDashTokenPath(socketPath)
  const plain = async (): Promise<MxdDashReply> => {
    const r = await dashExchange(socketPath, request, null, timeoutMs, maxReply)
    if (!('reply' in r)) throw new MxdDashError('io') // unreachable: no auth line, no auth answer
    return r.reply
  }
  for (let attempt = 0; ; attempt++) {
    const token = readMxdDashToken(tokenPath)
    if (token === null) {
      noteDashAuth('no_token', tokenPath)
      return plain()
    }
    const r = await dashExchange(socketPath, request, token, timeoutMs, maxReply)
    if ('reply' in r) {
      if (r.authed) noteDashAuth('auth', tokenPath)
      return r.reply
    }
    if (r.refused === 'unknown_verb') {
      noteDashAuth('old_mxd', tokenPath)
      return plain()
    }
    // bad_token: mxd re-issued the token (a restart) after the read. One fresh read and one more try.
    if (attempt >= 1) throw new MxdDashError('bad_token')
  }
}

type DashExchange =
  | { reply: MxdDashReply, authed: boolean }
  | { refused: 'bad_token' | 'unknown_verb' }

/** One connection: the auth line first when there is a token, then the request. */
function dashExchange(socketPath: string, request: MxdDashRequest, token: string | null, timeoutMs: number, maxReply: number): Promise<DashExchange> {
  return new Promise<DashExchange>((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []
    let total = 0
    // The next reply line is the request's (no token, or the auth was answered ok).
    let authed = token === null
    const sock = net.createConnection({ path: socketPath })
    const finish = (err: MxdDashError | null, value?: DashExchange) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      // Drop the buffered bytes: a reply may carry a secret.
      chunks.length = 0
      if (err) reject(err)
      else resolve(value as DashExchange)
    }
    const timer = setTimeout(() => finish(new MxdDashError('timeout')), timeoutMs)
    sock.on('connect', () => {
      sock.write(JSON.stringify(token === null ? request : { verb: 'auth', token }) + '\n')
    })
    sock.on('data', (c: Buffer) => {
      if (settled) return
      const nl = c.indexOf(0x0a)
      const take = nl === -1 ? c : c.subarray(0, nl)
      total += take.length
      if (total > maxReply) return finish(new MxdDashError('oversized'))
      chunks.push(take)
      if (nl === -1) return
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return finish(new MxdDashError('malformed'))
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return finish(new MxdDashError('malformed'))
      }
      const reply = parsed as MxdDashReply
      if (authed) return finish(null, { reply, authed: token !== null })
      // The auth's answer.
      chunks.length = 0
      total = 0
      if (reply.ok === true) {
        authed = true
        sock.write(JSON.stringify(request) + '\n')
        return
      }
      if (reply.error === 'bad_token' || reply.error === 'unknown_verb') return finish(null, { refused: reply.error })
      // Any other refusal (the uid check's forbidden) is the call's answer, as it was before the auth.
      finish(null, { reply, authed: false })
    })
    sock.on('end', () => finish(new MxdDashError('closed')))
    sock.on('close', () => finish(new MxdDashError('closed')))
    sock.on('error', (e: NodeJS.ErrnoException) => {
      const code = e.code === 'ENOENT' || e.code === 'ECONNREFUSED' || e.code === 'ENOTDIR'
        ? 'not_running'
        : e.code === 'EACCES' || e.code === 'EPERM'
          ? 'no_access'
          : 'io'
      finish(new MxdDashError(code))
    })
  })
}

// ---------------------------------------------------------------------------
// Owner QR codes

export type OwnerQrKind = 'join' | 'login'

export interface OwnerQr {
  kind: OwnerQrKind
  /** The app's QR content. The ONLY place the secret appears. */
  uri: string
  expires_in: number
}

export type OwnerQrResult = { ok: true, qr: OwnerQr } | { ok: false, code: string, retryAfter?: number }

/** The controller's login-secret prefix (marveen-mxd controller.rs OWNER_LOGIN_PREFIX,
 *  the app's JoinLink.loginSecretPrefix). */
export const OWNER_LOGIN_PREFIX = 'mol_'

/**
 * owner_invite refusals that mean "the owner seat is taken, or an invite is
 * already out" (marveen-matrix-server service.ts ownerInvite: once someone owns the
 * seat, AND while an earlier invite is live, the answer is owner_invite_already_issued;
 * owner_invite_used is in mxd's pass-through list too). Then the way in is the
 * owner's login code.
 */
export const OWNER_INVITE_FALLBACK_CODES: readonly string[] = ['owner_invite_already_issued', 'owner_invite_used']

/**
 * The app's QR URI (gromzo-ios-owner RegistrationKit/Sources/RegistrationKit/JoinLink.swift:3-4):
 *   join:  marveen://join?v=1&hs=<https origin>&t=<owner secret>
 *   login: marveen://login?v=1&hs=<https origin>&s=<mol_ login secret>
 * The values are percent-encoded, as in the app's own tests (JoinLinkTests.swift).
 */
export function buildOwnerQrUri(kind: OwnerQrKind, homeserver: string, secret: string): string {
  const hs = encodeURIComponent(homeserver.replace(/\/+$/, ''))
  const s = encodeURIComponent(secret)
  return kind === 'join'
    ? `marveen://join?v=1&hs=${hs}&t=${s}`
    : `marveen://login?v=1&hs=${hs}&s=${s}`
}

/** An https origin with nothing after the host (the app refuses anything else). */
function homeserverOk(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 256) return false
  let u: URL
  try { u = new URL(v) } catch { return false }
  return u.protocol === 'https:' && !u.username && !u.password && (u.pathname === '/' || u.pathname === '')
    && !u.search && !u.hash && v.replace(/\/+$/, '') === u.origin
}

/** mxd's own rule for a secret (controller.rs qr_answer), plus the kind's prefix rule. */
function secretOk(kind: OwnerQrKind, v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 256 || !/^[\x21-\x7e]+$/.test(v)) return false
  const isLogin = v.startsWith(OWNER_LOGIN_PREFIX) && v.length > OWNER_LOGIN_PREFIX.length
  return kind === 'login' ? isLogin : !v.startsWith(OWNER_LOGIN_PREFIX)
}

/** An mxd error code, passed on only when it is a plain code (mxd's code_ok rule). */
export function errorCode(reply: MxdDashReply): string {
  const e = reply.error
  return typeof e === 'string' && /^[a-z0-9_]{1,40}$/.test(e) ? e : 'refused'
}

function qrFrom(kind: OwnerQrKind, reply: MxdDashReply): OwnerQrResult {
  const field = kind === 'join' ? 'owner_secret' : 'login_secret'
  const secret = reply[field]
  const exp = reply.expires_in
  if (!homeserverOk(reply.homeserver) || !secretOk(kind, secret)
      || typeof exp !== 'number' || !Number.isInteger(exp) || exp <= 0) {
    return { ok: false, code: 'bad_reply' }
  }
  return { ok: true, qr: { kind, uri: buildOwnerQrUri(kind, reply.homeserver, secret), expires_in: exp } }
}

/**
 * The owner's QR code: the first registration's join code while the owner seat is
 * free; once it is taken (or an invite is already out), the login code for a new
 * phone. A login code refused with no_owner after an "already issued" invite means
 * an unused invite is still live (10 minutes on the controller): `invite_outstanding`.
 */
export async function requestOwnerQr(call: MxdDashCall): Promise<OwnerQrResult> {
  const inv = await call({ verb: 'owner_invite' })
  if (inv.ok === true) return qrFrom('join', inv)
  const invCode = errorCode(inv)
  if (!OWNER_INVITE_FALLBACK_CODES.includes(invCode)) return { ok: false, code: invCode }
  const login = await call({ verb: 'owner_login_code' })
  if (login.ok === true) return qrFrom('login', login)
  const loginCode = errorCode(login)
  // GROMZORESETWAIT1031: the identity reset lock says when it ends (mxd passes the controller's
  // retry_after, seconds); only a whole number in 1..86400 is kept.
  const wait = login.retry_after
  if (loginCode === 'identity_reset_in_progress' && typeof wait === 'number' && Number.isInteger(wait) && wait >= 1 && wait <= 86_400) {
    return { ok: false, code: loginCode, retryAfter: wait }
  }
  return { ok: false, code: loginCode === 'no_owner' ? 'invite_outstanding' : loginCode }
}

// ---------------------------------------------------------------------------
// GROMZOAGENTPICK1101: the owner's agents on Gromzo, through mxd's dash.sock agent verbs (marveen-mxd
// main.rs Dash::reply, mxd #37). Measured from the mxd source (main 405d483):
//   agent_add {slug, name}  -> {ok, consent_id, expires_in}: a consent request in the owner's app; nothing
//                              is written before the owner approves.
//   agent_add_check {id}    -> {ok, state} while pending / refused / expired / used; once approved mxd uses
//                              the consent (its slug comes from the controller, consent_mismatch otherwise),
//                              adds the agent and answers {ok, state: "added", slug, restart: true}, then
//                              reloads itself.
//   agent_remove {slug}     -> {ok, restart: true}, then mxd reloads; unknown_agent when it is not listed.
// The dashboard never writes mxd's config.toml: only these verbs.

/** mxd's slug rule (agents_store slug_ok); the dashboard checks it before any call. */
export const MXD_AGENT_SLUG_RE = /^[a-z0-9-]{1,32}$/
/** A consent id as the controller issues it: printable, no spaces, bounded. */
const CONSENT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/

export type AgentAddResult = { ok: true, consentId: string, expiresIn: number } | { ok: false, code: string }
export type AgentConsentState = 'pending' | 'refused' | 'expired' | 'used'
export type AgentAddCheckResult =
  | { ok: true, state: AgentConsentState }
  | { ok: true, state: 'added', slug: string }
  | { ok: false, code: string }
export type AgentRemoveResult = { ok: true } | { ok: false, code: string }

/** Asks the owner (in the app) to approve `slug` on Gromzo. */
export async function requestAgentAdd(call: MxdDashCall, slug: string, name: string): Promise<AgentAddResult> {
  if (!MXD_AGENT_SLUG_RE.test(slug) || !name.trim() || name.length > 64) return { ok: false, code: 'bad_request' }
  const r = await call({ verb: 'agent_add', slug, name })
  if (r.ok !== true) {
    const code = errorCode(r)
    // GTWOMACHNAME1231: other_install, beside name_taken only: the name is an agent's of another machine of this
    // account. An older mxd never sends it.
    return { ok: false, code: code === 'name_taken' && r.other_install === true ? 'name_taken_elsewhere' : code }
  }
  const id = r.consent_id
  const exp = r.expires_in
  if (typeof id !== 'string' || !CONSENT_ID_RE.test(id) || typeof exp !== 'number' || !Number.isInteger(exp) || exp <= 0) {
    return { ok: false, code: 'bad_reply' }
  }
  return { ok: true, consentId: id, expiresIn: exp }
}

/** The consent's state; when it was approved, mxd adds the agent in the same call and names its slug. */
export async function checkAgentAdd(call: MxdDashCall, consentId: string): Promise<AgentAddCheckResult> {
  if (!CONSENT_ID_RE.test(consentId)) return { ok: false, code: 'bad_request' }
  const r = await call({ verb: 'agent_add_check', id: consentId })
  if (r.ok !== true) return { ok: false, code: errorCode(r) }
  const state = r.state
  if (state === 'added') {
    return typeof r.slug === 'string' && MXD_AGENT_SLUG_RE.test(r.slug) ? { ok: true, state: 'added', slug: r.slug } : { ok: false, code: 'bad_reply' }
  }
  if (state === 'pending' || state === 'refused' || state === 'expired' || state === 'used') return { ok: true, state }
  return { ok: false, code: 'bad_reply' }
}

/** Takes `slug` off mxd's agent list (mxd reloads, and only that agent stops). */
export async function requestAgentRemove(call: MxdDashCall, slug: string): Promise<AgentRemoveResult> {
  if (!MXD_AGENT_SLUG_RE.test(slug)) return { ok: false, code: 'bad_request' }
  const r = await call({ verb: 'agent_remove', slug })
  return r.ok === true ? { ok: true } : { ok: false, code: errorCode(r) }
}

// GROMZOAGENTPICK1101 (Samu 64526): the agent's picture, through mxd's agent_avatar verb (marveen-mxd main.rs
// AgentCtl::avatar): {slug, image: base64 of the PNG/JPEG bytes} -> {ok, applied} (applied: set on the running
// agent now; otherwise at its next start). Errors: bad_request, bad_image, rate_limited (one per slug per minute),
// unknown_agent.
/** pending (MXDAVATARAPPLY1101): mxd stored the picture while its agents were still starting, and sets it itself once
 *  they run (and at every later start). An older mxd never sends it, so its absence keeps the try-again path. */
export type AgentAvatarResult = { ok: true, applied: boolean, pending: boolean } | { ok: false, code: string }

export async function requestAgentAvatar(call: MxdDashCall, slug: string, bytes: Buffer): Promise<AgentAvatarResult> {
  if (!MXD_AGENT_SLUG_RE.test(slug) || bytes.length === 0) return { ok: false, code: 'bad_request' }
  const r = await call({ verb: 'agent_avatar', slug, image: bytes.toString('base64') })
  return r.ok === true ? { ok: true, applied: r.applied === true, pending: r.applied !== true && r.pending === true } : { ok: false, code: errorCode(r) }
}

// AGENTCREATEPR3-1119: the owner's decisions through mxd (GROMZODONTES1030, marveen-mxd src/decisions.rs; the verbs came
// with mxd 84ef8fe). The dashboard posts an approval row, the owner answers it from a signed Gromzo device, and the
// gate spends the approval once. mxd computes the row's hash itself (F1); a consume names the kind, the hash and the gate.
const DECISION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const DECISION_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/
const DECISION_HASH_RE = /^[0-9a-f]{64}$/

/** Can this mxd take decisions? A decision_get of a random id (Samu 81756, 3): an unknown id means the verb exists
 *  (ready); unknown_verb is an mxd older than the decisions verbs (old_mxd: the adapter stays off, loudly); anything
 *  else, a socket error or a timeout is "not reachable now" (unavailable), never "old". Asked before every post. */
export type DecisionsCapability = 'ready' | 'old_mxd' | 'unavailable'
export async function probeDecisions(call: MxdDashCall): Promise<DecisionsCapability> {
  return (await probeDecisionsAccepts(call)).cap
}
/** GDECSTALECORE1218 (Samu 45733 2, marveen-mxd #149): the same probe, and whether decision_post takes the row's own
 *  expiry and the card's attachment (GAPPRDETSRV1223): every decision_get answer of an mxd that does names them in
 *  "accepts". An older mxd never gets such a field (its dash.sock refuses an unknown field). */
export async function probeDecisionsAccepts(call: MxdDashCall): Promise<{ cap: DecisionsCapability, expiresIn: boolean, detail: boolean }> {
  try {
    const r = await call({ verb: 'decision_get', id: `probe-${randomBytes(8).toString('hex')}` })
    const takes = (field: string): boolean => Array.isArray(r.accepts) && r.accepts.includes(field)
    const ready = { cap: 'ready', expiresIn: takes('expires_in'), detail: takes('detail') } as const
    if (r.ok === true) return ready
    const code = errorCode(r)
    if (code === 'unknown_id') return ready
    if (code === 'unknown_verb') return { cap: 'old_mxd', expiresIn: false, detail: false }
    return { cap: 'unavailable', expiresIn: false, detail: false }
  } catch {
    return { cap: 'unavailable', expiresIn: false, detail: false }
  }
}

/** mxd's range for a dashboard row's own expiry (decisions.rs EXPIRES_IN_MIN_S, and KEEP_OPEN_S for these kinds). */
export const DECISION_EXPIRES_IN_MIN_S = 60
export const DECISION_EXPIRES_IN_MAX_S = 7 * 24 * 3600

export type DecisionPostResult = { ok: true, hash: string } | { ok: false, code: string }
/** Posts an approval row (options: mxd's own approve/reject). The reply's hash is mxd's, over the canonical row.
 *  expiresIn (seconds, GDECSTALECORE1218): the row's own open time, sent only to an mxd that names it in "accepts".
 *  detail (GAPPRDETSRV1223): the card's attachment, on the same terms; fields then hold its detail_sha256. */
export async function postDecision(call: MxdDashCall, id: string, kind: string, fields: Record<string, string>, expiresIn?: number, detail?: Buffer): Promise<DecisionPostResult> {
  const keys = Object.keys(fields)
  if (!DECISION_ID_RE.test(id) || !DECISION_KEY_RE.test(kind) || keys.length === 0 || keys.length > 12 || !keys.every((k) => DECISION_KEY_RE.test(k))) return { ok: false, code: 'bad_request' }
  if (expiresIn !== undefined && !(Number.isSafeInteger(expiresIn) && expiresIn >= DECISION_EXPIRES_IN_MIN_S && expiresIn <= DECISION_EXPIRES_IN_MAX_S)) return { ok: false, code: 'bad_request' }
  const r = await call({
    verb: 'decision_post', id, row: 'approval', kind, fields,
    ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
    ...(detail === undefined ? {} : { detail: detail.toString('base64') }),
  })
  if (r.ok !== true) return { ok: false, code: errorCode(r) }
  return typeof r.hash === 'string' && DECISION_HASH_RE.test(r.hash) ? { ok: true, hash: r.hash } : { ok: false, code: 'bad_reply' }
}

export type DecisionGetResult =
  | { ok: true, state: 'open', hash: string }
  | { ok: true, state: 'answered', choice: string, consumed: boolean, hash: string }
  | { ok: true, state: 'expired', hash: string }
  | { ok: false, code: string }
/** The row's state, from mxd's store only (a posted field never makes it decided). */
export async function getDecision(call: MxdDashCall, id: string): Promise<DecisionGetResult> {
  if (!DECISION_ID_RE.test(id)) return { ok: false, code: 'bad_request' }
  const r = await call({ verb: 'decision_get', id })
  if (r.ok !== true) return { ok: false, code: errorCode(r) }
  if (typeof r.hash !== 'string' || !DECISION_HASH_RE.test(r.hash)) return { ok: false, code: 'bad_reply' }
  if (r.state === 'open') return { ok: true, state: 'open', hash: r.hash }
  // GDASHREPOSTEXPIRED1220 (Ábel 106334): mxd closed the row unanswered (its own expiry; a withdrawal runs as one)
  if (r.state === 'expired') return { ok: true, state: 'expired', hash: r.hash }
  if (r.state === 'answered' && typeof r.choice === 'string') return { ok: true, state: 'answered', choice: r.choice, consumed: r.consumed === true, hash: r.hash }
  return { ok: false, code: 'bad_reply' }
}

export type DecisionConsumeResult = { ok: true } | { ok: false, code: string }
/** Spends one approval of [kind] whose row hashes to [hash], for [gate]; once. */
export async function consumeDecision(call: MxdDashCall, kind: string, hash: string, gate: string): Promise<DecisionConsumeResult> {
  if (!DECISION_KEY_RE.test(kind) || !DECISION_KEY_RE.test(gate) || !DECISION_HASH_RE.test(hash)) return { ok: false, code: 'bad_request' }
  const r = await call({ verb: 'decision_consume', kind, hash, gate })
  return r.ok === true ? { ok: true } : { ok: false, code: errorCode(r) }
}
