import { json } from '../http-helpers.js'
import { codexCliStatus, installCodexCli } from '../codex-cli.js'
import { logger } from '../../logger.js'
import { mayActAsOwnerOrFirstRun, refuseOwner } from './auth.js'
import type { RouteContext } from './types.js'

// CODEXINSTALL1214: the Codex CLI the Codex engine needs, checked and installed from the agent form.
//   GET  /api/codex-cli          -> { found, source, path, version, pinned, current, canInstall, installing, lastError }
//   POST /api/codex-cli/install  -> installs or updates to the pinned version (scripts/codex-cli); answers the new status
// The install runs code downloaded from the network, so it is an owner action, with the agent-create gate's first-run
// setup (FIRST_RUN_PATHS 'codex-cli-install': the onboarding wizard may create a Codex agent before any login exists,
// and without a body only the pinned package can be installed). The request carries nothing: no version, package name
// or path (a body is not read). One install at a time: a POST while one runs gets 409 (busy).
// Dani 43064: the page gets the error class only (lastError), never npm's output.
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
    if (!mayActAsOwnerOrFirstRun(ctx.auth, req, 'codex-cli-install')) {
      refuseOwner(res, 'Installing the Codex CLI needs the dashboard login (an owner session).')
      return true
    }
    const running = installCodexCli()
    if (!running) {
      json(res, { ok: false, error: 'busy' }, 409)
      return true
    }
    const status = await running
    json(res, { ok: status.lastError === null && status.current, ...status }, status.lastError === null ? 200 : 502)
  } catch (err) {
    logger.warn({ err }, 'codex cli route failed')
    json(res, { error: 'The Codex CLI check failed.' }, 500)
  }
  return true
}
