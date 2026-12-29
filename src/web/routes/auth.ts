// Dashboard browser-login endpoints.
//
// All of these are OPTIONAL: with zero dashboard_users rows the gate behaves
// exactly like the token-only mode and only /api/auth/status is meaningful
// (setup_required:true). Login enforcement becomes available -- never required,
// the bearer token always works -- once the operator creates a user.
//
// The bearer token creates the FIRST user, so there is never an unauthenticated
// first-run setup page (which would be a claim-the-admin race on loopback).
// Resetting a password without the current one is NOT reachable over HTTP: the
// owner's recovery path is the machine-local CLI, npm run dashboard-user --
// reset-password <username> (DEVKEYMINT1022).
// Once a user exists, issuing credentials and adding or removing users take the
// owner's session instead (mayActAsOwner, DEVKEYMINT1022; the first login and the first
// device stay on the first-run setup, mayActAsOwnerOrFirstRun, OWNERGATE4-1104).
//
// Principal discipline: every handler that grants or removes access checks the
// caller's auth kind against an EXPLICIT allowlist. Only 'token' and 'session'
// can reach these paths today (federation tokens are endpoint-scoped inside
// resolveAuth and never resolve here), but the allowlists exist so any future
// AuthResult kind -- e.g. per-device keys -- is denied by default. What a new
// credential type may do here must be a review decision, not the accident of
// an else-branch.

import type http from 'node:http'
import { isIP } from 'node:net'
import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { notifySecurityEvent, sendOwnerPrivate, ownerPrivateRoute } from '../../notify.js'
import { noResetPathText, resetCodeNotSentText, resetPathProblem } from '../reset-path-text.js'
import { parseCookies, SESSION_COOKIE_NAME, messengerNameTaken, companionRecipientInvalid } from '../auth-gate.js'
import { isKnownAgent } from '../agent-config.js'
import { MAIN_AGENT_ID, RESERVED_AGENT_IDS, SYSTEM_SENDER_IDS, parseSystemSenderIds, DASHBOARD_PUBLIC_URL } from '../../config.js'
import { sanitizeAgentIdent } from '../../prompt-safety.js'
import {
  hashPassword,
  verifyPassword,
  assertPasswordPolicy,
  PasswordPolicyError,
} from '../password-hash.js'
import {
  createSession,
  revokeSession,
  revokeAllForUser,
  listUserSessions,
  resolveSession,
} from '../auth-sessions.js'
import {
  checkThrottle,
  recordFailure,
  recordSuccess,
  runDummyVerify,
} from '../login-throttle.js'
import {
  createDeviceKey,
  deviceKeyEverIssued,
  listDeviceKeys,
  revokeDeviceKey,
  getDeviceKey,
  getCompanionKeyLimits,
  DEVICE_KEY_SCOPES,
  OPERATOR_KEY_DEFAULT_EXPIRY_DAYS,
  OPERATOR_KEY_MAX_EXPIRY_DAYS,
  COMPANION_KEY_DEFAULT_EXPIRY_DAYS,
  COMPANION_KEY_MAX_EXPIRY_DAYS,
  type CompanionKeyLimits,
  type DeviceKeyScope,
} from '../auth-device-keys.js'
import { removeBridgeSshAccess, sshDirOverride } from '../bridge-enroll.js'
import {
  createDashboardUser,
  getDashboardUser,
  listDashboardUsers,
  countDashboardUsers,
  updateDashboardUserPassword,
  deleteDashboardUser,
  setDashboardUserTotpEnabled,
  logConfigChange,
  getDashboardUserAccess,
  disableApproverUser,
  listApproverScopes,
  addApproverScope,
  removeApproverScope,
  countConfigChangesSince,
} from '../../db.js'
import { supportPasswordGate } from '../support-password.js'
import {
  getTotpForUser,
  saveTotpRecord,
  removeTotpRecord,
  createPendingLogin,
  getPendingLogin,
  consumePendingLogin,
  setPendingSetup,
  getPendingSetup,
  clearPendingSetup,
  PENDING_LOGIN_TTL_S,
  PENDING_SETUP_TTL_S,
  TotpStoreError,
  type TotpRecord,
} from '../dashboard-totp.js'
import {
  matchTotp,
  findBackupCode,
  generateTotpSecret,
  generateBackupCodes,
  hashBackupCode,
  otpauthUri,
} from '../totp.js'
import { isPublicRequest, redeemSetupCode, setupCodeAvailable, setupSessionCookie } from '../public-access.js'
import { takeSupportAccessDown } from '../support-standby-runtime.js'
import { issueResetCode, checkResetCode, countResetFailure, dropResetCode, RESET_CODE_TTL_MS, RESET_REQUESTS_PER_HOUR } from '../password-reset-code.js'
import type { RouteContext } from './types.js'
import { DELEGABLE_APPROVAL_CATEGORIES, isOwnerOnlyCategory, isScopeAgent, isScopeCategory } from '../approver-access.js'

const LOGIN_BODY_MAX_BYTES = 8 * 1024
/** DOCKERHTTPS1119: the login throttle's key for setup-code attempts (no username can contain a space). */
const SETUP_CODE_THROTTLE_KEY = 'setup code'
const USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/
const INVALID_CREDENTIALS = { error: 'Invalid credentials' }

// Set Secure only when the request arrived over https (Tailscale Serve sets
// x-forwarded-proto). The primary transport is plain http://127.0.0.1 where an
// unconditional Secure attribute would make Safari drop the cookie (Chrome
// exempts 127.0.0.1 as trustworthy; Safari's behavior there is inconsistent).
export function isHttps(req: http.IncomingMessage): boolean {
  // DOCKERHTTPS1119: the public listener sits behind Caddy's HTTPS only, so its cookies are always Secure.
  if (isPublicRequest(req)) return true
  const xf = req.headers['x-forwarded-proto']
  const v = Array.isArray(xf) ? xf[0] : xf
  return typeof v === 'string' && v.split(',')[0]!.trim().toLowerCase() === 'https'
}

function sessionCookie(token: string, req: http.IncomingMessage): string {
  const base = `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`
  return isHttps(req) ? `${base}; Secure` : base
}

function clearCookie(req: http.IncomingMessage): string {
  const base = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
  return isHttps(req) ? `${base}; Secure` : base
}

async function parseJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBody(req, { maxBytes: LOGIN_BODY_MAX_BYTES })).toString().trim()
  if (!raw) return {}
  const parsed = JSON.parse(raw)
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// Explicit principal allowlist. Compares on the kind string so tests can
// exercise kinds the AuthResult union does not carry yet; anything not listed
// (including undefined auth, which the gate should have 401'd already) fails.
//
// Exported (2026-09-03) because the transcript route needs the same predicate:
// a caller-side gate duplicated in two files is exactly the kind of security
// check that drifts apart. One definition, one place to audit.
export function kindAllowed(auth: RouteContext['auth'], kinds: readonly string[]): boolean {
  return auth !== undefined && kinds.includes(auth.kind)
}

export const FORBIDDEN_KIND = { error: 'Forbidden for this credential type' }

// Who may manage dashboard users (list/create/delete). 'session' is included
// deliberately: a logged-in operator managing users is the existing behavior.
// A device key only as the Bridge, beside the owner's cookie (bridgeOwner below).
const USER_ADMIN_KINDS = ['token', 'session'] as const

// Who may mint/list/revoke device keys. The same operator set. A device key ALONE
// never: a key that could mint further keys would turn one leaked device into
// unlimited, unexpiring access. BRIDGEPWLOGIN1101 PR-2 (Dani 65623 (2)): a FULL key
// beside a valid owner session cookie may, because the proof there is the cookie,
// which a leaked key does not carry: the owner signed in with the password in that
// window, and logging out or the session's expiry ends it.
const DEVICE_KEY_ADMIN_KINDS = ['token', 'session'] as const

/** The Bridge as the owner: a FULL device key with a valid owner session cookie beside it. No audit line here; the
 *  owner gate that follows (mayActAsOwner) writes it. */
export function bridgeOwner(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  return auth?.kind === 'device' && auth.scope === 'full' && ownerCookieSession(req) !== null
}

/** A key issued on this machine (`bridge-local-key`) with no owner session beside it: it gets nothing a device key may
 *  do beyond the shared token, and it has that token's first-run setup (firstRunSharedToken). Every place that gives a
 *  device key more than the token asks this first. */
export function localKeyAlone(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  return auth?.kind === 'device' && auth.local === true && ownerCookieSession(req) === null
}

/** The owner's password-login session riding on this request as its cookie: its user name, or null. The ONE place
 *  the cookie branch is decided (BRIDGEPWLOGIN1101, Dani 65623 (a)): isOwnerSession (gromzo.ts), mayActAsOwner and
 *  mayActAsOwnerOrFirstRun all read it, so expiry, idle limit and logout (resolveSession) are the same for every gate. */
export function ownerCookieSession(req?: http.IncomingMessage): string | null {
  const cookie = req ? parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] : undefined
  if (!cookie) return null
  const session = resolveSession(cookie)
  if (!session) return null
  // DELEGAPPROVER1123: an approver's cookie is never the owner's proof, beside the shared token or a Bridge key either.
  if (getDashboardUserAccess(session.userId)?.role === 'approver') return null
  return session.username
}

