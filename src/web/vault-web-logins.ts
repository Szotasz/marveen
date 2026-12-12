// Web logins in the vault (VAULTLOGIN1112, plan agents/samu/work/vaultlogin-terv.md, the owner chose variant A).
//
// An entry is one exact origin with a username and a password. The password is stored in the AES-256-GCM vault as
// web-login-<id> and is read ONLY in-process, by the filler (vault-web-login-filler.ts), which types it into the
// calling agent's own browser. No generic vault path serves, resolves, binds or writes it (isWebLoginSecretId).
// The row in vault_web_logins holds what is not secret. An entry may have ONE extra field (a company id on the same form,
// Partslink24): its selector and label are in the row, its value in the vault as web-login-<id>.extra, read the same way.
// An entry may also name a start URL on ANOTHER origin (an OIDC login whose form is reached only through the app's own
// redirect, VAULTSTARTURL1209): the browser opens it first, and everything after that is gated on the entry's origin
// exactly as without it. The password is never typed on the start URL's origin.
//
// Two owner switches per entry (VAULTKEEPOPEN1210), both off by default: keepOpenOnSuccess leaves the tab open after a
// successful login, so the agent can read a page that shows its content right after the password (a portal that keeps
// no session); allowAgentUrl lets the agent name, per call, the page to open, on the entry's own origin only (a
// per-message link such as an encrypted mail notice). The per-call URL is never stored.
//
// allowed_agents: an empty list (the default) means NO agent may use the entry; the owner turns it on per entry.
// A wrong password, and an unknown outcome after the password was submitted (VAULTUNKNOWNLOCK1129), lock the entry until
// the owner unlocks it (no second guess that could lock the account on the site); any other non-success (2FA, an
// unknown outcome before the submit, origin mismatch, no form) starts a 15-minute cool-down.
import { getDb } from '../db.js'
import { deleteSecret, getSecret, setSecret } from './vault.js'
import { WEB_LOGIN_SECRET_PREFIX } from './vault-acl.js'

export type LoginOutcome = 'success' | '2fa' | 'wrong' | 'unknown' | 'origin-mismatch' | 'no-form' | 'browser-unavailable'

export const WEB_LOGIN_COOLDOWN_SECONDS = 15 * 60
const SELECTOR_MAX = 200
const USERNAME_MAX = 320
const EXTRA_LABEL_MAX = 64
const EXTRA_VALUE_MAX = 320
const START_URL_MAX = 2048

export interface WebLoginRow {
  id: string
  origin: string
  username: string
  login_url: string | null
  start_url: string | null
  user_selector: string | null
  pass_selector: string | null
  extra_selector: string | null
  extra_label: string | null
  keep_open_on_success?: number | null
  allow_agent_url?: number | null
  allowed_agents: string
  locked_at: number | null
  last_result: string | null
  last_attempt_at: number | null
  last_agent: string | null
  created_at: number
  updated_at: number
}

export interface WebLogin {
  id: string
  origin: string
  username: string
  loginUrl: string | null
  /** Where the browser starts when it is not the login page itself: may be on another origin (VAULTSTARTURL1209).
   *  Only the navigation uses it; every origin check still compares against `origin`. */
  startUrl: string | null
  userSelector: string | null
  passSelector: string | null
  /** The optional third field (a company id): where it goes and its label. Set exactly when its secret is stored. */
  extraSelector: string | null
  extraLabel: string | null
  /** VAULTKEEPOPEN1210: after a success the filler leaves the tab open (the password fields are still emptied). */
  keepOpenOnSuccess: boolean
  /** VAULTKEEPOPEN1210: the agent may pass a per-call url on the entry's own origin (normalizeLoginUrl). */
  allowAgentUrl: boolean
  allowedAgents: string[]
  lockedAt: number | null
  lastResult: string | null
  lastAttemptAt: number | null
  lastAgent: string | null
  createdAt: number
  updatedAt: number
}

export function webLoginSecretId(id: string): string {
  return `${WEB_LOGIN_SECRET_PREFIX}${id}`
}

/** The extra field's value: web-login-<id>.extra. An entry id never holds a dot (ID_RE), so this cannot be another
 *  entry's password id, and the shared prefix keeps it behind isWebLoginSecretId like the password. */
export function webLoginExtraSecretId(id: string): string {
  return `${WEB_LOGIN_SECRET_PREFIX}${id}.extra`
}

