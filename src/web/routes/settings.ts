import { readBody, readBodyOrRefuse, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import { SETTINGS_REGISTRY, validateSettingValue } from '../../config-registry.js'
import {
  clearOverride, getEffectiveSettingSource, getEffectiveSettingValue, getOverridesFileState, getSettingFallback, isEnvValueIgnored, setOverride,
} from '../../settings-store.js'
import { logConfigChange } from '../../db.js'
import { setStoreWriteActor } from '../../store-watcher.js'
import type { RouteContext } from './types.js'
import { mayActAsOwner, OWNER_SESSION_REQUIRED, refuseOwner } from './auth.js'
import { noticeTargetDrift } from '../../notify.js'
import { announceSlackOwnerChange } from '../../notify.js'
import { HEARTBEAT_AGENT_ID, MAIN_AGENT_ID } from '../../config.js'
import { listAgentNames, readAgentRemoteHost } from '../agent-config.js'
import { parseAgentTokensFor } from '../agent-tokens.js'

// A change the registry marks as loosening a security control (SettingDefinition.loosens) needs the
// owner. The shared fleet token is held by every agent, so it cannot be told apart from the agent
// the control constrains. Who counts as the owner is the owner gate (mayActAsOwner, #2163): the
// owner's session, also when the browser sends the stored token alongside it; the bare token never,
// not even before the first dashboard login exists (OWNERGATE4-1104: refuseOwner then answers
// setup_required and says to create one).
function ownerCredential(ctx: RouteContext): boolean {
  return mayActAsOwner(ctx.auth, ctx.req)
}
const LOOSEN_FORBIDDEN = {
  ...OWNER_SESSION_REQUIRED,
  error: 'This change loosens a security control: it needs the dashboard login (an owner session), not the shared token.',
}

const OWNER_GATED_FORBIDDEN = {
  ...OWNER_SESSION_REQUIRED,
  error: 'This setting chooses where the token, a prompt or memory text is sent: any change needs the dashboard login ' +
    '(an owner session), not the shared token.',
}

// AGENTTOKENS1104: names that can never run on their own token are refused at the save, not at the agent's next start. A
// name with no agent folder is saved (it may be created later) and reported back.
function checkAgentTokensFor(value: string): { error?: string; unknownAgents: string[] } {
  const written = value.split(/[\s,]+/).filter(Boolean).map((n) => n.toLowerCase())
  const never = written.filter((n) => n === MAIN_AGENT_ID.toLowerCase() || n === HEARTBEAT_AGENT_ID)
  if (never.length) return { error: `Saját token erre nem állítható be: ${never.join(', ')} (a fő ügynök és a heartbeat a közös tokent használja).`, unknownAgents: [] }
  const byName = new Map(listAgentNames().map((n) => [n.toLowerCase(), n]))
  const remote = written.filter((n) => byName.has(n) && readAgentRemoteHost(byName.get(n)!))
  if (remote.length) return { error: `Távoli gépen futó ügynökre nem állítható saját token: ${remote.join(', ')}.`, unknownAgents: [] }
  const listed = parseAgentTokensFor(value)
  return { unknownAgents: [...new Set(written)].filter((n) => !listed.has(n) || !byName.has(n)) }
}

export async function tryHandleSettings(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/settings' && method === 'GET') {
    // secret:true entries are filtered out entirely -- not just the value,
    // the whole row -- per spec: a secret's existence is exposed elsewhere
    // (the vault page), not duplicated here.
    const settings = SETTINGS_REGISTRY.filter((def) => !def.secret).map((def) => ({
      key: def.key,
      type: def.type,
      value: getEffectiveSettingValue(def.key),
      // Which layer answered: 'override' (saved here, config-overrides.json),
      // 'env' or 'default'. The page offers "reset to default" on 'override'.
      source: getEffectiveSettingSource(def.key).source,
      // What the value becomes if the override is removed, and from which
      // layer -- so the page can show "now -> after" before a reset.
      resetValue: getSettingFallback(def.key).value,
      resetSource: getSettingFallback(def.key).source,
      default: def.default,
      description: def.description,
      module: def.module,
      requiresRestart: def.requiresRestart,
      valueSet: def.valueSet,
      min: def.min,
      max: def.max,
      // ENVRELAXGATE1104 step 2: a .env line for this security key that the overrides-only rule ignores (it would
      // loosen). A marker only: the .env value itself never leaves the server.
      envIgnored: isEnvValueIgnored(def.key),
    }))
    // The state of config-overrides.json: 'unreadable' means every override, a tightening one too, is dropped.
    json(res, { settings, overridesFile: getOverridesFileState() })
    return true
  }

  if (path === '/api/settings' && method === 'POST') {
    try {
      const body = await readBody(req)
      const { key, value, actor } = JSON.parse(body.toString())

      if (!key || typeof key !== 'string') {
        json(res, { error: 'Missing or invalid "key"' }, 400)
        return true
      }

      const def = SETTINGS_REGISTRY.find((s) => s.key === key)
      if (!def) {
        json(res, { error: `Unknown setting key: ${key}` }, 404)
        return true
      }
      if (def.secret) {
        // Defensive: v1 has no secret entries, but a future registry entry
        // marked secret must never be settable through this generic route.
        json(res, { error: 'Secret settings cannot be changed via this endpoint' }, 403)
        return true
      }

      // Validate before touching anything. setOverride re-validates
      // internally too, but checking here lets us read the "old" value for
      // the change log without assuming the write will succeed.
      const validation = validateSettingValue(def, value)
      if (!validation.ok) {
        json(res, { error: validation.error }, 400)
        return true
      }

      if (def.loosens?.(String(getEffectiveSettingValue(key)), String(validation.value)) && !ownerCredential(ctx)) {
        refuseOwner(res, LOOSEN_FORBIDDEN.error)
        return true
      }
      // NETTARGETENV1104: a target key needs the owner for ANY change, tightening or not.
      if (def.ownerGated && !ownerCredential(ctx)) {
        refuseOwner(res, OWNER_GATED_FORBIDDEN.error)
        return true
      }

      const tokensFor = key === 'AGENT_TOKENS_FOR' ? checkAgentTokensFor(String(validation.value)) : null
      if (tokensFor?.error) {
        json(res, { error: tokensFor.error }, 400)
        return true
      }

      const resolvedActor = typeof actor === 'string' && actor ? actor : 'dashboard'
      setStoreWriteActor(resolvedActor)
      const oldValue = getEffectiveSettingValue(key)
      const result = setOverride(key, value)
      if (!result.ok) {
        json(res, { error: result.error }, 400)
        return true
      }

      logConfigChange(key, oldValue, validation.value!, resolvedActor)
      logger.info({ key, oldValue, newValue: validation.value }, 'Setting updated')
      // APPROVALSLACK1030: where the owner's requests go changed -> the OLD target is told (Samu 66026).
      if (key === 'NOTIFY_SLACK_TARGET') void noticeTargetDrift(String(validation.value), { fallbackOld: String(oldValue) })
      // APPROVALSLACK1030 (2): the approving Slack id changed -> the OLD one is told (Dani 65925).
      if (key === 'SLACK_OWNER_USER_ID') void announceSlackOwnerChange(String(oldValue), String(validation.value))

      // PLANROTATEDEADLOCK1115 P5: the rotation switch no longer wires a scheduled task (the check runs in the
      // dashboard backend, the old task is retired at start), so saving it touches no task.
      json(res, { ok: true, key, value: validation.value, requiresRestart: def.requiresRestart, ...(tokensFor ? { unknownAgents: tokensFor.unknownAgents } : {}) })
    } catch (err) {
      logger.error({ err }, 'Failed to update setting')
      json(res, { error: 'Failed to update setting' }, 500)
    }
    return true
  }

  // DELETE /api/settings/<KEY>: remove the saved override, so the value falls
  // back to .env or the registry default. Idempotent: no override -> ok, with
  // removed:false. The response names the layer that answers now, because
  // "reset" does not always mean "the registry default": a key that is also in
  // .env lands on the .env value, and the page has to say so.
  const resetMatch = /^\/api\/settings\/([A-Z][A-Z0-9_]*)$/.exec(path)
  if (resetMatch && method === 'DELETE') {
    try {
      const key = resetMatch[1]
      const def = SETTINGS_REGISTRY.find((s) => s.key === key)
      if (!def) {
        json(res, { error: `Unknown setting key: ${key}` }, 404)
        return true
      }
      if (def.secret) {
        json(res, { error: 'Secret settings cannot be changed via this endpoint' }, 403)
        return true
      }

      let actor = 'dashboard'
      // A body cut off mid-way is refused (nothing reset), not read as "no body".
      const raw = await readBodyOrRefuse(req, res)
      if (!raw) return true
      try {
        const body = raw.toString()
        const parsed = body ? JSON.parse(body) : null
        if (parsed && typeof parsed.actor === 'string' && parsed.actor) actor = parsed.actor
      } catch {
        // A DELETE usually has no body; an unparsable one just keeps the default actor.
      }

      if (def.loosens?.(String(getEffectiveSettingValue(key)), String(getSettingFallback(key).value)) && !ownerCredential(ctx)) {
        refuseOwner(res, LOOSEN_FORBIDDEN.error)
        return true
      }
      if (def.ownerGated && !ownerCredential(ctx)) {
        refuseOwner(res, OWNER_GATED_FORBIDDEN.error)
        return true
      }
      setStoreWriteActor(actor)
      const oldValue = getEffectiveSettingValue(key)
      const result = clearOverride(key)
      if (!result.ok) {
        json(res, { error: result.error }, 409)
        return true
      }
      const now = getEffectiveSettingSource(key)
      if (result.removed) {
        logConfigChange(key, oldValue, now.value, actor)
        logger.info({ key, oldValue, newValue: now.value, source: now.source }, 'Setting override removed')
        if (key === 'NOTIFY_SLACK_TARGET') void noticeTargetDrift(String(now.value), { fallbackOld: String(oldValue) })
        if (key === 'SLACK_OWNER_USER_ID') void announceSlackOwnerChange(String(oldValue), String(now.value))
      }
      json(res, { ok: true, key, removed: result.removed, value: now.value, source: now.source, requiresRestart: def.requiresRestart })
    } catch (err) {
      logger.error({ err }, 'Failed to reset setting')
      json(res, { error: 'Failed to reset setting' }, 500)
    }
    return true
  }

  return false
}
