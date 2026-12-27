// /api/vault/web-logins (VAULTLOGIN1112): the vault's web logins.
//
//   GET    /api/vault/web-logins            list, never a password
//   POST   /api/vault/web-logins            create (owner)
//   PUT    /api/vault/web-logins/:id        change, a new password included (owner)
//   DELETE /api/vault/web-logins/:id        delete, the password with it (owner)
//   POST   /api/vault/web-logins/:id/unlock lift the lock (owner)
//   POST   /api/vault/web-logins/:id/login  an AGENT logs in, in its own browser; the answer is the outcome only
//   POST   /api/vault/web-logins/:id/program-login  the entry's own program logs in (VAULT_PROGRAM_LOGIN, off by
//                                           default); takes a sub-agent's OWN token only, never a claimed name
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
  beginProgramAttempt,
  createWebLogin,
  deleteWebLogin,
  finishProgramAttempt,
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
import { isOneLine, programLoginEnabled, readCheckedProgram, runLoginProgram } from '../vault-program-login.js'
import { fillWebLogin, type AfterSubmitSeen, type FillRequest, type FillResult } from '../vault-web-login-filler.js'

const BODY_MAX_BYTES = 16 * 1024

/** Test seam: the browser and the filler. */
export const webLoginDeps = {
  ensureBrowser: (agent: string): Promise<string | null> => ensureAgentBrowser(agent),
  fill: (req: FillRequest): Promise<FillResult> => fillWebLogin(req),
  outputDir: (agent: string): string => agentBrowserOutputDir(agent),
  syncMcp: (): Promise<string[]> => syncAgentBrowserMcp(),
  /** VAULTLOGINFOLLOW1123 N4: when the second sweep of the output folder runs after the answer. */
  secondSweepDelayMs: 3000,
  /** How long a login program may run before its process group is killed. */
  programTimeoutMs: 180_000,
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
    program: e.program,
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

async function syncMcpQuietly(): Promise<string[]> {
  try { return await webLoginDeps.syncMcp() } catch (err) {
    logger.warn({ err: (err as Error).message }, 'vault web login: MCP sync failed')
    return []
  }
}

/** One login at a time per agent: two fills in one browser would race for the same page. */
const busy = new Set<string>()
/** One login at a time per entry, by the browser or by a program: one password, one attempt. */
const busyEntries = new Set<string>()

/** The entry's own program logs in. Nothing is awaited before the lock is written. */
async function programLogin(entry: WebLogin, agent: string, nowSec: number): Promise<{ outcome: LoginOutcome; exitCode: number | null }> {
  const refused = { outcome: 'program-refused' as const, exitCode: null }
  const program = entry.program
  // The program reads exactly two lines: an extra field, or a line break in a value, has no place there.
  if (!program || entry.extraSelector !== null || !isOneLine(entry.username)) return refused
  const bytes = readCheckedProgram(program)
  if (!bytes) return refused
  const password = readWebLoginPassword(entry.id)
  if (password === null || !isOneLine(password)) return refused
  if (!beginProgramAttempt(entry.id, agent, nowSec)) return refused
  const run = await runLoginProgram(program, bytes, entry.username, password, webLoginDeps.programTimeoutMs)
  let outcome: LoginOutcome = 'unknown'
  if (!run.started) outcome = 'program-refused'
  else if (run.code === 0) outcome = 'success'
  else if (run.code === program.wrongCode) outcome = 'wrong'
  else if (run.code === program.notSentCode) outcome = 'not-sent'
  finishProgramAttempt(entry.id, outcome)
  return { outcome, exitCode: run.code }
}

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
    logger.info({ event: 'vault-web-login-created', id: r.id, origin: r.origin, ...(r.program ? { programSha256: r.program.sha256 } : {}) }, 'vault web login created')
    const restart = await syncMcpQuietly()
    json(res, { login: toApi(r), restartAgents: restart }, 201)
    return true
  }

  const one = path.match(/^\/api\/vault\/web-logins\/([a-z0-9-]{1,64})(?:\/(unlock|login|program-login))?$/)
  if (!one) { json(res, { error: 'Not found' }, 404); return true }
  const id = one[1]!
  const action = one[2]

  if (!action && method === 'PUT') {
    if (writeRefused(ctx, 'Changing a web login')) return true
    const body = await readJson(ctx)
    if (!body) { json(res, { error: 'Invalid JSON body' }, 400); return true }
    const r = updateWebLogin(id, body, listAgentNames())
    if ('error' in r) { json(res, { error: r.error }, r.status); return true }
    logger.info({ event: 'vault-web-login-updated', id, password: body.password !== undefined, extra: body.extraValue !== undefined, ...(body.program !== undefined ? { programSha256: r.program?.sha256 ?? null } : {}) }, 'vault web login updated')
    const restart = await syncMcpQuietly()
    json(res, { login: toApi(r), restartAgents: restart })
    return true
  }

  if (!action && method === 'DELETE') {
    if (writeRefused(ctx, 'Removing a web login')) return true
    if (!deleteWebLogin(id)) { json(res, { error: 'Not found' }, 404); return true }
    logger.info({ event: 'vault-web-login-deleted', id }, 'vault web login deleted')
    const restart = await syncMcpQuietly()
    json(res, { ok: true, restartAgents: restart })
    return true
  }

  if (action === 'unlock' && method === 'POST') {
    if (writeRefused(ctx, 'Unlocking a web login')) return true
    if (!unlockWebLogin(id)) { json(res, { error: 'Not found' }, 404); return true }
    logger.info({ event: 'vault-web-login-unlocked', id }, 'vault web login unlocked')
    json(res, { ok: true })
    return true
  }

  if (action === 'program-login' && method === 'POST' && programLoginEnabled()) {
    const agent = ctx.auth?.kind === 'token' && ctx.auth.tokenAgent ? ctx.auth.tokenAgent : null
    const entry = getWebLogin(id)
    const answer = (outcome: string, status: number, exitCode: number | null = null): true => {
      // Who, which entry, which program, the outcome. Never the username, the password or what the program printed.
      logger.info({ event: 'vault-program-login', id, agent, programSha256: entry?.program?.sha256 ?? null, outcome, exitCode }, 'vault: program login attempt')
      json(res, { outcome }, status)
      return true
    }
    if (!agent) return answer('own-token-required', 403)
    if (!entry) return answer('not-found', 404)
    const nowSec = Math.floor(Date.now() / 1000)
    const refusal = attemptRefusal(entry, agent, nowSec)
    if (refusal === 'not-allowed') return answer(refusal, 403)
    if (!entry.program) return answer('no-program', 404)
    // Before the lock: a running program login has the entry locked already.
    if (busyEntries.has(id)) return answer('busy', 409)
    if (refusal) return answer(refusal, refusal === 'locked' ? 423 : 429)
    busyEntries.add(id)
    try {
      const r = await programLogin(entry, agent, nowSec)
      return answer(r.outcome, 200, r.exitCode)
    } finally {
      busyEntries.delete(id)
    }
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
    if (busy.has(agent) || busyEntries.has(id)) { logRow('busy'); json(res, { outcome: 'busy' }, 409); return true }
    busy.add(agent)
    busyEntries.add(id)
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
      busyEntries.delete(id)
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
