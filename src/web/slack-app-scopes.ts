// SLACKVAULTREAD1204 (A1, Samu 38436/38520): the fleet Slack app's bot scopes are extended HERE, in the dashboard
// process, with the app-configuration token pair that never leaves it. The caller names an agent and the scopes; the
// owner's one-shot permission_change approval, bound to exactly that agent and those scopes, is consumed BEFORE the
// first Slack call and stays used even when Slack then fails. Fixed Slack methods only, no general proxy. The pair is
// rotated (tooling.tokens.rotate) only inside this operation, when the access token has expired.
//
// The refresh token is single-use: the rotated pair goes to a 0600 rescue file under store/ before the vault write,
// and the file is removed only after both values read back from the vault. A rescue file left by a failed write is
// stored first by the next call, before anything else happens.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { getSecret, setSecret } from './vault.js'

export const SLACK_ACCESS_ID = 'SLACK_ACCESS_TOKEN'
export const SLACK_REFRESH_ID = 'SLACK_REFRESH_TOKEN'
const PAIR_LABELS: Record<string, string> = {
  [SLACK_ACCESS_ID]: 'Slack app config access token',
  [SLACK_REFRESH_ID]: 'Slack app config refresh token',
}
export const SLACK_CONFIG_RESCUE_FILE = '.slack-config-rescue.json'
export const SLACK_APP_SCOPES_CATEGORY = 'permission_change'
export const SLACK_APP_SCOPES_CONSUMER = 'slack-app-scopes'
/** The op of this operation's anchor (scopeAddHash). GSHAREDFOLDERGATE1219: POST /api/approvals keeps a permission_change
 *  request whose payload carries this op on today's path; it is not a sharing-gate call. */
export const SLACK_APP_SCOPES_OP = 'slack_app_scope_add'
const MAX_SCOPES = 30
const SCOPE_RE = /^[a-z0-9_.:]{1,60}$/
const AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/
const SLACK_TIMEOUT_MS = 30_000

export function rescuePath(): string {
  return join(STORE_DIR, SLACK_CONFIG_RESCUE_FILE)
}

export function isAgentName(v: unknown): v is string {
  return typeof v === 'string' && AGENT_RE.test(v)
}

/** The requested scopes sorted and de-duplicated, or null when any is not scope-shaped or the count is out of range. */
export function normalizeScopes(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SCOPES) return null
  if (!raw.every((s) => typeof s === 'string' && SCOPE_RE.test(s))) return null
  return [...new Set(raw as string[])].sort()
}

/** The approval's content_hash: this operation, this agent, these (normalized) scopes, and nothing else. */
export function scopeAddHash(agent: string, scopes: string[]): string {
  return createHash('sha256').update(JSON.stringify({ op: SLACK_APP_SCOPES_OP, agent, scopes })).digest('hex')
}

export function botTokenId(agent: string): string {
  return `${agent}_Slack_xoxb`
}

/** A failure the route reports: the step and Slack's error code (or a fixed word). Never a token or a response body. */
export class SlackScopeError extends Error {
  constructor(readonly stage: string, readonly code: string) {
    super(`${stage}: ${code}`)
  }
}

// Only Slack's own error codes pass through; anything else is reported as 'unexpected'.
function errorCode(v: unknown): string {
  return typeof v === 'string' && /^[a-z0-9_]{1,64}$/.test(v) ? v : 'unexpected'
}

type SlackMethod = 'auth.test' | 'bots.info' | 'apps.manifest.export' | 'apps.manifest.update' | 'tooling.tokens.rotate'
export type SlackCall = (method: SlackMethod, token: string, params: Record<string, string>) => Promise<Record<string, unknown>>

const defaultSlackCall: SlackCall = async (method, token, params) => {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
  if (token) headers.Authorization = `Bearer ${token}`
  let res: Response
  try {
    res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST', headers, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    })
  } catch {
    throw new SlackScopeError(method, 'network')
  }
  try {
    const body = await res.json()
    if (body && typeof body === 'object') return body as Record<string, unknown>
  } catch { /* fall through */ }
  throw new SlackScopeError(method, 'bad_response')
}

let slackCall: SlackCall = defaultSlackCall
export function _setSlackCallForTest(fn: SlackCall | null): void { slackCall = fn ?? defaultSlackCall }

// Single-flight (Samu 38520 1): one operation at a time, so two calls never rotate the single-use pair twice.
let running = false
export function tryAcquire(): boolean {
  if (running) return false
  running = true
  return true
}
export function release(): void { running = false }

