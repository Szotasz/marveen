import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../../config.js'
import { logger } from '../../logger.js'
import { isFleetFrozen } from '../fleet-freeze.js'
import { gromzoCodexBridgeRunning, gromzoCodexSend, gromzoCodexTyping, ledgerOut } from '../gromzo-codex-bridge.js'
import { json, methodNotAllowed, readBodyOrRefuse } from '../http-helpers.js'
import type { RouteContext } from './types.js'

// CODEXGROMZOCH1213: the outbound half of a relay-mode Codex agent's Gromzo channel (inbound: gromzo-codex-bridge.ts).
//
//   POST /api/gromzo-relay/reply   {agent, text}  -> 200 {ok:true} once mxd took it
//   POST /api/gromzo-relay/typing  {agent, on}    -> 200 {ok:true}
//
// The caller is the agent's relay daemon (scripts/codex-relay/relay.mjs), which forces `agent` to its own name; a
// per-agent token is bound to the same field in auth-gate.ts. Before anything goes out: the fleet freeze (423), the
// bridge must hold this agent's connection (409: only a relay-mode Codex agent with Gromzo on has one), and a reply
// passes the outgoing-copy gate (422 with the gate's reason, which the agent reads and fixes). A reply that went out
// is written to the conversation ledger under the owner DM.

const MAX_BODY_BYTES = 64 * 1024
const MAX_TEXT_CHARS = 16_000
const AGENT_RE = /^[a-z0-9-]{1,32}$/
const GATE_TIMEOUT_MS = 20_000

/** Run the outgoing-copy gate on a reply text as it runs on a channel reply. Null: allowed; else the reason. */
export function copyGateVerdict(text: string, gate = join(PROJECT_ROOT, 'scripts', 'hooks', 'outgoing-copy-gate.py')): string | null {
  const r = spawnSync('python3', ['-I', '-S', gate], {
    input: JSON.stringify({ tool_name: 'gromzo_relay__reply', tool_input: { text } }),
    encoding: 'utf8',
    timeout: GATE_TIMEOUT_MS,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '' },
  })
  if (r.status === 0) return null
  const why = (r.stderr || '').trim()
  return why || (r.error ? `outgoing-copy gate did not run: ${r.error.message}` : `outgoing-copy gate refused (rc ${String(r.status)})`)
}

async function readObject(ctx: RouteContext): Promise<Record<string, unknown> | null> {
  const raw = await readBodyOrRefuse(ctx.req, ctx.res, { maxBytes: MAX_BODY_BYTES })
  if (raw === null) return null
  try {
    const v = JSON.parse(raw.toString('utf8')) as unknown
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  } catch { /* below */ }
  json(ctx.res, { error: 'body must be a JSON object' }, 400)
  return null
}

export async function tryHandleGromzoRelay(ctx: RouteContext, deps = { copyGateVerdict }): Promise<boolean> {
  const { res, path, method } = ctx
  if (path !== '/api/gromzo-relay/reply' && path !== '/api/gromzo-relay/typing') return false
  if (!ctx.auth) { json(res, { error: 'Unauthorized' }, 401); return true }
  if (method !== 'POST') { methodNotAllowed(res, method, ['POST']); return true }
  const body = await readObject(ctx)
  if (body === null) return true
  const agent = typeof body.agent === 'string' ? body.agent : ''
  if (!AGENT_RE.test(agent)) { json(res, { error: 'agent must be an mxd slug' }, 400); return true }
  if (isFleetFrozen()) { json(res, { error: 'the fleet is frozen: nothing goes out' }, 423); return true }
  if (!gromzoCodexBridgeRunning(agent)) {
    json(res, { error: 'no Gromzo connection for this agent (only a relay-mode Codex agent with Gromzo on has one)' }, 409)
    return true
  }
  if (path.endsWith('/typing')) {
    if (typeof body.on !== 'boolean') { json(res, { error: 'on must be true or false' }, 400); return true }
    const err = await gromzoCodexTyping(agent, body.on).catch((e: unknown) => (e instanceof Error ? e.message : String(e)))
    json(res, err === null ? { ok: true } : { error: err }, err === null ? 200 : 502)
    return true
  }
  const text = typeof body.text === 'string' ? body.text : ''
  if (text.trim() === '' || text.length > MAX_TEXT_CHARS) {
    json(res, { error: `text must be 1 to ${MAX_TEXT_CHARS} characters` }, 400)
    return true
  }
  const refused = deps.copyGateVerdict(text)
  if (refused !== null) {
    logger.info({ agent }, 'gromzo relay: reply refused by the outgoing-copy gate')
    json(res, { error: refused }, 422)
    return true
  }
  const sent = await gromzoCodexSend(agent, text).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e), chat: null }))
  if (sent.error !== null) { json(res, { error: sent.error }, 502); return true }
  try { ledgerOut(agent, sent.chat, text) } catch (e) {
    logger.warn({ agent, err: e instanceof Error ? e.message : String(e) }, 'gromzo relay: reply sent, ledger row not written')
  }
  json(res, { ok: true })
  return true
}