function parseAgents(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown
    return Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string' && a.length > 0) : []
  } catch {
    return []
  }
}

function toWebLogin(r: WebLoginRow): WebLogin {
  return {
    id: r.id,
    origin: r.origin,
    username: r.username,
    loginUrl: r.login_url,
    startUrl: r.start_url ?? null,
    userSelector: r.user_selector,
    passSelector: r.pass_selector,
    extraSelector: r.extra_selector ?? null,
    extraLabel: r.extra_label ?? null,
    keepOpenOnSuccess: r.keep_open_on_success === 1,
    allowAgentUrl: r.allow_agent_url === 1,
    allowedAgents: parseAgents(r.allowed_agents),
    lockedAt: r.locked_at,
    lastResult: r.last_result,
    lastAttemptAt: r.last_attempt_at,
    lastAgent: r.last_agent,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listWebLogins(): WebLogin[] {
  return (getDb().prepare('SELECT * FROM vault_web_logins ORDER BY origin ASC, username ASC').all() as WebLoginRow[]).map(toWebLogin)
}

export function getWebLogin(id: string): WebLogin | null {
  const r = getDb().prepare('SELECT * FROM vault_web_logins WHERE id = ?').get(id) as WebLoginRow | undefined
  return r ? toWebLogin(r) : null
}

/** The password, for the filler only. Never logged, never put into a response. */
export function readWebLoginPassword(id: string): string | null {
  return getSecret(webLoginSecretId(id))
}

/** The extra field's value, for the filler only. Never logged, never put into a response. */
export function readWebLoginExtra(id: string): string | null {
  return getSecret(webLoginExtraSecretId(id))
}

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

/**
 * The exact origin (scheme, host, port), as URL.origin prints it. https only, except a loopback host (a local test
 * page), which may be http. No path, query, fragment or credentials.
 */
export function normalizeOrigin(input: unknown): string | null {
  if (typeof input !== 'string' || !input.trim()) return null
  let u: URL
  try { u = new URL(input.trim()) } catch { return null }
  if (u.username || u.password) return null
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return null
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return null
  return u.origin
}

/** A login page URL on the entry's own origin, or null when it is not one. */
export function normalizeLoginUrl(input: unknown, origin: string): string | null {
  if (typeof input !== 'string' || !input.trim()) return null
  let u: URL
  try { u = new URL(input.trim()) } catch { return null }
  if (u.username || u.password || u.origin !== origin) return null
  return u.href
}

/**
 * A start URL (VAULTSTARTURL1209): the page the browser opens first, which MAY be on another origin than the entry's
 * (an app whose login form is reached only through its own OIDC redirect, with a one-time state in the URL). https only,
 * except a loopback host (a local test page), which may be http; no credentials; at most 2048 characters. Null when it
 * is not one. The password is still typed only on the entry's own origin: the filler's gates do not read this.
 */
export function normalizeStartUrl(input: unknown): string | null {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > START_URL_MAX) return null
  let u: URL
  try { u = new URL(input.trim()) } catch { return null }
  if (u.username || u.password) return null
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return null
  return u.href.length > START_URL_MAX ? null : u.href
}

/** The page the filler opens first: the start URL if set, else the login page, else the origin's root. */
export function navigationTarget(e: Pick<WebLogin, 'origin' | 'loginUrl' | 'startUrl'>): string {
  return e.startUrl ?? e.loginUrl ?? `${e.origin}/`
}

export function slugFromOrigin(origin: string): string {
  return new URL(origin).host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'login'
}

function optionalSelector(v: unknown): string | null | undefined {
  if (v === undefined) return undefined
  if (v === null || v === '') return null
  if (typeof v !== 'string' || v.length > SELECTOR_MAX) return undefined
  return v.trim() || null
}

export interface WebLoginInput {
  origin?: unknown
  username?: unknown
  password?: unknown
  loginUrl?: unknown
  /** Optional; may be on another origin (normalizeStartUrl). null or '' removes it. */
  startUrl?: unknown
  userSelector?: unknown
  passSelector?: unknown
  /** The extra field's value: a non-empty string sets it, null or '' removes the field (value, selector, label). */
  extraValue?: unknown
  /** Required while the entry has an extra value. */
  extraSelector?: unknown
  extraLabel?: unknown
  /** Booleans only; omitted keeps the stored value (false on create). */
  keepOpenOnSuccess?: unknown
  allowAgentUrl?: unknown
  allowedAgents?: unknown
}

const FLAGS = [['keepOpenOnSuccess', 'keep_open_on_success'], ['allowAgentUrl', 'allow_agent_url']] as const

/** The owner switches the input sets: a boolean each, or an error for anything else. Omitted ones are left out. */
function planFlags(input: WebLoginInput): Array<[string, number]> | WebLoginWriteError {
  const out: Array<[string, number]> = []
  for (const [key, col] of FLAGS) {
    const v = input[key]
    if (v === undefined) continue
    if (typeof v !== 'boolean') return { error: `${key} must be true or false`, status: 400 }
    out.push([col, v ? 1 : 0])
  }
  return out
}

type ExtraPlan =
  | { kind: 'keep' }
  | { kind: 'clear' }
  | { kind: 'set'; value: string | null; selector: string; label: string | null }

/**
 * What the input does to the extra field, given whether the entry has one now. Omitted extraValue keeps the stored
 * value (the edit form sends an empty value for "unchanged"), and then a selector or label change applies to it.
 */
function planExtra(input: WebLoginInput, has: { value: boolean; selector: string | null; label: string | null }): ExtraPlan | WebLoginWriteError {
  const clearing = input.extraValue === null || input.extraValue === ''
  if (clearing) return { kind: 'clear' }
  let value: string | null = null
  if (input.extraValue !== undefined) {
    if (typeof input.extraValue !== 'string' || input.extraValue.length > EXTRA_VALUE_MAX) return { error: 'extraValue must be a string (at most 320 characters)', status: 400 }
    value = input.extraValue
  }
  if (value === null && input.extraSelector === undefined && input.extraLabel === undefined) return { kind: 'keep' }
  if (value === null && !has.value) {
    // A selector or a label without a value to go with it: nothing to fill. An explicit clear of both is fine.
    const selEmpty = input.extraSelector === undefined || input.extraSelector === null || input.extraSelector === ''
    const labEmpty = input.extraLabel === undefined || input.extraLabel === null || input.extraLabel === ''
    return selEmpty && labEmpty ? { kind: 'keep' } : { error: 'extraValue is required with extraSelector or extraLabel', status: 400 }
  }
  const sel = input.extraSelector === undefined ? has.selector : optionalSelector(input.extraSelector)
  if (sel === undefined) return { error: 'extraSelector is too long', status: 400 }
  if (!sel) return { error: 'extraSelector is required with an extra value', status: 400 }
  let label = has.label
  if (input.extraLabel !== undefined) {
    if (input.extraLabel !== null && typeof input.extraLabel !== 'string') return { error: 'extraLabel must be a string', status: 400 }
    label = typeof input.extraLabel === 'string' ? input.extraLabel.trim() || null : null
    if (label !== null && label.length > EXTRA_LABEL_MAX) return { error: 'extraLabel is too long (at most 64 characters)', status: 400 }
  }
  return { kind: 'set', value, selector: sel, label }
}

/** Agent names the entry may list: only known sub-agents (the caller passes the roster), no duplicates. */
export function validateAllowedAgents(v: unknown, known: readonly string[]): string[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v)) return null
  const out: string[] = []
  for (const a of v) {
    if (typeof a !== 'string' || !known.includes(a)) return null
    if (!out.includes(a)) out.push(a)
  }
  return out
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export type WebLoginWriteError = { error: string; status: number }

