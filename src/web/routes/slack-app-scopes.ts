// POST /api/slack/app-scopes (SLACKVAULTREAD1204, A1): adds bot scopes to a fleet agent's Slack app with the
// app-configuration token pair, which stays in this process (src/web/slack-app-scopes.ts). Body:
// { agent, scopes: [...], approval_id }. The approval is the owner's permission_change row whose content_hash is
// scopeAddHash(agent, normalized scopes); it is consumed before the first Slack call and is not given back when
// Slack fails afterwards: a new attempt needs a new approval (Samu 38520 3).
// INTERNALAPPROVALS1222: on 'log' the main agent's own session sends no approval_id; its action-log row is written
// before the first Slack call.
import { recordAction } from '../../action-log.js'
import { MAIN_AGENT_ID } from '../../config.js'
import { CATEGORY_CONSUME_DEFAULT_WINDOW_S, consumeCategoryApproval } from '../../db.js'
import { logger } from '../../logger.js'
import { json, readBody } from '../http-helpers.js'
import { mainSessionInLogMode } from '../internal-approvals.js'
import { getSecret } from '../vault.js'
import {
  SLACK_APP_SCOPES_CATEGORY, SLACK_APP_SCOPES_CONSUMER, SlackScopeError, addAppScopes, botTokenId, isAgentName,
  normalizeScopes, release, restorePendingRescue, scopeAddHash, tryAcquire,
} from '../slack-app-scopes.js'
import type { RouteContext } from './types.js'

const APPROVAL_SPENT = 'The approval was used by this call and is not given back; a new attempt needs a new approval.'

export async function tryHandleSlackAppScopes(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx
  if (path !== '/api/slack/app-scopes') return false
  if (method !== 'POST') { json(res, { error: 'Method not allowed' }, 405); return true }
  // The shared token (the fleet's scripts) and the owner's session; no device, federation, colleague or approver.
  if (ctx.auth?.kind !== 'token' && ctx.auth?.kind !== 'session') {
    json(res, { error: 'Not available for this credential' }, 403)
    return true
  }
  let body: Record<string, unknown>
  try { body = JSON.parse((await readBody(req)).toString()) } catch { json(res, { error: 'Invalid JSON body' }, 400); return true }
  const agent = body?.agent
  const scopes = normalizeScopes(body?.scopes)
  const approvalId = body?.approval_id
  if (!isAgentName(agent)) { json(res, { error: 'agent must be one agent name (1-64 chars: letters, digits, _ or -)' }, 400); return true }
  if (!scopes) { json(res, { error: 'scopes must be 1-30 Slack scope names ([a-z0-9_.:], at most 60 characters each)' }, 400); return true }
  const internal = approvalId === undefined && mainSessionInLogMode(ctx.auth, req)
  if (!internal && (typeof approvalId !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(approvalId))) {
    json(res, { error: 'approval_id must be the id of an approved permission_change request' }, 400)
    return true
  }

  // One at a time, checked before the approval is touched, so a refused second call spends nothing.
  if (!tryAcquire()) { json(res, { ok: false, reason: 'busy', error: 'Another Slack app scope change is running; try again when it ends.' }, 409); return true }
  try {
    if (!restorePendingRescue()) {
      logger.error({ agent }, 'slack-app-scopes: a rotated config pair is waiting in the rescue file and could not be stored')
      json(res, { ok: false, reason: 'rescue_pending', error: 'A rotated config token pair from an earlier call could not be stored in the vault; nothing was done, the approval is untouched.' }, 500)
      return true
    }
    if (!getSecret(botTokenId(agent))) {
      json(res, { ok: false, reason: 'no_bot_token', error: `No ${botTokenId(agent)} in the vault; the approval is untouched.` }, 404)
      return true
    }
    if (internal) {
      if (!recordAction('slack_app_scopes', `bot scopes added to ${agent} without the owner's button (INTERNAL_APPROVALS)`,
        { agent, scopes: scopes.join(' ') }, MAIN_AGENT_ID)) {
        json(res, { ok: false, reason: 'action_log_not_written', error: 'The action-log row could not be written; nothing was sent to Slack.' }, 500)
        return true
      }
    } else {
      const consumed = consumeCategoryApproval({
        id: approvalId as string,
        category: SLACK_APP_SCOPES_CATEGORY,
        contentHash: scopeAddHash(agent, scopes),
        consumer: SLACK_APP_SCOPES_CONSUMER,
        ref: agent,
        windowSeconds: CATEGORY_CONSUME_DEFAULT_WINDOW_S,
      })
      if (!consumed.ok) {
        logger.warn({ agent, approval_id: approvalId, reason: consumed.reason }, 'slack-app-scopes: approval not consumed, nothing sent')
        json(res, { ok: false, reason: consumed.reason, error: 'No usable approval for exactly this agent and these scopes; nothing was sent to Slack.' }, consumed.reason === 'not_found' ? 404 : 409)
        return true
      }
    }
    try {
      const result = await addAppScopes(agent, scopes)
      logger.info({ agent, approval_id: approvalId, app_id: result.app_id, added: result.added, rotated: result.rotated }, 'slack-app-scopes: done')
      json(res, { ok: true, ...result })
    } catch (err) {
      const stage = err instanceof SlackScopeError ? err.stage : 'internal'
      const code = err instanceof SlackScopeError ? err.code : 'unexpected'
      logger.warn({ agent, approval_id: approvalId, stage, code }, 'slack-app-scopes: failed after the approval was consumed')
      json(res, { ok: false, reason: 'slack_failed', stage, slack_error: code, error: internal ? 'Slack did not take the change.' : APPROVAL_SPENT }, 502)
    }
    return true
  } finally {
    release()
  }
}
