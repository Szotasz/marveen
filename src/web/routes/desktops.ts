// /api/desktops (DESKTOPLEASE1206): remote desktops an agent leases for a limited time.
//
//   GET    /api/desktops                  list: the owner sees all, an agent only the desktops that allow it
//   POST   /api/desktops                  create (owner)
//   PATCH  /api/desktops/:id              change (owner)
//   DELETE /api/desktops/:id              delete, the endpoint with it (owner)
//   POST   /api/desktops/:id/lease        an AGENT leases, or renews its lease
//   POST   /api/desktops/:id/release      the holder ends its lease
//   POST   /api/desktops/:id/revoke       the owner ends the lease
//   POST   /api/desktops/:id/tools        the HOLDER lists the leased desktop's MCP tools
//   POST   /api/desktops/:id/call         the HOLDER calls one tool on it: { name, arguments? }
//
// Create, change and delete answer restartAgents, the sub-agents whose MCP config changed (they get the change at
// their next start).
//
// A granted lease answers a lease key once (the database keeps only its sha256); release, tools and call need it in
// X-Desktop-Lease-Key; the key, the arguments and the result are in no log line and no audit row.
//
// The endpoint URL is in the vault only: it is in no answer, no log line and no audit row. Log lines carry the
// desktop id and the agent only. Who the calling agent is: a sub-agent's own token (AGENT_TOKENS), or the name the
// shared token claims (X-Agent-Id) -- the same trust the vault allowlist gives it. Every step is an audit row;
// a refusal that names no desktop and no agent (agent_required, bad_*, not_found) writes none.
import { markDesktopResult, markDesktopTools } from '../desktop-envelope.js'
import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { recordAction } from '../../action-log.js'
import type { RouteContext } from './types.js'
import { mayActAsOwner, refuseOwner } from './auth.js'
import { claimedAgentOf } from '../vault-acl.js'
import { agentTokensEnabled } from '../agent-tokens.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { DESKTOP_FORWARD_MAX_BYTES, DESKTOP_FORWARD_TIMEOUT_MS, desktopForwardDeps } from '../desktop-forward.js'
import { listAgentNames } from '../agent-config.js'
import { desktopMcpDeps } from '../desktop-mcp.js'
import {
  DESKTOP_ID_RE,
  DESKTOP_TTL_DEFAULT,
  DESKTOP_TTL_VALID,
  createDesktop,
  deleteDesktop,
  desktopDeps,
  desktopBearerKey,
  desktopEndpoint,
  desktopHasBearerKey,
  desktopHasEndpoint,
  getDesktop,
  leaseDesktop,
  leaseKeyMatches,
  listDesktops,
  liveLease,
  parseDesktopAgents,
  releaseDesktop,
  revokeDesktop,
  updateDesktop,
  type DesktopRow,
  type LeaseRow,
} from '../desktops.js'

const BODY_MAX_BYTES = 16 * 1024
const CALL_BODY_MAX_BYTES = 64 * 1024
const TOOL_NAME_MAX = 200

/** The owner's writes resync the marveen-desktop entry of the sub-agents' MCP config; a failure never fails the write. */
function resyncDesktopMcp(): string[] {
  try { return desktopMcpDeps.sync() } catch {
    logger.warn({ event: 'desktop-mcp-sync-failed' }, 'desktop: MCP entry sync failed')
    return []
  }
}

function nowSec(): number {
  return Math.floor(desktopDeps.now() / 1000)
}