const START_URL_ERROR = 'startUrl must be an https URL without credentials (at most 2048 characters)'

export function createWebLogin(input: WebLoginInput, knownAgents: readonly string[]): WebLogin | WebLoginWriteError {
  const origin = normalizeOrigin(input.origin)
  if (!origin) return { error: 'origin must be an exact https origin (scheme, host and port, nothing else)', status: 400 }
  const username = typeof input.username === 'string' ? input.username.trim() : ''
  if (!username || username.length > USERNAME_MAX) return { error: 'username is required', status: 400 }
  if (typeof input.password !== 'string' || input.password.length === 0) return { error: 'password is required', status: 400 }
  let loginUrl: string | null = null
  if (input.loginUrl !== undefined && input.loginUrl !== null && input.loginUrl !== '') {
    loginUrl = normalizeLoginUrl(input.loginUrl, origin)
    if (!loginUrl) return { error: 'loginUrl must be a URL on the same origin', status: 400 }
  }
  let startUrl: string | null = null
  if (input.startUrl !== undefined && input.startUrl !== null && input.startUrl !== '') {
    startUrl = normalizeStartUrl(input.startUrl)
    if (!startUrl) return { error: START_URL_ERROR, status: 400 }
  }
  const userSelector = optionalSelector(input.userSelector)
  const passSelector = optionalSelector(input.passSelector)
  if (userSelector === undefined && input.userSelector !== undefined) return { error: 'userSelector is too long', status: 400 }
  if (passSelector === undefined && input.passSelector !== undefined) return { error: 'passSelector is too long', status: 400 }
  const allowed = validateAllowedAgents(input.allowedAgents, knownAgents)
  if (!allowed) return { error: 'allowedAgents must list known sub-agents only', status: 400 }
  const extra = planExtra(input, { value: false, selector: null, label: null })
  if ('error' in extra) return extra
  const flags = planFlags(input)
  if ('error' in flags) return flags
  const flag = (col: string): number => flags.find(([c]) => c === col)?.[1] ?? 0

  const base = slugFromOrigin(origin)
  let id = base
  for (let n = 2; getWebLogin(id); n++) id = `${base}-${n}`
  if (!ID_RE.test(id)) return { error: 'Could not derive an id', status: 400 }

  setSecret(webLoginSecretId(id), `Web login: ${origin} (${username})`, input.password)
  const withExtra = extra.kind === 'set' && extra.value !== null
  if (withExtra) setSecret(webLoginExtraSecretId(id), `Web login extra: ${origin} (${username})`, extra.value!)
  const now = Math.floor(Date.now() / 1000)
  getDb().prepare(
    `INSERT INTO vault_web_logins (id, origin, username, login_url, start_url, user_selector, pass_selector, extra_selector, extra_label,
       keep_open_on_success, allow_agent_url, allowed_agents, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, origin, username, loginUrl, startUrl, userSelector ?? null, passSelector ?? null,
    withExtra ? extra.selector : null, withExtra ? extra.label : null,
    flag('keep_open_on_success'), flag('allow_agent_url'), JSON.stringify(allowed), now, now)
  return getWebLogin(id)!
}

export function updateWebLogin(id: string, input: WebLoginInput, knownAgents: readonly string[]): WebLogin | WebLoginWriteError {
  const existing = getWebLogin(id)
  if (!existing) return { error: 'Not found', status: 404 }
  const sets: string[] = []
  const vals: unknown[] = []
  if (input.username !== undefined) {
    const u = typeof input.username === 'string' ? input.username.trim() : ''
    if (!u || u.length > USERNAME_MAX) return { error: 'username must not be empty', status: 400 }
    sets.push('username = ?'); vals.push(u)
  }
  if (input.loginUrl !== undefined) {
    if (input.loginUrl === null || input.loginUrl === '') { sets.push('login_url = NULL') } else {
      const l = normalizeLoginUrl(input.loginUrl, existing.origin)
      if (!l) return { error: 'loginUrl must be a URL on the same origin', status: 400 }
      sets.push('login_url = ?'); vals.push(l)
    }
  }
  if (input.startUrl !== undefined) {
    if (input.startUrl === null || input.startUrl === '') { sets.push('start_url = NULL') } else {
      const s = normalizeStartUrl(input.startUrl)
      if (!s) return { error: START_URL_ERROR, status: 400 }
      sets.push('start_url = ?'); vals.push(s)
    }
  }
  for (const [key, col] of [['userSelector', 'user_selector'], ['passSelector', 'pass_selector']] as const) {
    if (input[key] === undefined) continue
    const sel = optionalSelector(input[key])
    if (sel === undefined) return { error: `${key} is too long`, status: 400 }
    sets.push(`${col} = ?`); vals.push(sel)
  }
  if (input.allowedAgents !== undefined) {
    const allowed = validateAllowedAgents(input.allowedAgents, knownAgents)
    if (!allowed) return { error: 'allowedAgents must list known sub-agents only', status: 400 }
    sets.push('allowed_agents = ?'); vals.push(JSON.stringify(allowed))
  }
  const flags = planFlags(input)
  if ('error' in flags) return flags
  for (const [col, v] of flags) { sets.push(`${col} = ?`); vals.push(v) }
  const extra = planExtra(input, { value: existing.extraSelector !== null, selector: existing.extraSelector, label: existing.extraLabel })
  if ('error' in extra) return extra
  if (input.password !== undefined) {
    if (typeof input.password !== 'string' || input.password.length === 0) return { error: 'password must not be empty', status: 400 }
    const label = `Web login: ${existing.origin} (${typeof input.username === 'string' && input.username.trim() ? input.username.trim() : existing.username})`
    setSecret(webLoginSecretId(id), label, input.password)
    // A new password is a new chance: the lock from the old one is lifted.
    sets.push('locked_at = NULL')
  }
  // Every check has passed: the extra field's secret is written (or removed) only now.
  if (extra.kind === 'clear') {
    deleteSecret(webLoginExtraSecretId(id))
    sets.push('extra_selector = NULL', 'extra_label = NULL')
  } else if (extra.kind === 'set') {
    if (extra.value !== null) {
      const user = typeof input.username === 'string' && input.username.trim() ? input.username.trim() : existing.username
      setSecret(webLoginExtraSecretId(id), `Web login extra: ${existing.origin} (${user})`, extra.value)
    }
    sets.push('extra_selector = ?', 'extra_label = ?'); vals.push(extra.selector, extra.label)
  }
  sets.push('updated_at = ?'); vals.push(Math.floor(Date.now() / 1000))
  getDb().prepare(`UPDATE vault_web_logins SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id)
  return getWebLogin(id)!
}

