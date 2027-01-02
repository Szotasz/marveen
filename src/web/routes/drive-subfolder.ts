import { DRIVE_FOLDER_ID_RX } from '../../config-registry.js'
import { driveSubfolderAnswer } from '../drive-subfolder.js'
import { json } from '../http-helpers.js'
import type { RouteContext } from './types.js'

// GET /api/drive-subfolder?id=<folder id> -- DRIVEALTALANOS1229: the Drive gate's question (drive-subfolder.ts), on the
// install's own token only. The answer is yes or no, the allowed folder's ID and a reason code.
export async function tryHandleDriveSubfolder(ctx: RouteContext): Promise<boolean> {
  const { res, path, method, url } = ctx
  if (path !== '/api/drive-subfolder' || method !== 'GET') return false
  if (ctx.auth?.kind !== 'token' || ctx.auth.tokenAgent) {
    json(res, { error: 'Only the Drive gate asks this, with the dashboard token' }, 403)
    return true
  }
  const id = url.searchParams.get('id') ?? ''
  if (!DRIVE_FOLDER_ID_RX.test(id)) {
    json(res, { error: 'id must be a Drive folder ID' }, 400)
    return true
  }
  json(res, await driveSubfolderAnswer(id))
  return true
}
