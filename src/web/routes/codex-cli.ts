import { json } from '../http-helpers.js'
import { codexCliStatus, installCodexCli } from '../codex-cli.js'
import { logger } from '../../logger.js'
import { mayActAsOwner, refuseOwner } from './auth.js'
import type { RouteContext } from './types.js'

// CODEXINSTALL1214: the Codex CLI the Codex engine needs, checked and installed from the agent form.
//   GET  /api/codex-cli          -> { found, source, path, version, pinned, current, canInstall, installing, lastError }
//   POST /api/codex-cli/install  -> installs or updates to the pinned version (scripts/codex-cli); answers the new status
// The install runs code downloaded from the network, so it is an owner action (mayActAsOwner), and the request carries
// nothing: no version, package name or path (a body is not read). One install at a time: a second POST joins it.
export async function tryHandleCodexCli(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx
  if (path !== '/api/codex-cli' && path !== '/api/codex-cli/install') return false
  const install = path === '/api/codex-cli/install'
  if ((install && method !== 'POST') || (!install && method !== 'GET')) {
    json(res, { error: 'Method not allowed' }, 405)
    return true
  }
  try {
    if (!install) {
      json(res, await codexCliStatus())
      return true
    }
    if (!mayActAsOwner(ctx.auth, req)) {
      refuseOwner(res, 'Installing the Codex CLI needs the dashboard login (an owner session).')
      return true
    }
    const status = await installCodexCli()
    json(res, { ok: status.lastError === null && status.current, ...status }, status.lastError === null ? 200 : 502)
  } catch (err) {
    logger.warn({ err }, 'codex cli route failed')
    json(res, { error: 'The Codex CLI check failed.' }, 500)
  }
  return true
}