function storePair(access: string, refresh: string): boolean {
  try {
    setSecret(SLACK_ACCESS_ID, PAIR_LABELS[SLACK_ACCESS_ID], access)
    setSecret(SLACK_REFRESH_ID, PAIR_LABELS[SLACK_REFRESH_ID], refresh)
    return getSecret(SLACK_ACCESS_ID) === access && getSecret(SLACK_REFRESH_ID) === refresh
  } catch {
    return false
  }
}

/** Stores a pair a failed earlier rotation left in the rescue file. True when there is none or it is stored now. */
export function restorePendingRescue(): boolean {
  const p = rescuePath()
  if (!existsSync(p)) return true
  let pair: Record<string, unknown>
  try { pair = JSON.parse(readFileSync(p, 'utf8')) } catch { return false }
  const access = pair?.[SLACK_ACCESS_ID], refresh = pair?.[SLACK_REFRESH_ID]
  if (typeof access !== 'string' || typeof refresh !== 'string' || !access || !refresh) return false
  if (!storePair(access, refresh)) return false
  unlinkSync(p)
  return true
}

async function rotatePair(): Promise<string> {
  const refresh = getSecret(SLACK_REFRESH_ID)
  if (!refresh) throw new SlackScopeError('rotate', 'no_refresh_token')
  const rot = await slackCall('tooling.tokens.rotate', '', { refresh_token: refresh })
  if (rot.ok !== true || typeof rot.token !== 'string' || typeof rot.refresh_token !== 'string') {
    throw new SlackScopeError('rotate', errorCode(rot.error))
  }
  // The response is the only copy of the new pair: on disk (0600) before the vault write. A failed rescue write does
  // not stop the vault write.
  let rescued = false
  try {
    atomicWriteFileSync(rescuePath(), JSON.stringify({ [SLACK_ACCESS_ID]: rot.token, [SLACK_REFRESH_ID]: rot.refresh_token }), { mode: 0o600 })
    rescued = true
  } catch { /* reported below only if the vault write fails too */ }
  if (!storePair(rot.token, rot.refresh_token)) {
    throw new SlackScopeError('rotate_store', rescued ? 'rescue_file_kept' : 'pair_lost')
  }
  if (rescued) unlinkSync(rescuePath())
  return rot.token
}

function botScopes(exp: Record<string, unknown>): string[] {
  const scopes = (exp.manifest as any)?.oauth_config?.scopes?.bot
  return Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : []
}

export interface ScopeAddResult {
  app_id: string
  before: string[]
  added: string[]
  after: string[]
  permissions_updated: boolean | null
  rotated: boolean
}

/** The operation itself. The caller holds the lock and has consumed the approval. */
export async function addAppScopes(agent: string, scopes: string[]): Promise<ScopeAddResult> {
  const bot = getSecret(botTokenId(agent))
  if (!bot) throw new SlackScopeError('bot_token', 'not_found')
  const at = await slackCall('auth.test', bot, {})
  if (at.ok !== true || typeof at.bot_id !== 'string') throw new SlackScopeError('auth.test', errorCode(at.error))
  const info = await slackCall('bots.info', bot, { bot: at.bot_id })
  const appId = (info.bot as any)?.app_id
  if (info.ok !== true || typeof appId !== 'string') throw new SlackScopeError('bots.info', errorCode(info.error))

  let cfg = getSecret(SLACK_ACCESS_ID)
  if (!cfg) throw new SlackScopeError('config_token', 'not_found')
  let rotated = false
  let exp = await slackCall('apps.manifest.export', cfg, { app_id: appId })
  if (exp.ok !== true && (exp.error === 'token_expired' || exp.error === 'invalid_auth')) {
    cfg = await rotatePair()
    rotated = true
    exp = await slackCall('apps.manifest.export', cfg, { app_id: appId })
  }
  if (exp.ok !== true || !exp.manifest || typeof exp.manifest !== 'object') {
    throw new SlackScopeError('apps.manifest.export', errorCode(exp.error))
  }
  const before = botScopes(exp)
  const added = scopes.filter((s) => !before.includes(s))
  if (added.length === 0) return { app_id: appId, before, added, after: before, permissions_updated: null, rotated }

  const manifest = exp.manifest as any
  manifest.oauth_config ??= {}
  manifest.oauth_config.scopes ??= {}
  manifest.oauth_config.scopes.bot = [...before, ...added]
  const up = await slackCall('apps.manifest.update', cfg, { app_id: appId, manifest: JSON.stringify(manifest) })
  if (up.ok !== true) throw new SlackScopeError('apps.manifest.update', errorCode(up.error))
  const chk = await slackCall('apps.manifest.export', cfg, { app_id: appId })
  if (chk.ok !== true) throw new SlackScopeError('readback', errorCode(chk.error))
  return {
    app_id: appId, before, added, after: botScopes(chk),
    permissions_updated: typeof up.permissions_updated === 'boolean' ? up.permissions_updated : null, rotated,
  }
}
