// /api/vault/web-logins (VAULTLOGIN1112): the vault's web logins.
//
//   GET    /api/vault/web-logins            list, never a password
//   POST   /api/vault/web-logins            create (owner)
//   PUT    /api/vault/web-logins/:id        change, a new password included (owner)
//   DELETE /api/vault/web-logins/:id        delete, the password with it (owner)
//   POST   /api/vault/web-logins/:id/unlock lift the lock (owner)
//   POST   /api/vault/web-logins/:id/login  an AGENT logs in, in its own browser; the answer is the outcome only
//
// Who the calling agent is: a sub-agent's own token (AGENT_TOKENS), or the name the shared token claims (X-Agent-Id).
// The claim is self-asserted, the same trust the vault allowlist gives it; a caller that names no agent is refused,
// because the login happens in a named agent's browser. Every agent runs as the same OS user, so this is an access
// rule, not isolation (plan point 7).
import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import type { RouteContext } from './types.js'
import { mayActAsOwner, refuseOwner } from './auth.js'
import { claimedAgentOf } from '../vault-acl.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { listAgentNames } from '../agent-config.js'
import {
  attemptRefusal,
  createWebLogin,
  deleteWebLogin,
  getWebLogin,
  listWebLogins,
  loginReason,
  navigationTarget,
  readWebLoginExtra,
  readWebLoginPassword,
  recordAttempt,
  unlockWebLogin,
  updateWebLogin,
  type LoginOutcome,
  type WebLogin,
} from '../vault-web-logins.js'
import { agentBrowserOutputDir, cleanOutputDirSince, ensureAgentBrowser, syncAgentBrowserMcp } from '../agent-browser.js'
import { fillWebLogin, type AfterSubmitSeen, type FillRequest, type FillResult } from '../vault-web-login-filler.js'

const BODY_MAX_BYTES = 16 * 1024

/** Test seam: the browser and the filler. */
export const webLoginDeps = {
  ensureBrowser: (agent: string): Promise<string | null> => ensureAgentBrowser(agent),
  fill: (req: FillRequest): Promise<FillResult> => fillWebLogin(req),
  outputDir: (agent: string): string => agentBrowserOutputDir(agent),
  syncMcp: (notSaved: string[]): Promise<string[]> => syncAgentBrowserMcp(notSaved),
  /** VAULTLOGINFOLLOW1123 N4: when the second sweep of the output folder runs after the answer. */
  secondSweepDelayMs: 3000,
}

function toApi(e: WebLogin) {
  return {
    id: e.id,
    origin: e.origin,
    username: e.username,
    loginUrl: e.loginUrl,
    startUrl: e.startUrl,
    userSelector: e.userSelector,
    passSelector: e.passSelector,
    // The extra field: where it goes and its label, and whether a value is stored. Never the value.
    extraSelector: e.extraSelector,
    extraLabel: e.extraLabel,
    hasExtra: e.extraSelector !== null,
    allowedAgents: e.allowedAgents,
    locked: e.lockedAt !== null,
    lastResult: e.lastResult,
    lastReason: e.lastReason,
    lastAttemptAt: e.lastAttemptAt ? new Date(e.lastAttemptAt * 1000).toISOString() : null,
    lastAgent: e.lastAgent,
  }
}

/** What an agent may see of an entry that allows it: what vault-login needs and what tells it why a login was refused. */
function toAgentApi(e: WebLogin) {
  return {
    id: e.id,
    origin: e.origin,
    loginUrl: e.loginUrl,
    locked: e.lockedAt !== null,
    lastResult: e.lastResult,
    lastReason: e.lastReason,
    lastAttemptAt: e.lastAttemptAt ? new Date(e.lastAttemptAt * 1000).toISOString() : null,
  }
}

/** What the main agent sees of every entry (COMTEXHELPER1205): enough to delegate a login to an allowed sub-agent. */
function toMainAgentApi(e: WebLogin) {
  return { id: e.id, origin: e.origin, allowedAgents: e.allowedAgents, locked: e.lockedAt !== null }
}

/** The agent a caller speaks for: a sub-agent's own token, or the name the shared token claims (self-asserted). */
function callerAgent(ctx: RouteContext): string | null {
  return ctx.auth?.kind === 'token' && ctx.auth.tokenAgent ? ctx.auth.tokenAgent : claimedAgentOf(ctx.auth)
}