/** The owner's view of a desktop: everything but the endpoint (hasEndpoint says whether the vault holds it). */
function toOwnerView(r: DesktopRow): Record<string, unknown> {
  const l: LeaseRow | null = liveLease(r.id, nowSec())
  return {
    id: r.id,
    label: r.label,
    allowedAgents: parseDesktopAgents(r.allowed_agents),
    disabled: r.disabled !== 0,
    hasEndpoint: desktopHasEndpoint(r.id),
    hasBearerKey: desktopHasBearerKey(r.id),
    lease: l ? { agent: l.agent, createdAt: l.created_at, expiresAt: l.expires_at } : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/** An agent's view: only what tells it whether it can lease the desktop. */
function toAgentView(r: DesktopRow): Record<string, unknown> {
  const l: LeaseRow | null = liveLease(r.id, nowSec())
  return { id: r.id, label: r.label, disabled: r.disabled !== 0, lease: l ? { agent: l.agent, expiresAt: l.expires_at } : null }
}

function allowedAgentsOf(r: DesktopRow): string[] {
  return parseDesktopAgents(r.allowed_agents)
}

function fullLease(l: LeaseRow) {
  return { desktopId: l.desktop_id, agent: l.agent, createdAt: l.created_at, expiresAt: l.expires_at }
}

/** The agent a caller speaks for: a sub-agent's own token, or the name the shared token claims (self-asserted).
 *  With per-agent tokens on (AGENT_TOKENS) a claim is not an identity: every agent can present the shared token and
 *  name any other agent, so only the own token speaks for an agent. Off (the default) the claim stays the only name. */
function callerAgent(ctx: RouteContext): string | null {
  if (ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) return ctx.auth.tokenAgent
  return agentTokensEnabled() ? null : claimedAgentOf(ctx.auth)
}

/** A shared-token caller that claims an agent while per-agent tokens are on: refused with its own code, so the
 *  agent learns to use its own token rather than that it named no agent. */
function claimWithoutOwnToken(ctx: RouteContext): boolean {
  return agentTokensEnabled() && !(ctx.auth?.kind === 'token' && ctx.auth.tokenAgent) && claimedAgentOf(ctx.auth) !== null
}

async function readJson(ctx: RouteContext, maxBytes = BODY_MAX_BYTES): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse((await readBody(ctx.req, { maxBytes })).toString() || '{}') as unknown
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

/** One audit row: keys.desktop and the agent, plus what is passed. Never the endpoint. */
function audit(type: string, id: string, what: string, agent: string | null = null, extra: Record<string, string> = {}): void {
  recordAction(type, `Desktop ${id}: ${what}`, { desktop: id, ...extra }, agent)
}

export async function tryHandleDesktops(ctx: RouteContext): Promise<boolean> {
  const { res, path, method } = ctx
  // Exactly /api/desktops and /api/desktops/...: /api/desktop-lock and /api/desktopsx are other routes.
  if (path !== '/api/desktops' && !path.startsWith('/api/desktops/')) return false

  const fail = (code: string, error: string, status: number): true => {
    json(res, { error, code }, status)
    return true
  }

  if (path === '/api/desktops') {
    if (method === 'GET') {
      // The owner sees every desktop with its allowed agents. An agent sees only the desktops whose allowedAgents
      // names it, without the allowed agents; a caller that names no agent gets an empty list. Never the endpoint.
      if (mayActAsOwner(ctx.auth, ctx.req)) { json(res, { desktops: listDesktops().map(toOwnerView) }); return true }
      const agent = callerAgent(ctx)
      const own = agent ? listDesktops().filter((r) => allowedAgentsOf(r).includes(agent)) : []
      json(res, { desktops: own.map(toAgentView) })
      return true
    }
    if (method === 'POST') {
      if (writeRefused(ctx, 'Adding a desktop')) return true
      const body = await readJson(ctx)
      if (!body) return fail('bad_json', 'Invalid JSON body', 400)
      const r = createDesktop(body, listAgentNames())
      if ('code' in r) return fail(r.code, r.error, r.code === 'exists' ? 409 : 400)
      logger.info({ event: 'desktop-created', id: r.desktop.id }, 'desktop registered')
      audit('desktop.create', r.desktop.id, 'registered by the owner')
      const restartAgents = resyncDesktopMcp()
      json(res, { desktop: toOwnerView(r.desktop), restartAgents }, 201)
      return true
    }
    return fail('method_not_allowed', 'Method not allowed', 405)
  }

  const rest = path.slice('/api/desktops/'.length)
  const slash = rest.indexOf('/')
  const id = slash === -1 ? rest : rest.slice(0, slash)
  const action = slash === -1 ? '' : rest.slice(slash + 1)
  // A path id that is not a desktop id is 404; an unknown sub-path under a desktop is 405.
  if (!DESKTOP_ID_RE.test(id)) return fail('not_found', 'Desktop not found', 404)
  if (action !== '' && action !== 'lease' && action !== 'release' && action !== 'revoke' && action !== 'tools' && action !== 'call') {
    return fail('method_not_allowed', 'Method not allowed', 405)
  }

  if (action === 'lease' || action === 'release') {
    if (method !== 'POST') return fail('method_not_allowed', 'Method not allowed', 405)
    // 1. The lease happens in a named agent's name; the body is not read for a caller that names no agent.
    if (claimWithoutOwnToken(ctx)) return fail('agent_token_required', 'With per-agent tokens on, a desktop is leased with the agent\'s own token, not a claimed name', 403)
    const agent = callerAgent(ctx)
    if (!agent) return fail('agent_required', 'Name the agent (X-Agent-Id): a desktop is leased in that agent\'s name', 403)
    // A row written before the main agent was refused (validateDesktopAgents) must not let it in either.
    if (agent === MAIN_AGENT_ID) return fail('main_agent_unsupported', 'The main agent has no desktop proxy: a desktop is used by a sub-agent', 403)

    let ttl = DESKTOP_TTL_DEFAULT
    if (action === 'lease') {
      // 2. The ttl: absent is the default; otherwise an integer between 60 and 28800 seconds.
      const body = await readJson(ctx)
      if (!body) return fail('bad_json', 'Invalid JSON body', 400)
      if (body.ttlSeconds !== undefined) {
        if (!DESKTOP_TTL_VALID(body.ttlSeconds)) return fail('bad_ttl', 'ttlSeconds must be an integer between 60 and 28800', 400)
        ttl = body.ttlSeconds
      }
      // 3. The desktop.
      const desktop = getDesktop(id)
      if (!desktop) return fail('not_found', 'Desktop not found', 404)
      // 4 and 5. Who may lease it; an empty allowedAgents list allows nobody.
      if (!allowedAgentsOf(desktop).includes(agent)) {
        logger.info({ event: 'desktop-lease-refused', id, agent, reason: 'not_allowed' }, 'desktop: lease refused')
        audit('desktop.lease_refused', id, 'the lease was refused: the agent is not allowed', agent, { reason: 'not_allowed' })
        return fail('not_allowed', 'This agent is not allowed to lease this desktop', 403)
      }
      if (desktop.disabled !== 0) {
        logger.info({ event: 'desktop-lease-refused', id, agent, reason: 'disabled' }, 'desktop: lease refused')
        audit('desktop.lease_refused', id, 'the lease was refused: the desktop is disabled', agent, { reason: 'disabled' })
        return fail('disabled', 'This desktop is disabled', 403)
      }
    } else {
      const desktop = getDesktop(id)
      if (!desktop) return fail('not_found', 'Desktop not found', 404)
    }

    if (action === 'lease') {
      // 6 to 9. A stale lease is ended first (its own audit row), then renewed, granted or refused.
      const { outcome } = leaseDesktop(id, agent, ttl)
      if (outcome.kind === 'refused') {
        logger.info({ event: 'desktop-lease-refused', id, agent, reason: 'busy' }, 'desktop: lease refused')
        audit('desktop.lease_refused', id, 'the lease was refused: another agent holds it', agent, { reason: 'busy' })
        json(res, { error: `Another agent (${outcome.holder}) holds this desktop until its lease expires`, code: 'busy', holder: outcome.holder, expiresAt: outcome.expiresAt }, 409)
        return true
      }
      if (outcome.kind === 'renewed') {
        logger.info({ event: 'desktop-lease-renewed', id, agent }, 'desktop: lease renewed')
        audit('desktop.renew', id, 'the lease was renewed', agent, { ttl: String(ttl) })
        json(res, { renewed: true, lease: fullLease(outcome.lease) })
        return true
      }
      logger.info({ event: 'desktop-leased', id, agent }, 'desktop: leased')
      audit('desktop.lease', id, 'leased', agent, { ttl: String(ttl) })
      json(res, { renewed: false, lease: fullLease(outcome.lease), leaseKey: outcome.key }, 201)
      return true
    }

    const r = releaseDesktop(id, agent, ctx.req.headers['x-desktop-lease-key'])
    if (r.kind === 'not_holder') return fail('not_holder', 'This agent holds no live lease of this desktop', 409)
    if (r.kind === 'bad_key') {
      logger.info({ event: 'desktop-release-refused', id, agent, reason: 'bad_lease_key' }, 'desktop: release refused')
      audit('desktop.release_refused', id, 'the release was refused: the lease key is missing or wrong', agent, { reason: 'bad_lease_key' })
      return fail('bad_lease_key', 'The lease key is missing or does not match this lease', 403)
    }
    logger.info({ event: 'desktop-released', id, agent }, 'desktop: lease released')
    audit('desktop.release', id, 'the lease was released', r.lease.agent)
    json(res, { released: true })
    return true
  }

  if (action === 'tools' || action === 'call') {
    const op = action
    const refuse = (code: string, error: string, status: number): true => {
      logger.info({ event: 'desktop-call-refused', id, agent, op, reason: code }, 'desktop: call refused')
      audit('desktop.call_refused', id, 'a ' + op + ' request was refused: ' + code, agent, { op, reason: code })
      return fail(code, error, status)
    }

    // 1 to 7. Every check on every call, before the vault is read and before anything is forwarded.
    if (method !== 'POST') return fail('method_not_allowed', 'Method not allowed', 405)
    if (claimWithoutOwnToken(ctx)) return fail('agent_token_required', 'With per-agent tokens on, a desktop is used with the agent\'s own token, not a claimed name', 403)
    const agent = callerAgent(ctx)
    if (!agent) return fail('agent_required', 'Name the agent (X-Agent-Id): a desktop is used in that agent\'s name', 403)
    if (agent === MAIN_AGENT_ID) return fail('main_agent_unsupported', 'The main agent has no desktop proxy: a desktop is used by a sub-agent', 403)

    // 3 to 7. The holder checks run before the body is read, and for a call again once the call body is in,
    // before the vault is read: the lease, the desktop and its allowed agents can change while the body arrives.
    const holderRefusal = (): true | null => {
      const desktop = getDesktop(id)
      if (!desktop) return fail('not_found', 'Desktop not found', 404)
      const lease = liveLease(id, nowSec())
      if (!lease || lease.agent !== agent) return refuse('not_holder', 'This agent holds no live lease of this desktop', 403)
      if (!leaseKeyMatches(lease, ctx.req.headers['x-desktop-lease-key'])) return refuse('bad_lease_key', 'The lease key is missing or does not match this lease', 403)
      if (desktop.disabled !== 0) return refuse('disabled', 'This desktop is disabled', 403)
      if (!allowedAgentsOf(desktop).includes(agent)) return refuse('not_allowed', 'This agent is not allowed to use this desktop', 403)
      return null
    }
    if (holderRefusal()) return true

    // 8. The call body: a tool name and its arguments. The body of tools is not read.
    let name = ''
    let args: Record<string, unknown> = {}
    if (op === 'call') {
      const body = await readJson(ctx, CALL_BODY_MAX_BYTES)
      if (holderRefusal()) return true
      if (!body) return fail('bad_json', 'Invalid JSON body', 400)
      const n = body.name
      if (typeof n !== 'string' || n.trim().length < 1 || n.trim().length > TOOL_NAME_MAX) {
        return fail('bad_tool', 'name must be a tool name of 1 to 200 characters', 400)
      }
      name = n.trim()
      const a = body.arguments
      if (a !== undefined) {
        if (typeof a !== 'object' || a === null || Array.isArray(a)) return fail('bad_arguments', 'arguments must be a JSON object', 400)
        args = a as Record<string, unknown>
      }
    }

    // 9. The endpoint and the bearer key: the only two vault reads of this path.
    const endpoint = desktopEndpoint(id)
    if (!endpoint) return refuse('no_endpoint', 'This desktop has no endpoint', 409)
    // Phase 4: the bearer key, the second and last vault read of this path; sent only as an Authorization header.
    const bearerKey = desktopBearerKey(id)

    // 10 and 11. Forward; the outcome (never the upstream text) is logged and audited.
    let out: Awaited<ReturnType<typeof desktopForwardDeps.forward>>
    try {
      out = await desktopForwardDeps.forward(endpoint, op === 'tools' ? { kind: 'tools' } : { kind: 'call', name, args }, { timeoutMs: DESKTOP_FORWARD_TIMEOUT_MS, maxBytes: DESKTOP_FORWARD_MAX_BYTES, ...(bearerKey ? { bearerKey } : {}) })
    } catch {
      out = { ok: false, code: 'upstream_error' }
    }
    const outcome = out.ok ? 'ok' : out.code
    // Review #3357 item 6: marked here, so a raw call from Bash gets the same envelope the proxy route gets.
    const marked = out.ok ? (op === 'tools' ? markDesktopTools(id, out.value) : markDesktopResult(id, name, out.value)) : null
    logger.info({ event: 'desktop-call', id, agent, op, ...(op === 'call' ? { tool: name } : {}), outcome, ...(marked ? { nonce: marked.envelope.nonce } : {}) }, 'desktop: call forwarded')
    audit(op === 'tools' ? 'desktop.tools' : 'desktop.call', id, op === 'tools' ? 'the tool list was forwarded' : 'a tool call was forwarded', agent, op === 'call' ? { op, tool: name, outcome } : { op, outcome })

    // 12. The answer.
    if (out.ok) { json(res, marked!); return true }
    if (out.code === 'upstream_timeout') return fail('upstream_timeout', 'The desktop did not answer in time', 504)
    if (out.code === 'too_large') return fail('too_large', 'The desktop answer is too large', 502)
    return fail('upstream_error', 'The desktop could not be reached or answered with an error', 502)
  }

  if (action === 'revoke') {
    if (writeRefused(ctx, 'Revoking a lease')) return true
    if (method !== 'POST') return fail('method_not_allowed', 'Method not allowed', 405)
    if (!getDesktop(id)) return fail('not_found', 'Desktop not found', 404)
    const r = revokeDesktop(id)
    // No live lease: nothing happened, so there is no audit row.
    if (r.kind === 'none') { json(res, { revoked: false }); return true }
    logger.info({ event: 'desktop-revoked', id, agent: r.lease.agent }, 'desktop: lease revoked by the owner')
    audit('desktop.revoke', id, 'the lease was revoked by the owner', null, { agent: r.lease.agent })
    // The holder left allowedAgents, so its desktop proxy goes too.
    const restartAgents = resyncDesktopMcp()
    json(res, { revoked: true, agent: r.lease.agent, restartAgents })
    return true
  }

  // /api/desktops/:id
  if (method === 'PATCH') {
    if (writeRefused(ctx, 'Changing a desktop')) return true
    const body = await readJson(ctx)
    if (!body) return fail('bad_json', 'Invalid JSON body', 400)
    const r = updateDesktop(id, body, listAgentNames())
    if ('code' in r) return fail(r.code, r.error, r.code === 'not_found' ? 404 : 400)
    // The names of the fields that were set, never their values.
    logger.info({ event: 'desktop-updated', id, fields: r.fields }, 'desktop updated')
    audit('desktop.update', id, 'updated by the owner', null, r.fields.length > 0 ? { fields: r.fields.join(',') } : {})
    const restartAgents = resyncDesktopMcp()
    json(res, { desktop: toOwnerView(r.desktop), restartAgents })
    return true
  }
  if (method === 'DELETE') {
    if (writeRefused(ctx, 'Removing a desktop')) return true
    if (!deleteDesktop(id)) return fail('not_found', 'Desktop not found', 404)
    logger.info({ event: 'desktop-deleted', id }, 'desktop deleted')
    audit('desktop.delete', id, 'deleted by the owner')
    const restartAgents = resyncDesktopMcp()
    json(res, { deleted: true, restartAgents })
    return true
  }
  return fail('method_not_allowed', 'Method not allowed', 405)
}