export function deleteWebLogin(id: string): boolean {
  const deleted = getDb().prepare('DELETE FROM vault_web_logins WHERE id = ?').run(id).changes > 0
  if (deleted) { deleteSecret(webLoginSecretId(id)); deleteSecret(webLoginExtraSecretId(id)) }
  return deleted
}

export function unlockWebLogin(id: string): boolean {
  return getDb().prepare('UPDATE vault_web_logins SET locked_at = NULL, updated_at = ? WHERE id = ?')
    .run(Math.floor(Date.now() / 1000), id).changes > 0
}

// ---------------------------------------------------------------------------
// The attempt rules (pure) and the record of an attempt
// ---------------------------------------------------------------------------

export type AttemptRefusal = 'not-allowed' | 'locked' | 'cooldown'

/** A page answered, and it was not a login: no second try for 15 minutes. A browser that did not start is not the
 *  site's answer, so it does not count (and a wrong password, or an unknown outcome after the submit, locks instead,
 *  see recordAttempt). */
const COOLDOWN_OUTCOMES: readonly string[] = ['2fa', 'unknown', 'origin-mismatch', 'no-form']

/** Whether this agent may try this entry now. An empty allowedAgents list allows nobody. */
export function attemptRefusal(entry: WebLogin, agent: string, nowSec: number): AttemptRefusal | null {
  if (!entry.allowedAgents.includes(agent)) return 'not-allowed'
  if (entry.lockedAt !== null) return 'locked'
  if (entry.lastResult !== null && COOLDOWN_OUTCOMES.includes(entry.lastResult) && entry.lastAttemptAt !== null
      && nowSec - entry.lastAttemptAt < WEB_LOGIN_COOLDOWN_SECONDS) return 'cooldown'
  return null
}

/** A wrong password locks the entry, and so does an unknown outcome after the password was submitted: the site may
 *  have counted it as a failed login (VAULTUNKNOWNLOCK1129). An origin change after the password was typed locks too:
 *  the page that left its origin may have taken the value (VAULTFILLLOCK1130). */
export function recordAttempt(id: string, agent: string, outcome: LoginOutcome, submitted: boolean, nowSec: number): void {
  getDb().prepare(
    `UPDATE vault_web_logins SET last_result = ?, last_attempt_at = ?, last_agent = ?,
       locked_at = CASE WHEN ? THEN ? ELSE locked_at END
     WHERE id = ?`,
  ).run(outcome, nowSec, agent, outcome === 'wrong' || (submitted && (outcome === 'unknown' || outcome === 'origin-mismatch')) ? 1 : 0, nowSec, id)
}

/** Every sub-agent some entry allows: these get the browser and its MCP server. */
export function agentsWithWebLogins(): string[] {
  const out = new Set<string>()
  for (const e of listWebLogins()) for (const a of e.allowedAgents) out.add(a)
  return [...out].sort()
}