/** OWNERGATE4-1104: the owner gate of every owner action. It needs the owner's proof on every request: a session
 *  principal; the shared token (never a sub-agent's own token) only with a valid owner session cookie beside it (a
 *  logged-in owner whose browser also keeps the access token sends both, and the gate resolves the bearer first); a
 *  FULL device key only with that cookie (the Bridge, whose webview sends its key on every call while the owner signed
 *  in with the password inside it; the cookie is the proof, the key adds nothing; one audit line naming the owner).
 *  Never a bare device key, an operator key, a peer or a sub-agent token.
 *  There is NO first-run branch here: the shared token is readable by every sub-agent, so letting it act as the owner
 *  while no dashboard login exists opened every owner gate to the whole fleet on an install without a login. Before
 *  the first login it refuses everything (refuseOwner then says to create one), except the closed list of paths a
 *  fresh install needs, which call mayActAsOwnerOrFirstRun instead. */
export function mayActAsOwner(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  // DELEGAPPROVER1123: an approver session is never the owner (fail closed). Its one decision path is mayApprove
  // (approver-access.ts) on the approval decide route; ownerCookieSession refuses its cookie beside a token or key.
  if (auth?.kind === 'approver') return false
  if (auth?.kind === 'session') return true
  if (auth?.kind === 'token') return !auth.tokenAgent && ownerCookieSession(req) !== null
  return bridgeOwnerAudited(auth, req)
}

/** The device-key branch of the owner gate: a FULL key with a valid owner session cookie beside it, and on a pass the
 *  one audit line naming the owner. */
function bridgeOwnerAudited(auth: RouteContext['auth'], req?: http.IncomingMessage): boolean {
  if (auth?.kind !== 'device' || auth.scope !== 'full') return false
  const owner = ownerCookieSession(req)
  if (owner === null) return false
  logger.info({ owner, auth: 'device', device: auth.device, method: req?.method, path: req?.url?.split('?')[0] }, 'owner action on a Bridge key: the owner session beside it')
  return true
}

/** OWNERGATE4-1104: the closed list of paths a fresh install needs before any dashboard login exists, and why each is
 *  on it. Only these may call mayActAsOwnerOrFirstRun; a source-scan test (owner-gate-first-run-pin.test.ts) pins
 *  every call and its reason to this list, so a new first-run caller cannot appear without editing it.
 *   - 'agent-create': POST /api/agents. The customer install creates its first agent in the onboarding wizard.
 *   - 'channel-setup': POST /api/agents/:name/channels/:provider (and the legacy /telegram). Onboarding step 2: the
 *     bot token and the owner's chat id, so the owner can reach the agent at all. ONLY while that agent's that channel
 *     is unconfigured (the call site checks channelIsUnconfigured: no setting in its .env and no approved sender;
 *     unreadable counts as configured); re-setting a configured channel is strict.
 *   - 'first-pairing': the channel pairing approve, ONLY while the channel has no approved sender yet (the call site
 *     checks channelHasNoApprovedSender). Onboarding step 3: the owner pairs themself; a second sender is strict.
 *   - 'onboarding-identity': POST /api/onboarding/identity. The wizard's first step (owner and agent names).
 *   - 'onboarding-claude-auth': POST /api/onboarding/claude-auth. The wizard stores the Claude credential the fleet
 *     runs on; nothing works before it. ONLY while no Claude credential is stored yet (the call site checks
 *     noClaudeCredentialYet: none where claudeAuthPresent looks, none of its files unreadable); replacing one is strict.
 *     ONBSETUPTOKEN1208: the wizard's login (routes/claude-plans-login.ts, target 'onboarding') stores the same credential
 *     and takes this same gate, on top of the plan login's.
 *   - 'claude-plans-login': the plan login (routes/claude-plans-login.ts). The first Claude login of the install.
 *     ONLY while the install has no plan at all yet, the first plan (the call site checks noPlanExistsYet: no registry
 *     entry, no plan token in the vault; unreadable counts as one). A further plan could be the rotate target.
 *   - 'first-login': POST /api/auth/users. Creating the FIRST dashboard login; without this path a login could
 *     never be created from the dashboard, and every refuseOwner answer sends the user here.
 *   - 'first-device': POST /api/security/bridge-enroll and POST /api/auth/device-keys (mint). Pairing the owner's
 *     first device (the Bridge); only while no device key was ever issued on this install (deviceKeyEverIssued).
 *   - 'codex-cli-install': POST /api/codex-cli/install (CODEXINSTALL1214, Dani 43064). The wizard's first agent may be a
 *     Codex agent ('agent-create'), and it does not start without the Codex CLI. The route reads no body, so it can
 *     only install the version and integrity pinned in scripts/codex-cli. */
export const FIRST_RUN_PATHS = [
  'agent-create',
  'channel-setup',
  'first-pairing',
  'onboarding-identity',
  'onboarding-claude-auth',
  'claude-plans-login',
  'first-login',
  'first-device',
  'codex-cli-install',
] as const

export type FirstRunPath = (typeof FIRST_RUN_PATHS)[number]

/** OWNERGATE4-1104: the shared token as the owner while no dashboard login exists. Only the shared token (never a
 *  sub-agent's own token) or a local key, which counts as it (localKeyAlone), only with zero dashboard users (counted
 *  with the disabled ones: a disabled account still means a login was set up, so it must not reopen this path). Its
 *  single caller is mayActAsOwnerOrFirstRun. */
function firstRunSharedToken(auth: RouteContext['auth'], req: http.IncomingMessage | undefined): boolean {
  if (!(auth?.kind === 'token' && !auth.tokenAgent) && !localKeyAlone(auth, req)) return false
  return countDashboardUsers(true) === 0
}

/** OWNERGATE4-1104: mayActAsOwner, plus the first-run setup for the closed list of paths in FIRST_RUN_PATHS.
 *  Why first-run exists: on a fresh customer install no dashboard login exists yet, so no request can carry the
 *  owner's proof, and the shared token is the one credential there is. The onboarding wizard (identity, Claude
 *  credential, first agent, its channel, the owner's pairing), creating the first login and pairing the first device
 *  must work then. Everything else waits for the login (mayActAsOwner, refuseOwner says to create one).
 *  Passes when mayActAsOwner passes; or when the caller is the shared token (kind 'token', not a sub-agent's token)
 *  and no dashboard user exists. For 'first-device' additionally no device key may ever have been issued on this
 *  install (revoked and expired ones count: a key that existed means a device was already paired; fail closed).
 *  For 'first-login' also a FULL device key while no dashboard user exists: the window the first device pairing
 *  opened (the Bridge) holds that key and no token, and it is where the dashboard offers to create the login. The
 *  key could only be issued by the first-device path or by the owner, so it adds nothing the token cannot already do
 *  here. Each first-run pass writes one audit line { why, path, method } (no credential in it). */
export function mayActAsOwnerOrFirstRun(auth: RouteContext['auth'], req: http.IncomingMessage | undefined, why: FirstRunPath): boolean {
  if (mayActAsOwner(auth, req)) return true
  let firstRun = firstRunSharedToken(auth, req)
  // DOCKERHTTPS1119: a redeemed setup code (public listener) creates the FIRST LOGIN only, while no dashboard user
  // exists (the gate checked both, the count is repeated so this never outlives the first login). The wizard signs in
  // right after it, and every later step runs on that session; the other first-run paths refuse a setup session.
  if (!firstRun && auth?.kind === 'setup' && why === 'first-login') firstRun = countDashboardUsers(true) === 0
  if (!firstRun && why === 'first-login') {
    firstRun = auth?.kind === 'device' && auth.scope === 'full' && countDashboardUsers(true) === 0
  }
  if (firstRun && why === 'first-device' && deviceKeyEverIssued()) firstRun = false
  if (!firstRun) return false
  logger.info({ why, path: req?.url?.split('?')[0], method: req?.method, auth: auth?.kind }, 'owner action on the first-run setup: no dashboard login exists yet')
  return true
}

/** BRIDGEFIRSTLOGIN1106: the owner's notice when the first dashboard login is created with a device key. Names the
 *  login and the device, never a credential. */
export function firstLoginNotice(username: string, device: string): string {
  return `[Biztonság] Létrejött az első dashboard-belépés (${username}) egy eszközkulccsal${device ? ` (eszköz: ${device})` : ''}. ` +
    'Ha nem te hoztad létre a Bridge-ből, a géphez férő valaki tette: a gépen töröld a belépést ' +
    `(npm run dashboard-user -- remove ${username}), és vond vissza az eszközkulcsokat (npm run dashboard-user -- security:reset).`
}

/** DOCKERHTTPS1119: the owner ping when the second factor is turned off on the web (password + code). */
export function totpDisabledNotice(username: string): string {
  return `🔑 Kétlépcsős belépés kikapcsolva a dashboardon (jelszóval és kóddal): "${username}". ` +
    'Ha nem te voltál, a jelszavad és egy kódod mással is megvan: változtasd meg a jelszót, és kapcsold vissza a kétlépcsős belépést.'
}

// DASHUSERGATE1123: the reset code's audit key (also the hourly cap's counter) and texts.
export const RESET_REQUESTED_KEY = 'security.password_reset_requested'
export const RESET_CODE_INVALID = { error: 'Wrong or expired reset code.', code: 'reset_code_invalid' }
export const RESET_CODE_LOCKED = { error: 'Too many wrong attempts: this reset code no longer works. Ask for a new one.', code: 'reset_code_locked' }