async function readJson(ctx: RouteContext): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse((await readBody(ctx.req, { maxBytes: BODY_MAX_BYTES })).toString() || '{}') as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function writeRefused(ctx: RouteContext, what: string): boolean {
  if (mayActAsOwner(ctx.auth, ctx.req)) return false
  refuseOwner(ctx.res, `${what} needs the dashboard login (an owner session).`)
  return true
}

/** The web login itself is saved by now: the answer says which agents to restart, and which could not follow and why. */
async function syncMcpQuietly(): Promise<{ restartAgents: string[]; errors?: string[] }> {
  const errors: string[] = []
  let restartAgents: string[] = []
  try { restartAgents = await webLoginDeps.syncMcp(errors) } catch (err) {
    logger.warn({ err: (err as Error).message }, 'vault web login: MCP sync failed')
    errors.push((err as Error).message)
  }
  return { restartAgents, ...(errors.length ? { errors } : {}) }
}

/** One login at a time per agent: two fills in one browser would race for the same page. */
const busy = new Set<string>()

export async function tryHandleVaultWebLogins(ctx: RouteContext): Promise<boolean> {
  const { res, path, method } = ctx
  if (!path.startsWith('/api/vault/web-logins')) return false

  if (path === '/api/vault/web-logins' && method === 'GET') {
    // VAULTLOGINFOLLOW1123 N2: the owner sees every entry in full. Anyone else sees only the entries that allow the
    // agent it names (its own token, or the X-Agent-Id claim), without the username and the selectors: enough to call
    // vault-login with the id, nothing about the account. A caller that names no agent gets an empty list.
    if (mayActAsOwner(ctx.auth, ctx.req)) { json(res, { logins: listWebLogins().map(toApi) }); return true }
    // COMTEXHELPER1205: the main agent (the shared token naming it) may not log in itself (an entry allows sub-agents
    // only), so its own-entries list was always empty. It delegates instead: every entry with the agents it allows,
    // still without the username and the selectors. A sub-agent's own token never reaches this (tokenAgent wins).
    if (!(ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) && claimedAgentOf(ctx.auth) === MAIN_AGENT_ID) {
      json(res, { logins: listWebLogins().map(toMainAgentApi) })
      return true
    }
    const agent = callerAgent(ctx)
    const own = agent ? listWebLogins().filter((e) => e.allowedAgents.includes(agent)) : []
    json(res, { logins: own.map(toAgentApi) })
    return true
  }

  if (path === '/api/vault/web-logins' && method === 'POST') {
    if (writeRefused(ctx, 'Adding a web login')) return true
    const body = await readJson(ctx)
    if (!body) { json(res, { error: 'Invalid JSON body' }, 400); return true }
    const r = createWebLogin(body, listAgentNames())
    if ('error' in r) { json(res, { error: r.error }, r.status); return true }
    logger.info({ event: 'vault-web-login-created', id: r.id, origin: r.origin }, 'vault web login created')
    json(res, { login: toApi(r), ...(await syncMcpQuietly()) }, 201)
    return true
  }

  const one = path.match(/^\/api\/vault\/web-logins\/([a-z0-9-]{1,64})(?:\/(unlock|login))?$/)
  if (!one) { json(res, { error: 'Not found' }, 404); return true }
  const id = one[1]!
  const action = one[2]

  if (!action && method === 'PUT') {
    if (writeRefused(ctx, 'Changing a web login')) return true
    const body = await readJson(ctx)
    if (!body) { json(res, { error: 'Invalid JSON body' }, 400); return true }
    const r = updateWebLogin(id, body, listAgentNames())
    if ('error' in r) { json(res, { error: r.error }, r.status); return true }
    logger.info({ event: 'vault-web-login-updated', id, password: body.password !== undefined, extra: body.extraValue !== undefined }, 'vault web login updated')
    json(res, { login: toApi(r), ...(await syncMcpQuietly()) })
    return true
  }

  if (!action && method === 'DELETE') {
    if (writeRefused(ctx, 'Removing a web login')) return true
    if (!deleteWebLogin(id)) { json(res, { error: 'Not found' }, 404); return true }
    logger.info({ event: 'vault-web-login-deleted', id }, 'vault web login deleted')
    json(res, { ok: true, ...(await syncMcpQuietly()) })
    return true
  }

  if (action === 'unlock' && method === 'POST') {
    if (writeRefused(ctx, 'Unlocking a web login')) return true
    if (!unlockWebLogin(id)) { json(res, { error: 'Not found' }, 404); return true }
    logger.info({ event: 'vault-web-login-unlocked', id }, 'vault web login unlocked')
    json(res, { ok: true })
    return true
  }

  if (action === 'login' && method === 'POST') {
    const agent = callerAgent(ctx)
    const entry = getWebLogin(id)
    const logRow = (outcome: string, seen?: AfterSubmitSeen): void => {
      // One line per call: who, which entry, which origin, the outcome, and after a submit what the page showed (an
      // origin and flags, VAULTFALSESUCCESS1211). Never the username, a URL path or query, a field value or the password.
      logger.info({ event: 'vault-web-login', id, origin: entry?.origin ?? null, agent, outcome, ...(seen ? { seen } : {}) }, 'vault: web login attempt')
    }
    if (!agent) { logRow('no-agent'); json(res, { error: 'Name the agent (X-Agent-Id): the login happens in that agent\'s browser' }, 403); return true }
    if (!entry) { logRow('not-found'); json(res, { error: 'Not found' }, 404); return true }
    const nowSec = Math.floor(Date.now() / 1000)
    const refusal = attemptRefusal(entry, agent, nowSec)
    if (refusal === 'not-allowed') { logRow('not-allowed'); json(res, { outcome: 'not-allowed' }, 403); return true }
    if (refusal === 'locked') { logRow('locked'); json(res, { outcome: 'locked' }, 423); return true }
    if (refusal === 'cooldown') { logRow('cooldown'); json(res, { outcome: 'cooldown' }, 429); return true }
    if (busy.has(agent)) { logRow('busy'); json(res, { outcome: 'busy' }, 409); return true }
    busy.add(agent)
    const startedMs = Date.now()
    let outcome: LoginOutcome = 'unknown'
    let submitted = false
    let seen: AfterSubmitSeen | undefined
    try {
      const endpoint = await webLoginDeps.ensureBrowser(agent)
      if (!endpoint) outcome = 'browser-unavailable'
      else {
        const password = readWebLoginPassword(id)
        // An entry with an extra field whose value is missing cannot fill its form: unknown, nothing typed.
        const extraValue = entry.extraSelector !== null ? readWebLoginExtra(id) : null
        if (password === null || (entry.extraSelector !== null && extraValue === null)) outcome = 'unknown'
        else {
          const r = await webLoginDeps.fill({
            cdpEndpoint: endpoint,
            origin: entry.origin,
            // VAULTSTARTURL1209: the start URL (which may be on another origin) if set, else the login page, else the
            // origin's root. Only the first navigation uses it: every gate in the filler compares against entry.origin.
            loginUrl: navigationTarget(entry),
            username: entry.username,
            password,
            userSelector: entry.userSelector,
            passSelector: entry.passSelector,
            extra: entry.extraSelector !== null && extraValue !== null ? { selector: entry.extraSelector, value: extraValue } : null,
          })
          outcome = r.outcome
          submitted = r.submitted
          seen = r.seen
        }
      }
    } catch {
      // Our own failure (the browser, the password read, a throwing filler): the password was not submitted.
      outcome = 'unknown'
      submitted = false
      seen = undefined
    } finally {
      // Whatever the agent's browser tool wrote while the password could be in the page goes before the answer.
      const dir = webLoginDeps.outputDir(agent)
      cleanOutputDirSince(dir, startedMs)
      // A snapshot the agent asked for inside the window can be written to disk after the answer: a second sweep takes
      // what lands within the delay, and nothing written later than that (the agent's own work after the login stays).
      const endedMs = Date.now()
      const delay = webLoginDeps.secondSweepDelayMs
      setTimeout(() => { cleanOutputDirSince(dir, startedMs, endedMs + delay) }, delay).unref?.()
      busy.delete(agent)
    }
    const reason = loginReason(outcome, submitted, seen)
    recordAttempt(id, agent, outcome, submitted, nowSec, reason)
    logRow(outcome, seen)
    json(res, reason ? { outcome, reason } : { outcome })
    return true
  }

  json(res, { error: 'Not found' }, 404)
  return true
}
