// /api/desktops (DESKTOPLEASE1206): remote desktops an agent leases for a limited time.
//
//   GET    /api/desktops                  list: the owner sees all, an agent only the desktops that allow it
//   POST   /api/desktops                  create (owner)
//   PATCH  /api/desktops/:id              change (owner)
//   DELETE /api/desktops/:id              delete, the endpoint with it (owner)
//   POST   /api/desktops/:id/lease        an AGENT leases, or renews its lease
//   POST   /api/desktops/:id/release      the holder ends its lease
//   POST   /api/desktops/:id/revoke       the owner ends the lease
//
// The endpoint URL is in the vault only: it is in no answer, no log line and no audit row. Log lines carry the
// desktop id and the agent only. Who the calling agent is: a sub-agent's own token (AGENT_TOKENS), or the name the
// shared token claims (X-Agent-Id) -- the same trust the vault allowlist gives it. Every step is an audit row;
// a refusal that names no desktop and no agent (agent_required, bad_*, not_found) writes none.
import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { recordAction } from '../../action-log.js'
import type { RouteContext } from './types.js'
import { mayActAsOwner, refuseOwner } from './auth.js'
import { claimedAgentOf } from '../vault-acl.js'
import { listAgentNames } from '../agent-config.js'
import {
  DESKTOP_ID_RE,
  DESKTOP_TTL_DEFAULT,
  DESKTOP_TTL_VALID,
  createDesktop,
  deleteDesktop,
  desktopDeps,
  desktopHasEndpoint,
  getDesktop,
  leaseDesktop,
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
      json(res, { desktop: toOwnerView(r.desktop) }, 201)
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
  if (action !== '' && action !== 'lease' && action !== 'release' && action !== 'revoke') {
    return fail('method_not_allowed', 'Method not allowed', 405)
  }

  if (action === 'lease' || action === 'release') {
    if (method !== 'POST') return fail('method_not_allowed', 'Method not allowed', 405)
    // 1. The lease happens in a named agent's name; the body is not read for a caller that names no agent.
    const agent = callerAgent(ctx)
    if (!agent) return fail('agent_required', 'Name the agent (X-Agent-Id): a desktop is leased in that agent\'s name', 403)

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
      json(res, { renewed: false, lease: fullLease(outcome.lease) }, 201)
      return true
    }

    const r = releaseDesktop(id, agent)
    if (r.kind === 'not_holder') return fail('not_holder', 'This agent holds no live lease of this desktop', 409)
    logger.info({ event: 'desktop-released', id, agent }, 'desktop: lease released')
    audit('desktop.release', id, 'the lease was released', r.lease.agent)
    json(res, { released: true })
    return true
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
    json(res, { revoked: true, agent: r.lease.agent })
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
    json(res, { desktop: toOwnerView(r.desktop) })
    return true
  }
  if (method === 'DELETE') {
    if (writeRefused(ctx, 'Removing a desktop')) return true
    if (!deleteDesktop(id)) return fail('not_found', 'Desktop not found', 404)
    logger.info({ event: 'desktop-deleted', id }, 'desktop deleted')
    audit('desktop.delete', id, 'deleted by the owner')
    json(res, { deleted: true })
    return true
  }
  return fail('method_not_allowed', 'Method not allowed', 405)
}