/** The owner's private message with the code. The link only where the server knows its own outside address. */
export function resetCodeMessage(username: string, code: string, lang: 'hu' | 'en', publicUrl: string = DASHBOARD_PUBLIC_URL): string {
  const base = publicUrl.replace(/\/+$/, '')
  const link = base ? `${base}/#jelszo-visszaallitas=${code}&u=${encodeURIComponent(username)}` : ''
  if (lang === 'en') {
    return `🔑 A password reset was requested for the dashboard login "${username}".\n` +
      `Reset code: ${code}\n` +
      'If it was you: open the dashboard (on the machine, in the Bridge or remotely), click "I have a reset code" in the sign-in window ' +
      '(in the Bridge also under Settings, Security, Dashboard login), and enter the code with your new password.\n' +
      (link ? `Or open: ${link}\n` : '') +
      'The code works for 15 minutes, once. If it was not you, do nothing: your current password stays valid.'
  }
  return `🔑 Jelszó-visszaállítást kértek a(z) "${username}" dashboard-belépéshez.\n` +
    `Visszaállító kód: ${code}\n` +
    'Ha te kérted: nyisd meg a dashboardot (a gépen, a Bridge-ben vagy távolról), a belépő ablakban kattints a "Visszaállító kódom van" gombra ' +
    '(a Bridge-ben a Beállítások, Biztonság, Dashboard belépés kártyán is ott van), és add meg a kódot és az új jelszavad.\n' +
    (link ? `Vagy nyisd meg: ${link}\n` : '') +
    'A kód 15 percig él, és egyszer használható. Ha nem te kérted, ne csinálj semmit: a mostani jelszavad érvényes marad.'
}

export function resetDoneNotice(username: string, lang: 'hu' | 'en'): string {
  return lang === 'en'
    ? `🔑 The dashboard password of "${username}" was changed with a reset code; every sign-in of it was logged out. If it was not you, act now: use the panic button on the machine (security:reset), then set a new password.`
    : `🔑 A(z) "${username}" dashboard-jelszava megváltozott (visszaállító kóddal), és minden bejelentkezése kijelentkezett. Ha nem te voltál, azonnal lépj: a gépen a pánikgomb (security:reset), utána új jelszó.`
}

export const CLI_RECOVERY_ONLY = {
  error: 'Resetting a password needs the dashboard login and the current password. Without them, recover on the machine itself: npm run dashboard-user -- reset-password <username>.',
  code: 'cli_recovery_only',
}

export const OWNER_SESSION_REQUIRED = {
  error: 'This needs the dashboard login (an owner session). The access token can do it only before the first login exists; on the machine itself, npm run dashboard-user is the break-glass.',
  code: 'owner_session_required',
}

/** OWNERGATE2-1104: the error text when a strict owner gate refuses and no dashboard login exists yet. Then no
 *  request can carry the owner's proof, so the per-route text ("needs the dashboard login") would send the user to a
 *  login that is not there: the login has to be created first. */
export const OWNER_LOGIN_SETUP_REQUIRED_ERROR = 'This needs the dashboard login (an owner session), and no dashboard login exists yet. Create one first: Settings, Security, dashboard login. Then sign in and try again.'

/** OWNERGATE2-1104: the 403 an owner gate (mayActAsOwner) answers with. Always code owner_session_required,
 *  so every client that keys on the code keeps working; the per-route error text unless no dashboard login exists, in
 *  which case setup_required: true and OWNER_LOGIN_SETUP_REQUIRED_ERROR say to create one first. `extra` carries
 *  route-specific fields (e.g. `fields`). */
export function refuseOwner(res: http.ServerResponse, msg: string = OWNER_SESSION_REQUIRED.error, extra: Record<string, unknown> = {}): void {
  const setup = countDashboardUsers(true) === 0
  json(res, {
    ...OWNER_SESSION_REQUIRED,
    error: msg,
    ...extra,
    ...(setup ? { setup_required: true, error: OWNER_LOGIN_SETUP_REQUIRED_ERROR } : {}),
  }, 403)
}

const DEVICE_KEY_NAME_RE = /^[\p{L}\p{N} ._-]{1,64}$/u
const DEVICE_KEY_MAX_EXPIRY_DAYS = 3650

// { authenticated, method, user, device, login_available, setup_required }.
// authenticated keeps its exact old meaning for token callers (existing probes
// parse only that field): a valid bearer -> authenticated:true. A device key is
// an authenticated principal too (method:'device', device:<key name>).
// owner_session (BRIDGEPWLOGIN1101, Samu 64763): whether the owner's password session rides on THIS request (a
// session principal, or a valid owner cookie beside the bearer). A bool only (no id, no expiry), and only for a caller
// that could hold one: absent for an anonymous caller, an operator key and a sub-agent token. The Bridge reads it to
// offer the password login once per run.
/** HOSTINGERI18N1122: the dashboard language the sign-in page should show. DASHBOARD_LANG is not a secret, and before a
 *  login the page cannot read it from /api/settings (401), so a Docker install set to en showed its login in Hungarian. */
export function dashboardLang(read: () => unknown = () => getEffectiveSettingValue('DASHBOARD_LANG')): 'hu' | 'en' {
  let v: unknown
  try { v = read() } catch { v = null }
  return v === 'en' ? 'en' : 'hu'
}

function statusPayload(auth: RouteContext['auth'], req?: http.IncomingMessage) {
  const authenticated = auth?.kind === 'token' || auth?.kind === 'session' || auth?.kind === 'device' || auth?.kind === 'setup' || auth?.kind === 'approver'
  const method = authenticated ? auth!.kind : null
  const user = auth?.kind === 'session' || auth?.kind === 'approver' ? auth.user ?? null : null
  const device = auth?.kind === 'device' ? auth.device ?? null : null
  const mayHoldOwner = auth?.kind === 'session' || (auth?.kind === 'token' && !auth.tokenAgent) || (auth?.kind === 'device' && auth.scope === 'full')
  return {
    authenticated,
    method,
    user,
    device,
    ...(mayHoldOwner ? { owner_session: auth?.kind === 'session' || ownerCookieSession(req) !== null } : {}),
    login_available: countDashboardUsers(false) >= 1,
    lang: dashboardLang(),
    setup_required: countDashboardUsers(true) === 0,
    // DOCKERHTTPS1119: the public listener before the first login: the page asks for the one-time setup code.
    ...(isPublicRequest(req) ? { setup_code: auth?.kind !== 'setup' && countDashboardUsers(true) === 0 && setupCodeAvailable() } : {}),
  }
}

// ---- DOCKERHTTPS1119: the optional second factor (TOTP) of the owner's password login ----------------------------
//
// Off by default (no record in store/.dashboard-totp.json, see ../dashboard-totp.ts). With it on, POST
// /api/auth/login answers a right password with 401 totp_required and a pending token, and POST
// /api/auth/login/totp takes that token and a code (6 digits, or a backup code) and issues the session exactly as the
// password login would. Setup, enable and disable take the owner's session (mayActAsOwner: a session principal, or
// the shared token or a full Bridge key WITH the owner's session cookie beside it); never the bare shared token, a
// sub-agent token, a bare device key or the first-run pass (mayActAsOwnerOrFirstRun is not called here on purpose).

export const TOTP_REQUIRED = { error: 'Two-step sign-in: enter the code from your authenticator app.', code: 'totp_required' }
export const TOTP_INVALID = { error: 'Invalid code', code: 'totp_invalid' }
export const TOTP_PENDING_EXPIRED = { error: 'The sign-in step expired. Sign in again with your password.', code: 'totp_pending_expired' }
export const TOTP_STORE_UNAVAILABLE = { error: 'Two-step sign-in is unavailable: its store on the server cannot be read. Repair it on the machine (docs/dashboard-auth-recovery.md).', code: 'totp_store_unavailable' }
export const TOTP_ALREADY_ENABLED = { error: 'Two-step sign-in is already on.', code: 'totp_already_enabled' }
export const TOTP_NOT_ENABLED = { error: 'Two-step sign-in is off.', code: 'totp_not_enabled' }
export const TOTP_SETUP_MISSING = { error: 'Start the setup first (or again: it expired).', code: 'totp_setup_missing' }
export const TOTP_CODE_REQUIRED = { error: 'A code is required.', code: 'totp_code_required' }
export const APPROVER_TOTP_REQUIRED = { error: 'An approver login signs in only with two-step sign-in, and it is not set up for this login. Ask the owner to create the approver again.', code: 'approver_totp_required' }

/**
 * PWRESETPATH1205 (customer case JUDITBRIDGEPW1205): a password set while the reset code has nowhere to go (no private
 * chat with the owner) is a password with no way back but the machine. Before one takes effect, the route asks
 * ownerPrivateRoute (nothing is sent); with no route it answers 428 no_reset_path, naming the reason and the fix, and
 * the page asks the owner to confirm and sends the request again with confirm_no_reset_path: true. A warning the owner
 * confirms, never a refusal: the machine-side recovery stays. True when it answered.
 */
