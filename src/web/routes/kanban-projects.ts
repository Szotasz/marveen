import { existsSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { listKanbanProjectSummaries, upsertKanbanProjectDescription, upsertKanbanProjectFilesPath } from '../../db.js'
import { readBody, json } from '../http-helpers.js'
import type { RouteContext } from './types.js'

// Opens a local file manager (nautilus) window on this machine's own,
// already-running desktop session -- NOT a copy-pasteable text, NOT a
// browser file:// link, a real file-manager window. This only works because
// the dashboard process and the GUI session run as the SAME local Linux
// user on the SAME machine: DISPLAY/XAUTHORITY below are configurable per
// install, with generic X11 defaults -- there is no multi-machine/
// remote-desktop case to handle here, the dashboard only ever runs on the
// one machine whose desktop it opens.
const DESKTOP_DISPLAY = process.env.DASHBOARD_DESKTOP_DISPLAY || ':0'
const DESKTOP_XAUTHORITY = process.env.DASHBOARD_DESKTOP_XAUTHORITY || ''

// Restricted to PROJECT_FILES_ROOT (an install-configured root directory for
// project files, if set) so this endpoint cannot be used to pop a file
// manager open on an arbitrary system path -- it is a convenience for
// project folders, not a general remote-path browser. With no root
// configured, any existing absolute directory path is allowed.
const PROJECT_FILES_ROOT = process.env.PROJECT_FILES_ROOT || ''
function isOpenableProjectPath(p: string): boolean {
  if (PROJECT_FILES_ROOT && !p.startsWith(PROJECT_FILES_ROOT)) return false
  return existsSync(p) && statSync(p).isDirectory()
}

// Project-overview endpoints: a human-readable, project-grouped summary of the
// kanban board, distinct from the existing GET /api/kanban-projects (kanban.ts)
// which only returns the bare distinct project-name list for the card-modal
// datalist. Kept in its own file rather than folded into kanban.ts (already
// several hundred lines) so the project-summary concern stays easy to find and
// to port -- these two endpoints depend on nothing fleet-specific, only on the
// generic `project` string already stored on kanban_cards.
export async function tryHandleKanbanProjects(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/kanban-projects/summary' && method === 'GET') {
    json(res, listKanbanProjectSummaries())
    return true
  }

  const descMatch = path.match(/^\/api\/kanban-projects\/([^/]+)$/)
  if (descMatch && method === 'PUT') {
    const project = decodeURIComponent(descMatch[1])
    const body = await readBody(req)
    const { description, filesPath } = JSON.parse(body.toString()) as { description?: string; filesPath?: string }
    if (description === undefined && filesPath === undefined) {
      json(res, { error: 'description vagy filesPath mező kötelező (string, üres string is elfogadott)' }, 400)
      return true
    }
    let changed = false
    if (description !== undefined) {
      if (typeof description !== 'string') {
        json(res, { error: 'description mező csak string lehet' }, 400)
        return true
      }
      changed = upsertKanbanProjectDescription(project, description).changed || changed
    }
    if (filesPath !== undefined) {
      if (typeof filesPath !== 'string') {
        json(res, { error: 'filesPath mező csak string lehet' }, 400)
        return true
      }
      changed = upsertKanbanProjectFilesPath(project, filesPath).changed || changed
    }
    json(res, { ok: true, changed })
    return true
  }

  if (path === '/api/open-file-manager' && method === 'POST') {
    const body = await readBody(req)
    let parsed: { path?: unknown }
    try {
      parsed = JSON.parse(body.toString())
    } catch {
      json(res, { error: 'Érvénytelen JSON' }, 400)
      return true
    }
    const targetPath = typeof parsed.path === 'string' ? parsed.path.trim() : ''
    if (!targetPath) {
      json(res, { error: 'path mező kötelező' }, 400)
      return true
    }
    if (!isOpenableProjectPath(targetPath)) {
      json(res, { error: 'Az útvonal nem létező vagy nem engedélyezett mappa' }, 400)
      return true
    }
    try {
      const child = spawn('nautilus', [targetPath], {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, DISPLAY: DESKTOP_DISPLAY, ...(DESKTOP_XAUTHORITY ? { XAUTHORITY: DESKTOP_XAUTHORITY } : {}) },
      })
      child.unref()
    } catch (err) {
      json(res, { error: 'A fájlkezelő indítása nem sikerült: ' + (err instanceof Error ? err.message : String(err)) }, 500)
      return true
    }
    json(res, { ok: true })
    return true
  }

  return false
}