async function refuseUnconfirmedNoResetPath(res: http.ServerResponse, body: Record<string, unknown>): Promise<boolean> {
  if (body.confirm_no_reset_path === true) return false
  const route = await ownerPrivateRoute()
  if (route.ok) return false
  noStoreJson(res, { error: noResetPathText(route.reason, dashboardLang()), code: 'no_reset_path', reason: route.reason }, 428)
  return true
}

function noStoreJson(res: http.ServerResponse, body: unknown, status: number): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' })
  res.end(JSON.stringify(body))
}

function tooManyAttempts(res: http.ServerResponse, retryAfterS: number): void {
  res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(retryAfterS), 'Cache-Control': 'private, no-store' })
  res.end(JSON.stringify({ error: 'Too many attempts', retry_after_s: retryAfterS }))
}

/** The end of every successful sign-in, with or without the second factor: the support-password locks end, any
 *  presented session is revoked (fixation defence) and a fresh session cookie is issued. */
function finishLogin(req: http.IncomingMessage, res: http.ServerResponse, user: { id: number; username: string }, body: Record<string, unknown>): void {
  // SUPPORTKULCS1109 (Dani 78357, Q4): a successful password login ends every lock of the support password
  // bucket, the hard one too (the third lock of a day holds until exactly this).
  supportPasswordGate().ownerLoggedIn()
  // Session fixation defence: if a (valid) session cookie accompanied the
  // login, revoke it -- login always mints a fresh id.
  const presented = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
  if (presented) revokeSession(presented)
  const token = createSession(
    { userId: user.id, username: user.username },
    { userAgent: str(req.headers['user-agent']) || null, remoteNote: isHttps(req) ? 'https' : 'loopback' },
  )
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': sessionCookie(token, req), 'Cache-Control': 'private, no-store' })
  res.end(JSON.stringify(body))
}

/** A TOTP code (strictly after the last accepted step, +-1 step) or an unused backup code. Returns the record to save
 *  (last_step moved, or the backup code's hash removed), or null. Synchronous: no await between this and the save. */
export function checkSecondFactor(rec: TotpRecord, rawCode: string, now: number = Date.now()): { rec: TotpRecord; backupUsed: boolean } | null {
  const code = rawCode.replace(/\s/g, '')
  if (/^\d{6}$/.test(code)) {
    const step = matchTotp(rec.secret, code, now, rec.last_step)
    return step === null ? null : { rec: { ...rec, last_step: step }, backupUsed: false }
  }
  const i = findBackupCode(rec.backup, code)
  if (i < 0) return null
  return { rec: { ...rec, backup: rec.backup.filter((_, j) => j !== i) }, backupUsed: true }
}

/** The owner's own dashboard user for the setup/enable/disable/status routes, or null after answering 403. */
function totpOwner(auth: RouteContext['auth'], req: http.IncomingMessage, res: http.ServerResponse): ReturnType<typeof getDashboardUser> | null {
  if (!mayActAsOwner(auth, req)) {
    refuseOwner(res, 'Two-step sign-in can be changed only with the dashboard login (an owner session).')
    return null
  }
  const name = auth?.kind === 'session' ? auth.user : ownerCookieSession(req)
  const user = name ? getDashboardUser(name) : undefined
  if (!user || user.disabled) {
    refuseOwner(res, 'Two-step sign-in can be changed only with the dashboard login (an owner session).')
    return null
  }
  return user
}

export async function tryHandleAuth(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, auth } = ctx

  if (path === '/api/auth/status' && method === 'GET') {
    json(res, statusPayload(auth, req))
    return true
  }

  // DOCKERHTTPS1119: redeem the one-time setup code (public-access.ts), on the public listener only, before the first
  // login exists. The code rides in the body, never in a URL. Throttled like the login, under its own key.
  if (path === '/api/auth/setup-code' && method === 'POST') {
    if (!isPublicRequest(req)) { json(res, { error: 'Not found' }, 404); return true }
    if (countDashboardUsers(true) > 0) { json(res, { error: 'The dashboard password is already set: log in with it.', code: 'setup_done' }, 409); return true }
    const throttle = checkThrottle(SETUP_CODE_THROTTLE_KEY)
    if (throttle.locked) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(throttle.retryAfterS), 'Cache-Control': 'private, no-store' })
      res.end(JSON.stringify({ error: 'Too many attempts', retry_after_s: throttle.retryAfterS }))
      return true
    }
    let body: Record<string, unknown>
    try { body = await parseJsonBody(req) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const code = typeof body.code === 'string' ? body.code.slice(0, 128) : ''
    const session = code ? redeemSetupCode(code) : null
    if (!session) {
      recordFailure(SETUP_CODE_THROTTLE_KEY)
      logger.warn('setup code: refused')
      json(res, { error: 'Wrong or expired setup code. Restart the container for a new one.', code: 'setup_code_invalid' }, 401)
      return true
    }
    recordSuccess(SETUP_CODE_THROTTLE_KEY)
    logger.info('setup code: redeemed, setup session started')
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': setupSessionCookie(session), 'Cache-Control': 'private, no-store' })
    res.end(JSON.stringify({ ok: true }))
    return true
  }

  if (path === '/api/auth/login' && method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const username = str(body.username).trim()
    const password = str(body.password)
    const usernameLc = username.toLowerCase()

    const throttle = checkThrottle(usernameLc)
    if (throttle.locked) {
      if (throttle.global) logger.warn('login: global failure cap reached -- all logins throttled')
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(throttle.retryAfterS), 'Cache-Control': 'private, no-store' })
      res.end(JSON.stringify({ error: 'Too many attempts', retry_after_s: throttle.retryAfterS }))
      return true
    }

    const user = username ? getDashboardUser(username) : undefined
    let ok = false
    if (user && !user.disabled && password) {
      ok = await verifyPassword(password, user.password_hash)
    } else {
      // Unknown user / disabled / empty input: run the dummy verify so timing
      // and lockout are identical to a real wrong-password attempt.
      await runDummyVerify(password)
    }

    if (!ok || !user) {
      recordFailure(usernameLc)
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' })
      res.end(JSON.stringify(INVALID_CREDENTIALS))
      return true
    }

    recordSuccess(usernameLc)
    // DOCKERHTTPS1119: with the second factor on, the right password gives no session, only a pending sign-in that
    // POST /api/auth/login/totp completes with a code. A damaged store refuses (fail closed), never logs in on the
    // password alone, for a user whose database flag is on. With the flag off the password is enough (the flag is the
    // source of truth, see ../dashboard-totp.ts), so a damaged file does not lock out every user.
    let totp: TotpRecord | undefined
    try {
      totp = getTotpForUser(user)
    } catch (err) {
      if (user.totp_enabled || !(err instanceof TotpStoreError)) {
        logger.error({ err: (err as Error).message }, 'login: the two-step sign-in store is unreadable, login refused')
        noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
        return true
      }
      logger.warn({ err: err.message, username: user.username }, 'login: the two-step sign-in store is unreadable; the flag is off, password login allowed')
    }
    // DELEGAPPROVER1123: an approver signs in only with the second factor. Without one enrolled (or with its store
    // unreadable and the flag off) the right password gives no session.
    if (!totp && user.role === 'approver') {
      logger.warn({ username: user.username }, 'login: an approver without two-step sign-in, refused')
      noStoreJson(res, APPROVER_TOTP_REQUIRED, 403)
      return true
    }
    if (totp) {
      const pending = createPendingLogin(user.id, user.username)
      noStoreJson(res, { ...TOTP_REQUIRED, pending, expires_in_s: PENDING_LOGIN_TTL_S }, 401)
      return true
    }
    finishLogin(req, res, user, { ok: true, user: user.username })
    return true
  }

  if (path === '/api/auth/login/totp' && method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const pendingToken = str(body.pending)
    const pending = getPendingLogin(pendingToken)
    if (!pending) {
      noStoreJson(res, TOTP_PENDING_EXPIRED, 401)
      return true
    }
    // The code guesses have their own bucket of the shared login throttle (the username plus ':totp', which no
    // username can be: USERNAME_RE has no colon), and they count toward its global cap too.
    const totpKey = pending.username.toLowerCase() + ':totp'
    const throttle = checkThrottle(totpKey)
    if (throttle.locked) {
      if (throttle.global) logger.warn('login code: global failure cap reached -- all logins throttled')
      tooManyAttempts(res, throttle.retryAfterS)
      return true
    }
    const user = getDashboardUser(pending.username)
    let rec: TotpRecord | undefined
    try {
      rec = user && !user.disabled && user.id === pending.userId ? getTotpForUser(user) : undefined
    } catch (err) {
      logger.error({ err: (err as Error).message }, 'login code: the two-step sign-in store is unreadable, login refused')
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    if (!user || !rec) {
      // The user was removed or disabled, or turned the second factor off, after the password step: sign in again.
      consumePendingLogin(pendingToken)
      noStoreJson(res, TOTP_PENDING_EXPIRED, 401)
      return true
    }
    const checked = checkSecondFactor(rec, str(body.code))
    if (!checked) {
      recordFailure(totpKey)
      noStoreJson(res, TOTP_INVALID, 401)
      return true
    }
    saveTotpRecord(user.id, checked.rec)
    recordSuccess(totpKey)
    consumePendingLogin(pendingToken)
    finishLogin(req, res, user, {
      ok: true,
      user: user.username,
      ...(checked.backupUsed ? { backup_code_used: true, backup_codes_left: checked.rec.backup.length } : {}),
    })
    return true
  }

  if (path === '/api/auth/totp' && method === 'GET') {
    const user = totpOwner(auth, req, res)
    if (!user) return true
    let rec: TotpRecord | undefined
    try {
      rec = getTotpForUser(user)
    } catch {
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    noStoreJson(res, { enabled: rec !== undefined, backup_codes_left: rec ? rec.backup.length : 0 }, 200)
    return true
  }

  if (path === '/api/auth/totp/setup' && method === 'POST') {
    const user = totpOwner(auth, req, res)
    if (!user) return true
    try {
      if (getTotpForUser(user)) {
        noStoreJson(res, TOTP_ALREADY_ENABLED, 409)
        return true
      }
    } catch {
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    const secret = generateTotpSecret()
    setPendingSetup(user.id, secret)
    logger.info({ username: user.username }, 'two-step sign-in: setup started')
    // The one response the secret is ever in (for the QR and for typing it in by hand).
    noStoreJson(res, { secret, otpauth_uri: otpauthUri(user.username, secret), expires_in_s: PENDING_SETUP_TTL_S }, 200)
    return true
  }

  if (path === '/api/auth/totp/enable' && method === 'POST') {
    const user = totpOwner(auth, req, res)
    if (!user) return true
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    try {
      if (getTotpForUser(user)) {
        noStoreJson(res, TOTP_ALREADY_ENABLED, 409)
        return true
      }
    } catch {
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    if (!getPendingSetup(user.id)) {
      noStoreJson(res, TOTP_SETUP_MISSING, 409)
      return true
    }
    // Dani 81107 B1: the current password too, under the login's own bucket (as disable and the password change do).
    // A stolen session cookie alone must not turn the second factor on with the thief's secret: enabling signs out the
    // owner's other sessions, and the owner could not sign in again without the thief's code.
    const usernameLc = user.username.toLowerCase()
    const pwThrottle = checkThrottle(usernameLc)
    if (pwThrottle.locked) {
      tooManyAttempts(res, pwThrottle.retryAfterS)
      return true
    }
    if (!(await verifyPassword(str(body.password), user.password_hash))) {
      recordFailure(usernameLc)
      noStoreJson(res, INVALID_CREDENTIALS, 401)
      return true
    }
    recordSuccess(usernameLc)
    // Read again after the KDF await: a parallel enable may have finished, or the pending setup expired meanwhile.
    try {
      if (getTotpForUser(getDashboardUser(user.username) ?? user)) {
        noStoreJson(res, TOTP_ALREADY_ENABLED, 409)
        return true
      }
    } catch {
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    const secret = getPendingSetup(user.id)
    if (!secret) {
      noStoreJson(res, TOTP_SETUP_MISSING, 409)
      return true
    }
    const step = matchTotp(secret, str(body.code).replace(/\s/g, ''), Date.now(), -1)
    if (step === null) {
      noStoreJson(res, TOTP_INVALID, 400)
      return true
    }
    const backupCodes = generateBackupCodes()
    // The file first, then the database flag: a failure between them leaves a record without the flag, which still
    // reads as ON (getTotpForUser), never as off.
    saveTotpRecord(user.id, { secret, last_step: step, backup: backupCodes.map(hashBackupCode), enabled_at: Math.floor(Date.now() / 1000) })
    setDashboardUserTotpEnabled(user.id, true)
    clearPendingSetup(user.id)
    // The sessions signed in before the second factor existed did not pass it: end them, keep the caller's own.
    revokeAllForUser(user.id, parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME] ?? undefined)
    logConfigChange('security.totp_enable', null, user.username, auth!.kind)
    logger.info({ username: user.username }, 'two-step sign-in: enabled')
    // The one response the backup codes are ever in; only their hashes are kept.
    noStoreJson(res, { ok: true, enabled: true, backup_codes: backupCodes }, 200)
    return true
  }

  if (path === '/api/auth/totp/disable' && method === 'POST') {
    const user = totpOwner(auth, req, res)
    if (!user) return true
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    let rec: TotpRecord | undefined
    try {
      rec = getTotpForUser(user)
    } catch {
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    if (!rec) {
      noStoreJson(res, TOTP_NOT_ENABLED, 409)
      return true
    }
    const code = str(body.code)
    if (!code.trim()) {
      noStoreJson(res, TOTP_CODE_REQUIRED, 400)
      return true
    }
    // The password, under the login's own bucket (as the password change does), then the code under ':totp'.
    const usernameLc = user.username.toLowerCase()
    const pwThrottle = checkThrottle(usernameLc)
    if (pwThrottle.locked) {
      tooManyAttempts(res, pwThrottle.retryAfterS)
      return true
    }
    if (!(await verifyPassword(str(body.password), user.password_hash))) {
      recordFailure(usernameLc)
      noStoreJson(res, INVALID_CREDENTIALS, 401)
      return true
    }
    recordSuccess(usernameLc)
    const totpKey = usernameLc + ':totp'
    const codeThrottle = checkThrottle(totpKey)
    if (codeThrottle.locked) {
      tooManyAttempts(res, codeThrottle.retryAfterS)
      return true
    }
    // Re-read after the KDF await: a concurrent sign-in may have moved last_step or used a backup code.
    try {
      rec = getTotpForUser(user)
    } catch {
      noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
      return true
    }
    if (!rec) {
      noStoreJson(res, TOTP_NOT_ENABLED, 409)
      return true
    }
    if (!checkSecondFactor(rec, code)) {
      recordFailure(totpKey)
      noStoreJson(res, TOTP_INVALID, 401)
      return true
    }
    recordSuccess(totpKey)
    // The flag first, then the record: a failure between them leaves a record without the flag, which still reads as
    // ON, never a flag without a record (that would be a 503 lockout).
    setDashboardUserTotpEnabled(user.id, false)
    removeTotpRecord(user.id)
    logConfigChange('security.totp_disable', null, user.username, auth!.kind)
    logger.info({ username: user.username }, 'two-step sign-in: disabled')
    // The same owner ping as the machine break-glass (dashboard-user totp:off).
    void notifySecurityEvent(totpDisabledNotice(user.username))
    noStoreJson(res, { ok: true, enabled: false }, 200)
    return true
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    const presented = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
    if (presented) revokeSession(presented)
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearCookie(req), 'Cache-Control': 'private, no-store' })
    res.end(JSON.stringify({ ok: true }))
    return true
  }

  if (path === '/api/auth/logout-all' && method === 'POST') {
    if (auth?.kind !== 'session' || !auth.user) {
      json(res, { error: 'Session required' }, 400)
      return true
    }
    const user = getDashboardUser(auth.user)
    if (user) revokeAllForUser(user.id)
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearCookie(req), 'Cache-Control': 'private, no-store' })
    res.end(JSON.stringify({ ok: true }))
    return true
  }

  if (path === '/api/auth/sessions' && method === 'GET') {
    if (auth?.kind !== 'session' || !auth.user) {
      json(res, { error: 'Session required' }, 400)
      return true
    }
    const user = getDashboardUser(auth.user)
    if (!user) {
      json(res, { error: 'User not found' }, 404)
      return true
    }
    json(res, { sessions: listUserSessions(user.id) })
    return true
  }

  if (path === '/api/auth/password' && method === 'POST') {
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const newPassword = str(body.new_password)

    let user = undefined as ReturnType<typeof getDashboardUser>
    if (auth?.kind === 'session' && auth.user) {
      user = getDashboardUser(auth.user)
      if (!user) {
        json(res, { error: 'User not found' }, 404)
        return true
      }
      // Session callers must prove knowledge of the current password. PWCHANGETHROTTLE1114: under the SAME
      // per-username throttle as the login, checked before the KDF, so a stolen session cookie does not buy
      // unlimited guesses at it (a hit would change the password and revoke the owner's other sessions). The two
      // routes count together: guesses here lock the login, and the other way round.
      const usernameLc = auth.user.toLowerCase()
      const throttle = checkThrottle(usernameLc)
      if (throttle.locked) {
        if (throttle.global) logger.warn('password change: global failure cap reached -- all logins throttled')
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': String(throttle.retryAfterS), 'Cache-Control': 'private, no-store' })
        res.end(JSON.stringify({ error: 'Too many attempts', retry_after_s: throttle.retryAfterS }))
        return true
      }
      const current = str(body.current_password)
      if (!(await verifyPassword(current, user.password_hash))) {
        recordFailure(usernameLc)
        json(res, INVALID_CREDENTIALS, 401)
        return true
      }
      recordSuccess(usernameLc)
    } else if (auth?.kind === 'token') {
      // The token cannot reset a password: it cannot tell the owner apart from
      // anything else that holds it. Recovery is the machine-local CLI.
      logger.warn({ agent: auth.agent }, 'password reset via bearer token refused (recovery is the CLI)')
      json(res, CLI_RECOVERY_ONLY, 403)
      return true
    } else {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }

    try {
      assertPasswordPolicy(newPassword)
    } catch (err) {
      json(res, { error: err instanceof PasswordPolicyError ? err.message : 'Invalid password' }, 400)
      return true
    }
    if (await refuseUnconfirmedNoResetPath(res, body)) return true
    const hash = await hashPassword(newPassword)
    updateDashboardUserPassword(user.id, hash)
    // Revoke every other session of this user; keep the caller's own if present.
    const presented = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]
    revokeAllForUser(user.id, presented ?? undefined)
    // SUPPORTKULCS1109 (terv-v7 3.9): a password change takes support access off this machine. AFTER the sessions
    // are revoked (Samu's review of #2786, N1): the teardown may wait for a running reconcile's lock, and the old
    // sessions must not stay valid meanwhile.
    await takeSupportAccessDown('password_change')
    json(res, { ok: true })
    return true
  }

  // ---- DASHUSERGATE1123: a forgotten password, reset with a one-time code (../password-reset-code.ts) ----------------
  // The request is made by an agent (or the owner) and sends the code ONLY to the owner's private chat; the answer
  // never carries it. The member types it into the dashboard's sign-in window, which reaches the second route.
  // PWRESETPATH1205: whether a forgotten password's reset code has a private chat to go to, and which channel (never a
  // chat id); the Security card shows it. Read only: nothing is sent. The same principals as the request below.
  if (path === '/api/auth/reset-path' && method === 'GET') {
    if (!(auth?.kind === 'token' || auth?.kind === 'session' || (auth?.kind === 'device' && auth.scope === 'full'))) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    const route = await ownerPrivateRoute()
    noStoreJson(res, route.ok ? route : { ...route, problem: resetPathProblem(route.reason, dashboardLang()) }, 200)
    return true
  }

  if (path === '/api/auth/password-reset/request' && method === 'POST') {
    if (!(auth?.kind === 'token' || auth?.kind === 'session' || (auth?.kind === 'device' && auth.scope === 'full'))) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    let body: Record<string, unknown>
    try { body = await parseJsonBody(req) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    let username = str(body.username).trim()
    if (!username) {
      // A single-login install (the usual case): the agent need not know the name.
      const enabled = listDashboardUsers().filter((u) => !u.disabled)
      if (enabled.length !== 1) {
        json(res, { error: 'Name the dashboard user (username).', code: 'username_required' }, 400)
        return true
      }
      username = enabled[0].username
    }
    const user = USERNAME_RE.test(username) ? getDashboardUser(username) : undefined
    if (!user || user.disabled) {
      json(res, { error: 'No such dashboard user.', code: 'user_not_found' }, 404)
      return true
    }
    const nowS = Math.floor(Date.now() / 1000)
    if (countConfigChangesSince(RESET_REQUESTED_KEY, user.username, nowS - 3600) >= RESET_REQUESTS_PER_HOUR) {
      noStoreJson(res, { error: `At most ${RESET_REQUESTS_PER_HOUR} reset codes an hour. Try again later.`, code: 'reset_rate_limited' }, 429)
      return true
    }
    const actor = auth.kind === 'token'
      ? `token:${auth.tokenAgent ?? auth.agent ?? 'shared'}`
      : auth.kind === 'session' ? `session:${auth.user ?? '?'}` : `device:${auth.device}`
    // Logged before the send, so a failed delivery counts toward the hourly cap too.
    logConfigChange(RESET_REQUESTED_KEY, null, user.username, actor)
    const { code } = issueResetCode(user.id)
    const sent = await sendOwnerPrivate(resetCodeMessage(user.username, code, dashboardLang()))
    if (!sent.sent) {
      // Only THIS request's code: a newer request may have issued (and delivered) another one meanwhile.
      dropResetCode(user.id, code)
      logConfigChange('security.password_reset_not_delivered', null, user.username, sent.reason)
      if (sent.reason === 'no_private_channel') {
        // PWRESETPATH1205: the reason and the fix, read without sending anything (a chat id never goes in the answer).
        const route = await ownerPrivateRoute()
        const reason = route.ok ? 'no_channel' : route.reason
        json(res, { error: resetCodeNotSentText(reason, dashboardLang()), code: 'no_private_channel', reason }, 409)
      } else {
        json(res, { error: 'The code could not be sent to the owner\'s private chat. Nothing changed; try again later.', code: 'delivery_failed' }, 502)
      }
      return true
    }
    logger.info({ via: sent.via }, 'password reset code sent to the owner\'s private chat')
    noStoreJson(res, { ok: true, sent: true, via: sent.via, username: user.username, expires_in_s: RESET_CODE_TTL_MS / 1000 }, 200)
    return true
  }

  if (path === '/api/auth/password-reset/complete' && method === 'POST') {
    let body: Record<string, unknown>
    try { body = await parseJsonBody(req) } catch { json(res, { error: 'Invalid JSON' }, 400); return true }
    const username = str(body.username).trim()
    const newPassword = str(body.new_password)
    // Its own bucket of the login throttle (no username has a colon), counting toward the global cap too.
    const key = username.toLowerCase() + ':reset'
    const throttle = checkThrottle(key)
    if (throttle.locked) {
      if (throttle.global) logger.warn('password reset code: global failure cap reached -- all logins throttled')
      tooManyAttempts(res, throttle.retryAfterS)
      return true
    }
    try {
      assertPasswordPolicy(newPassword)
    } catch (err) {
      json(res, { error: err instanceof PasswordPolicyError ? err.message : 'Invalid password', code: 'password_policy' }, 400)
      return true
    }
    const user = USERNAME_RE.test(username) ? getDashboardUser(username) : undefined
    if (!user || user.disabled) {
      recordFailure(key)
      noStoreJson(res, RESET_CODE_INVALID, 401)
      return true
    }
    const checked = checkResetCode(user.id, str(body.code))
    if (!checked.ok) {
      recordFailure(key)
      if (checked.reason === 'expired') logConfigChange('security.password_reset_code_expired', null, user.username, 'reset_code')
      if (checked.reason === 'locked') logConfigChange('security.password_reset_code_locked', null, user.username, 'reset_code')
      noStoreJson(res, checked.reason === 'locked' ? RESET_CODE_LOCKED : RESET_CODE_INVALID, 401)
      return true
    }
    // The second factor is not skipped: with it on, the code alone does not reset the password.
    let rec: TotpRecord | undefined
    try {
      rec = getTotpForUser(user)
    } catch (err) {
      if (user.totp_enabled || !(err instanceof TotpStoreError)) {
        logger.error({ err: (err as Error).message }, 'password reset code: the two-step sign-in store is unreadable, refused')
        noStoreJson(res, TOTP_STORE_UNAVAILABLE, 503)
        return true
      }
    }
    if (rec) {
      const totpCode = str(body.totp_code)
      if (!totpCode) {
        noStoreJson(res, TOTP_REQUIRED, 401)
        return true
      }
      const second = checkSecondFactor(rec, totpCode)
      if (!second) {
        recordFailure(key)
        if (countResetFailure(user.id)) {
          logConfigChange('security.password_reset_code_locked', null, user.username, 'reset_code')
          noStoreJson(res, RESET_CODE_LOCKED, 401)
          return true
        }
        noStoreJson(res, TOTP_INVALID, 401)
        return true
      }
      saveTotpRecord(user.id, second.rec)
    }
    // Used up BEFORE the first await, so a second request with the same code cannot pass the check meanwhile.
    dropResetCode(user.id)
    recordSuccess(key)
    const hash = await hashPassword(newPassword)
    updateDashboardUserPassword(user.id, hash)
    revokeAllForUser(user.id)
    logConfigChange('security.password_reset_by_code', null, user.username, 'reset_code')
    // SUPPORTKULCS1109 (terv-v7 3.9): a password change takes support access off this machine (after the revoke).
    await takeSupportAccessDown('password_change')
    void notifySecurityEvent(resetDoneNotice(user.username, dashboardLang()))
    noStoreJson(res, { ok: true, user: user.username }, 200)
    return true
  }

  if (path === '/api/auth/users' && method === 'GET') {
    if (!kindAllowed(auth, USER_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // The usernames are the first half of a password guess, so the list takes the owner's session too
    // (DEVKEYFOLLOW1022). OWNERGATE4-1104: before the first login there is no user to list, and refuseOwner says so.
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Listing the dashboard logins needs the dashboard login (an owner session).')
      return true
    }
    json(res, { users: listDashboardUsers() })
    return true
  }

  if (path === '/api/auth/users' && method === 'POST') {
    // OWNERGATE4-1104: before the first login a FULL device key may create it (the Bridge window the first pairing
    // opened holds no token); the kind check lets it through to the owner gate, which decides ('first-login').
    const firstLoginKey = auth?.kind === 'device' && auth.scope === 'full' && countDashboardUsers(true) === 0
    // DOCKERHTTPS1119: the public listener's setup session creates the first login the same way (the owner gate decides).
    const firstLoginSetup = auth?.kind === 'setup'
    if (!kindAllowed(auth, USER_ADMIN_KINDS) && !bridgeOwner(auth, req) && !firstLoginKey && !firstLoginSetup) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // ONBOARDOWNERPW1107: which branch let the request through is decided ONCE, here (mayActAsOwner writes its audit
    // line on a pass, so it is not asked twice): the owner's proof, or the first-run pass, which holds only while no
    // login exists and is counted again right before the insert below.
    const asOwner = mayActAsOwner(auth, req)
    if (!asOwner && !mayActAsOwnerOrFirstRun(auth, req, 'first-login')) {
      json(res, OWNER_SESSION_REQUIRED, 403)
      return true
    }
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const username = str(body.username).trim()
    const password = str(body.password)
    if (!USERNAME_RE.test(username)) {
      json(res, { error: 'Invalid username (1-64 chars: letters, digits, . _ -)' }, 400)
      return true
    }
    if (getDashboardUser(username)) {
      json(res, { error: 'User already exists' }, 409)
      return true
    }
    try {
      assertPasswordPolicy(password)
    } catch (err) {
      json(res, { error: err instanceof PasswordPolicyError ? err.message : 'Invalid password' }, 400)
      return true
    }
    if (await refuseUnconfirmedNoResetPath(res, body)) return true
    const hash = await hashPassword(password)
    // ONBOARDOWNERPW1107: the first-run pass was decided when the request arrived; the body read and the hash were
    // awaited since. It holds only while no login exists, so count again here, AFTER the last await and right before
    // the (synchronous, better-sqlite3) insert: two racing windows create one first login, and a request that held
    // its body open is refused once a login exists. The owner's proof (asOwner) needs no recount.
    if (!asOwner && countDashboardUsers(true) !== 0) {
      json(res, OWNER_SESSION_REQUIRED, 403)
      return true
    }
    let created: ReturnType<typeof createDashboardUser>
    try {
      created = createDashboardUser(username, hash)
    } catch (err) {
      // The same name added twice at once: the UNIQUE index answers, as a 409 like the check above, not a 500.
      if ((err as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        json(res, { error: 'User already exists' }, 409)
        return true
      }
      throw err
    }
    logger.info({ username: created.username }, 'dashboard user created')
    // BRIDGEFIRSTLOGIN1106: the first login made with a device key (the first-run branch: a key, no owner session) is
    // told to the owner's channel, Slack first (notifySecurityEvent -> notifyOwner). With no channel set up yet (a
    // fresh install often has none) the notice is silent by design and the audit lines are the record: the first-run
    // one (mayActAsOwnerOrFirstRun) and this one.
    if (auth?.kind === 'device' && ownerCookieSession(req) === null) {
      logger.info({ username: created.username, device: auth.device }, 'the first dashboard login was created with a device key')
      void notifySecurityEvent(firstLoginNotice(created.username, String(auth.device ?? '')))
    }
    json(res, { ok: true, user: { id: created.id, username: created.username } }, 201)
    return true
  }

  // ---- DELEGAPPROVER1123: delegated approvers, the owner's alone (mayActAsOwner; never the first-run pass) ----------
  // An approver is a login with role 'approver' that may decide approval requests within its scopes, and nothing else
  // (../approver-access.ts). The owner creates it with a password; its TOTP second factor is enrolled in the same step
  // and handed to the owner once (an approver never signs in without one). Disabling it or removing a scope deletes
  // its sessions in the same step, so the change holds from the next request on.

  if (path === '/api/auth/approvers' && method === 'GET') {
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Listing the approvers needs the dashboard login (an owner session).')
      return true
    }
    const approvers = listDashboardUsers().filter((u) => u.role === 'approver')
      .map((u) => ({ ...u, scopes: listApproverScopes(u.id).map((s) => ({ category: s.category, agent: s.agent, created_at: s.created_at })) }))
    json(res, { approvers, delegable_categories: DELEGABLE_APPROVAL_CATEGORIES })
    return true
  }

  if (path === '/api/auth/approvers' && method === 'POST') {
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Creating an approver needs the dashboard login (an owner session).')
      return true
    }
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const username = str(body.username).trim()
    const password = str(body.password)
    if (!USERNAME_RE.test(username)) {
      json(res, { error: 'Invalid username (1-64 chars: letters, digits, . _ -)' }, 400)
      return true
    }
    if (getDashboardUser(username)) {
      json(res, { error: 'User already exists' }, 409)
      return true
    }
    try {
      assertPasswordPolicy(password)
    } catch (err) {
      json(res, { error: err instanceof PasswordPolicyError ? err.message : 'Invalid password' }, 400)
      return true
    }
    const hash = await hashPassword(password)
    let created: ReturnType<typeof createDashboardUser>
    try {
      created = createDashboardUser(username, hash, 'approver')
    } catch (err) {
      if ((err as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
        json(res, { error: 'User already exists' }, 409)
        return true
      }
      throw err
    }
    // The second factor, enrolled now: the file first, then the flag (as /api/auth/totp/enable does).
    const secret = generateTotpSecret()
    const backupCodes = generateBackupCodes()
    saveTotpRecord(created.id, { secret, last_step: -1, backup: backupCodes.map(hashBackupCode), enabled_at: Math.floor(Date.now() / 1000) })
    setDashboardUserTotpEnabled(created.id, true)
    logConfigChange('security.approver_create', null, created.username, auth!.kind)
    logger.info({ username: created.username }, 'approver created')
    // The one response the secret and the backup codes are ever in; the owner hands them to the approver.
    noStoreJson(res, {
      ok: true,
      user: { id: created.id, username: created.username, role: created.role },
      totp: { secret, otpauth_uri: otpauthUri(created.username, secret), backup_codes: backupCodes },
    }, 201)
    return true
  }

  const approverMatch = path.match(/^\/api\/auth\/approvers\/([^/]+)\/(disable|scopes)$/)
  if (approverMatch && (method === 'POST' || method === 'DELETE')) {
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Changing an approver needs the dashboard login (an owner session).')
      return true
    }
    let name: string
    try { name = decodeURIComponent(approverMatch[1]!) } catch { name = '' }
    const user = USERNAME_RE.test(name) ? getDashboardUser(name) : undefined
    if (!user || user.role !== 'approver') {
      json(res, { error: 'Approver not found' }, 404)
      return true
    }
    const action = approverMatch[2]
    if (action === 'disable' && method === 'POST') {
      disableApproverUser(user.id)
      revokeAllForUser(user.id)
      logConfigChange('security.approver_disable', null, user.username, auth!.kind)
      logger.info({ username: user.username }, 'approver disabled, its sessions revoked')
      json(res, { ok: true, disabled: true })
      return true
    }
    if (action === 'scopes') {
      let category: unknown
      let agent: unknown
      if (method === 'POST') {
        let body: Record<string, unknown>
        try {
          body = await parseJsonBody(req)
        } catch {
          json(res, { error: 'Invalid JSON' }, 400)
          return true
        }
        category = body.category
        agent = body.agent
      } else {
        category = ctx.url.searchParams.get('category')
        agent = ctx.url.searchParams.get('agent')
      }
      if (!isScopeCategory(category) || !isScopeAgent(agent)) {
        json(res, { error: 'category (a category key) and agent (an agent id, or * for every agent) are required' }, 400)
        return true
      }
      if (method === 'POST') {
        if (isOwnerOnlyCategory(category)) {
          json(res, { error: `${category} is decided by the owner only`, code: 'owner_only_category' }, 400)
          return true
        }
        const added = addApproverScope(user.id, category, agent, auth?.kind === 'session' ? auth.user ?? null : ownerCookieSession(req))
        logConfigChange('security.approver_scope_add', null, `${user.username} ${category}:${agent}`, auth!.kind)
        json(res, { ok: true, added }, added ? 201 : 200)
        return true
      }
      const removed = removeApproverScope(user.id, category, agent)
      // Revoked at once: the approver signs in again, and from then on decides without this scope.
      revokeAllForUser(user.id)
      logConfigChange('security.approver_scope_remove', null, `${user.username} ${category}:${agent}`, auth!.kind)
      json(res, { ok: true, removed })
      return true
    }
    json(res, { error: 'Method not allowed' }, 405)
    return true
  }

  if (path === '/api/auth/device-keys' && method === 'GET') {
    if (!kindAllowed(auth, DEVICE_KEY_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // FIGURAKULCS1125: a companion key's row also names its recipients (the main agent when none are stored) and its
    // bound address, so the owner sees whom the key can write to. The bound address is the owner's machine: it goes to
    // an owner session only, not to the shared token every agent can read (Dani's note on #3124).
    const owner = mayActAsOwner(auth, req)
    json(res, {
      keys: listDeviceKeys().map((k) => {
        if (k.scope !== 'companion') return k
        const limits = getCompanionKeyLimits(k.id)
        return { ...k, recipients: limits?.recipients ?? [MAIN_AGENT_ID], ...(owner ? { bound_ip: limits?.boundIp ?? null } : {}) }
      }),
    })
    return true
  }

  if (path === '/api/auth/device-keys' && method === 'POST') {
    if (!kindAllowed(auth, DEVICE_KEY_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // OWNERGATE4-1104: before the first login the shared token mints only the FIRST device key ('first-device').
    if (!mayActAsOwnerOrFirstRun(auth, req, 'first-device')) {
      refuseOwner(res, 'Issuing a device key needs the dashboard login (an owner session).')
      return true
    }
    let body: Record<string, unknown>
    try {
      body = await parseJsonBody(req)
    } catch {
      json(res, { error: 'Invalid JSON' }, 400)
      return true
    }
    const name = str(body.name).trim()
    if (!DEVICE_KEY_NAME_RE.test(name)) {
      json(res, { error: 'Invalid device name (1-64 chars: letters, digits, space, . _ -)' }, 400)
      return true
    }
    // DASHOPERATOR1005: an 'operator' key reaches /api/operator/* only and MUST
    // expire (90 days unless set); asking for one without an end date is a 400.
    const scope = body.scope === undefined ? 'full' : body.scope
    if (!(DEVICE_KEY_SCOPES as readonly unknown[]).includes(scope)) {
      json(res, { error: `Invalid scope (${DEVICE_KEY_SCOPES.join(' | ')})` }, 400)
      return true
    }
    // MVDKSCOPE917: a 'messenger' key (sends as itself, reads its own conversation) is the owner's alone, never the
    // first-run path; its name is its sender id, so it must be a canonical id that names nobody else, and the owner
    // lists it in SYSTEM_SENDER_IDS first (the messages route accepts it as `from` only then; not added here).
    if (scope === 'messenger') {
      if (!mayActAsOwner(auth, req)) {
        refuseOwner(res, 'Issuing a messenger key needs the dashboard login (an owner session).')
        return true
      }
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        json(res, { error: 'A messenger key name is its sender id: lowercase a-z, 0-9 and single dashes' }, 400)
        return true
      }
      const taken = messengerNameTaken(name, MAIN_AGENT_ID) ?? (RESERVED_AGENT_IDS.includes(name) ? 'a reserved system id' : null)
      if (taken) {
        json(res, { error: `A messenger key cannot be named like ${taken}` }, 400)
        return true
      }
      if (!parseSystemSenderIds(SYSTEM_SENDER_IDS, sanitizeAgentIdent).has(name)) {
        json(res, { error: `'${name}' is not in SYSTEM_SENDER_IDS: add it to .env and restart the dashboard first, then issue the key` }, 400)
        return true
      }
    }
    // FIGURAKULCS1125: a 'companion' key (the desktop companion) is the owner's alone too. Its name is a label (the
    // sender id is a code constant); it may list the agents it sends to (default: the main agent only) and bind
    // itself to one source address (default: off).
    let companion: Partial<CompanionKeyLimits> | undefined
    if (scope === 'companion') {
      if (!mayActAsOwner(auth, req)) {
        refuseOwner(res, 'Issuing a companion key needs the dashboard login (an owner session).')
        return true
      }
      let recipients: string[] | null = null
      if (body.recipients !== undefined && body.recipients !== null) {
        if (!Array.isArray(body.recipients) || body.recipients.length > 50) {
          json(res, { error: 'recipients must be a list of at most 50 agent ids' }, 400)
          return true
        }
        const seen = new Set<string>()
        for (const r of body.recipients) {
          const invalid = companionRecipientInvalid(r)
          if (invalid) {
            json(res, { error: `Invalid recipient: ${invalid}` }, 400)
            return true
          }
          if (r !== sanitizeAgentIdent(r as string) || (r !== MAIN_AGENT_ID && !isKnownAgent(r as string))) {
            json(res, { error: `Invalid recipient '${String(r)}': not a fleet agent id` }, 400)
            return true
          }
          seen.add(r as string)
        }
        recipients = seen.size > 0 ? [...seen] : null
      }
      let boundIp: string | null = null
      if (body.bound_ip !== undefined && body.bound_ip !== null && body.bound_ip !== '') {
        if (typeof body.bound_ip !== 'string' || isIP(body.bound_ip) === 0) {
          json(res, { error: 'bound_ip must be an IPv4 or IPv6 address' }, 400)
          return true
        }
        boundIp = body.bound_ip
      }
      companion = { recipients, boundIp }
    } else if (body.recipients !== undefined || body.bound_ip !== undefined) {
      json(res, { error: 'recipients and bound_ip are for a companion key only' }, 400)
      return true
    }
    // A messenger key expires under the operator key's rule (MVDKSCOPE917); a companion key too, sooner.
    const mustExpire = scope === 'operator' || scope === 'messenger' || scope === 'companion'
    if (mustExpire && (body.expires_in_days === 0 || body.expires_in_days === null)) {
      json(res, { error: `An ${scope} key must expire` }, 400)
      return true
    }
    // Expiry is opt-in for a full key: absent/0 means it lives until revoked.
    let expiresInDays: number | undefined = scope === 'companion' ? COMPANION_KEY_DEFAULT_EXPIRY_DAYS : mustExpire ? OPERATOR_KEY_DEFAULT_EXPIRY_DAYS : undefined
    if (body.expires_in_days !== undefined && body.expires_in_days !== null && body.expires_in_days !== 0) {
      const n = Number(body.expires_in_days)
      // An operator (or messenger) key has its own, shorter ceiling (a year); a full key keeps 3650.
      const maxDays = scope === 'companion' ? COMPANION_KEY_MAX_EXPIRY_DAYS : mustExpire ? OPERATOR_KEY_MAX_EXPIRY_DAYS : DEVICE_KEY_MAX_EXPIRY_DAYS
      if (!Number.isFinite(n) || n <= 0 || n > maxDays) {
        json(res, { error: `Invalid expires_in_days (1-${maxDays})` }, 400)
        return true
      }
      expiresInDays = n
    }
    const minted = createDeviceKey(name, { expiresInDays, scope: scope as DeviceKeyScope, ...(companion ? { companion } : {}) })
    logger.info({ id: minted.id, name: minted.name, expiresAt: minted.expiresAt, scope: minted.scope }, 'device key minted')
    // `key` is the one and only disclosure of the raw credential.
    json(res, {
      ok: true, id: minted.id, name: minted.name, key: minted.key, created_at: minted.createdAt, expires_at: minted.expiresAt, scope: minted.scope,
      ...(companion ? { recipients: companion.recipients ?? [MAIN_AGENT_ID], bound_ip: companion.boundIp ?? null } : {}),
    }, 201)
    return true
  }

  const deviceKeyMatch = /^\/api\/auth\/device-keys\/(\d+)$/.exec(path)
  if (deviceKeyMatch && method === 'DELETE') {
    if (!kindAllowed(auth, DEVICE_KEY_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    // Every lane passes the owner gate (DEVKEYREVOKETOKEN1104). Revoking a key can lock the owner out of their own
    // Bridge (and drops its SSH line), so the shared access token alone is not enough once a dashboard login exists:
    // every sub-agent can read that token. The browser login (session), the token with the owner's session cookie
    // beside it, and the Bridge's full key with that cookie pass; before the first login nothing does
    // (OWNERGATE4-1104, refuseOwner says to create the login). On the device lane it also writes the audit line
    // naming the owner (Dani 65912 (2)).
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Revoking a device key needs the dashboard login (an owner session).')
      return true
    }
    const id = Number(deviceKeyMatch[1])
    const key = getDeviceKey(id)
    if (!key || !revokeDeviceKey(id)) {
      json(res, { error: 'Device key not found' }, 404)
      return true
    }
    // Bridge-paired key: revoke means BOTH halves at once -- the dashboard
    // key (above) and the SSH authorized_keys line. Idempotent on the SSH
    // side; a failure there must not resurrect the already-revoked key, so it
    // is reported, not rolled back.
    let sshRemoved: boolean | undefined
    if (key.installId) {
      try {
        const removed = await removeBridgeSshAccess(key.installId)
        // A Bridge on this machine was paired without an SSH line: finding none is its normal case, not a failure.
        sshRemoved = key.local && !removed ? undefined : removed
      } catch (err) {
        logger.error({ err, id, installId: key.installId }, 'device key revoked but authorized_keys removal failed')
        sshRemoved = false
      }
      logConfigChange('security.bridge_revoke', null, `${key.name} (${key.installId}) ssh_removed=${sshRemoved ?? 'no_line'}${sshDirOverride() ? ' sshdir_override=1' : ''}`, auth!.kind === 'device' ? `bridge:${ownerCookieSession(req) ?? '?'}` : auth!.kind)
    }
    logger.info({ id, name: key.name, installId: key.installId ?? undefined, sshRemoved }, 'device key revoked')
    json(res, { ok: true, ...(key.installId ? { ssh_removed: sshRemoved } : {}) })
    return true
  }

  const delMatch = /^\/api\/auth\/users\/([^/]+)$/.exec(path)
  if (delMatch && method === 'DELETE') {
    if (!kindAllowed(auth, USER_ADMIN_KINDS) && !bridgeOwner(auth, req)) {
      json(res, FORBIDDEN_KIND, 403)
      return true
    }
    if (!mayActAsOwner(auth, req)) {
      refuseOwner(res, 'Removing a dashboard login needs the dashboard login (an owner session).')
      return true
    }
    const username = decodeURIComponent(delMatch[1]!)
    const user = getDashboardUser(username)
    if (!user) {
      json(res, { error: 'User not found' }, 404)
      return true
    }
    deleteDashboardUser(username)
    revokeAllForUser(user.id)
    // DOCKERHTTPS1119: the removed login's second-factor secret goes with it. A damaged store is not a reason to
    // keep the login: logged, the deletion stands.
    try { removeTotpRecord(user.id) } catch (err) { logger.warn({ err: (err as Error).message }, 'dashboard user deleted, its two-step record could not be removed') }
    // SUPPORTKULCS1109 (terv-v7 3.9): removing a dashboard login takes support access off this machine.
    await takeSupportAccessDown('user_delete')
    // Deleting the last user is the documented way to return to token-only mode.
    logger.info({ username, remaining: countDashboardUsers(true) }, 'dashboard user deleted')
    json(res, { ok: true })
    return true
  }

  return false
}
