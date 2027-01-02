// DRIVELISTGZ1221: a Drive folder (target) or a local folder (source) added to the Drive gate's lists on a Gromzo
// approval card, and written by the server. The setting_change pattern (setting-change-approval.ts):
//   1. fileDriveFolderAllow: only on an install with Gromzo; validates the request (target: 1..12 folder IDs, none
//      repeated or already listed; source: an existing, unlinked directory that is not the install, the store, the
//      home folder or a secret folder; secret, GSECRETLOCALLIST1220: 1..12 existing, unlinked directories no upload may
//      come from, none of them banned already), stores the canonical spec and opens a drive_folder_allow approval bound
//      to its sha256, approved only on the owner's Gromzo app (db.ts GROMZO_ONLY_APPROVAL_CATEGORIES).
//   2. consumeDriveFolderAllow: after an approved decision committed, in ONE transaction it consumes the approval, stamps
//      the spec row, re-hashes the stored JSON and re-checks it. Then it adds the rows, all or none, keeping the rows
//      already there; a list file of another shape is never overwritten (refused, alerted).
//   3. sweepDriveFolderAllowOnStart: as the setting_change sweep.
// The gates' reading of the three files does not change shape: they read them as they read them today, and no hook or
// agent may write them (db-write-gate PROTECTED_INSTALL_PATHS).
// DRIVELISTLEVETEL1224: a body with "op": "remove" takes 1..12 target rows, or one source row, off the list the same way
// (the same category, card and consumer). A row is found by its exact list value, all of them or none; the request holds
// the list file's sha256, and any other bytes at approval refuse it. The secret list has no removal: that would loosen.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { getDb, createApproval, consumeApproval, registerApprovalConsumer, createAgentMessage, type Approval } from '../db.js'
import { MAIN_AGENT_ID, PROJECT_ROOT, STORE_DIR } from '../config.js'
import { DRIVE_FOLDER_ID_RX } from '../config-registry.js'
import { logger } from '../logger.js'
import { setStoreWriteActor, clearStoreWriteActor } from '../store-watcher.js'
import { canonicalJson } from './agent-create-spec.js'
import { postApprovalToGromzo } from './agent-create-gromzo.js'
import { isRequesterName } from './permission-change-spec.js'
import {
  DRIVE_FOLDER_ALLOW_CATEGORY, NAME_MAX, TARGET_IDS_MAX, driveFolderAllowSpecProblem, renderDriveFolderAllow,
  type DriveFolderAllowSpec, type DriveFolderRemoveSpec, type DriveFolderSpec, type SecretFolder, type TargetFolder,
} from './drive-folder-allow-spec.js'
import type { ApprovalLang } from './approval-texts.js'

export { DRIVE_FOLDER_ALLOW_CATEGORY } from './drive-folder-allow-spec.js'
export const DRIVE_FOLDER_ALLOW_TIMEOUT_S = 24 * 3600
export const DRIVE_FOLDER_ALLOW_CONSUME_WINDOW_S = 24 * 3600

/** The two files the gate reads (calendar-invite-gate.py ALLOWED_FOLDERS_PATH, UPLOAD_SOURCES_PATH). Functions, so a
 *  test's STORE_DIR is read at call time. */
export const allowedFoldersPath = (): string => join(STORE_DIR, 'drive-allowed-folders.json')
export const uploadSourcesPath = (): string => join(STORE_DIR, 'drive-upload-sources.json')
/** The file db-write-gate.mjs localSecretDirs reads (GSECRETLOCALLIST1220). */
export const secretFoldersPath = (): string => join(STORE_DIR, 'upload-secret-folders.json')

/** The secret folders under the home folder no upload may come from: db-write-gate.mjs SECRET_HOME_DIRS, the same list
 *  (a drift test holds them equal). A source folder may be none of these, inside none and hold none. */
export const SECRET_HOME_DIRS = ['.ssh', '.aws', '.gnupg', join('.config', 'gh'), '.gmail-mcp', join('.config', 'google-drive-mcp'),
  join('.config', 'google-calendar-mcp'), join('.config', 'gcloud'), join('.docker', 'config.json'),
  join('.config', 'marveen', 'google-service-account.json')]

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

type GromzoPost = (approval: Approval, lang: ApprovalLang) => Promise<unknown>
const defaultPost: GromzoPost = (approval, lang) => postApprovalToGromzo(approval, lang)

// ---- the two list files, read in the gate's shape ----

/** sha256: of the text these rows were read from ('' for a missing file). */
type ListRead<T> = { ok: true; rows: T[]; exists: boolean; sha256: string } | { ok: false; why: string }
interface FolderRow { id: string; note?: string }
interface SourceRow { path: string; note?: string }

/** store/drive-allowed-folders.json as the gate reads it ({"folders": [{"id", "note"?}]}); a missing file is the empty
 *  list. Any other shape is not ok: the server never overwrites what it cannot read. */
export function readFolderList(): ListRead<FolderRow> {
  return readList(allowedFoldersPath(), 'folders', (e) => typeof e.id === 'string' && DRIVE_FOLDER_ID_RX.test(e.id)
    && Object.keys(e).every((k) => k === 'id' || k === 'note'), (e) => e.id as string)
}

/** store/drive-upload-sources.json ({"sources": [{"path", "note"?}]}), read as the gate reads it. */
export function readSourceList(): ListRead<SourceRow> {
  return readList(uploadSourcesPath(), 'sources', pathRowOk, (e) => e.path as string)
}

/** store/upload-secret-folders.json ({"folders": [{"path", "note"?}]}). The gate skips a bad row and keeps the good ones;
 *  the server is stricter: a file with one is not ok here, so it is never rewritten. */
export function readSecretList(): ListRead<SourceRow> {
  return readList(secretFoldersPath(), 'folders', pathRowOk, (e) => e.path as string)
}

const pathRowOk = (e: Record<string, unknown>): boolean => typeof e.path === 'string' && e.path.startsWith('/')
  && Object.keys(e).every((k) => k === 'path' || k === 'note')

function readList<T>(path: string, key: string, rowOk: (e: Record<string, unknown>) => boolean, keyOf: (e: Record<string, unknown>) => string): ListRead<T> {
  if (!existsSync(path)) return { ok: true, rows: [], exists: false, sha256: sha256('') }
  let text: string
  let data: unknown
  try { text = readFileSync(path, 'utf8'); data = JSON.parse(text) } catch (err) { return { ok: false, why: `unreadable (${err instanceof Error ? err.message : String(err)})` } }
  if (!isObj(data) || Object.keys(data).join(',') !== key || !Array.isArray(data[key])) return { ok: false, why: `not {"${key}": [...]}` }
  const seen = new Set<string>()
  for (const e of data[key] as unknown[]) {
    if (!isObj(e) || !rowOk(e) || (e.note !== undefined && typeof e.note !== 'string')) return { ok: false, why: 'a row of another shape' }
    const k = keyOf(e)
    if (seen.has(k)) return { ok: false, why: 'a repeated row' }
    seen.add(k)
  }
  return { ok: true, rows: data[key] as T[], exists: true, sha256: sha256(text) }
}

/** Writes the whole list through a temporary file and a rename in the same folder (atomic on one volume). */
function writeList(path: string, key: string, rows: unknown[]): void {
  const tmp = `${path}.tmp.${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, JSON.stringify({ [key]: rows }, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, path)
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* renamed already */ }
  }
}

// ---- a local folder's checks (Samu 48842) ----

// The native call returns the on-disk case, as the gate reads it: on a case-insensitive volume the JS one keeps ~/.SSH.
const real = (p: string): string | null => { try { return realpathSync.native(p) } catch { return null } }
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep)

type FolderCheck = { problem: string } | { resolved: string }

/** What a source and a secret folder both must be: an existing, unlinked directory, not the home folder or the install. */
function localFolderProblem(given: string): FolderCheck {
  if (!given.startsWith('/') || /[\0\n\r]/.test(given) || given.length > 1024) return { problem: 'path must be an absolute path' }
  let st
  try { st = lstatSync(given) } catch { return { problem: 'path does not exist' } }
  if (st.isSymbolicLink()) return { problem: 'path is a symbolic link; give the real folder' }
  if (!st.isDirectory()) return { problem: 'path is not a folder' }
  const resolved = real(given)
  if (!resolved) return { problem: 'path cannot be resolved' }
  const home = real(homedir()) ?? homedir()
  const root = real(PROJECT_ROOT) ?? PROJECT_ROOT
  // the home folder, the install root, or any folder above either ("/" included)
  if (within(home, resolved) || within(root, resolved)) return { problem: 'path is the home folder, the install root or a folder above them' }
  return { resolved }
}

/** Every folder no upload may come from, by its real path: the built-in ones and this machine's list. Null when that list
 *  cannot be read: nothing is added on a guess. */
function secretFolders(): string[] | null {
  const list = readSecretList()
  if (!list.ok) return null
  return [...SECRET_HOME_DIRS.map((d) => join(homedir(), d)), ...list.rows.map((r) => r.path)].map((p) => real(p) ?? p)
}
const LIST_UNREADABLE = 'store/upload-secret-folders.json cannot be read, so the secret folders are not known'

/** The first reason a path may not be a source folder; `resolved` is its real path when it may. */
export function sourceFolderProblem(given: string): FolderCheck {
  const checked = localFolderProblem(given)
  if ('problem' in checked) return checked
  const store = real(STORE_DIR) ?? STORE_DIR
  if (within(checked.resolved, store)) return { problem: 'path is the store or a folder under it' }
  // the store's real place may be outside the install root (a linked store): a folder above it holds it
  if (within(store, checked.resolved)) return { problem: 'path is a folder above the store' }
  const secrets = secretFolders()
  if (!secrets) return { problem: LIST_UNREADABLE }
  if (secrets.some((s) => within(checked.resolved, s) || within(s, checked.resolved))) return { problem: 'path is a secret folder, inside one, or holds one' }
  return checked
}

/** The first reason a path may not join the secret list. A folder already banned is refused: the owner would decide on a
 *  row that changes nothing. A folder that holds a banned one may join: that widens the ban. A folder inside the install
 *  is refused (Samu 50503): the agents deliver from there, and the app cannot take a row off again; the store and the
 *  secret files known by name are banned there without a row. */
export function secretFolderProblem(given: string): FolderCheck {
  const checked = localFolderProblem(given)
  if ('problem' in checked) return checked
  if (within(checked.resolved, real(PROJECT_ROOT) ?? PROJECT_ROOT)) return { problem: 'path is inside the install: the agents could deliver nothing from it' }
  const secrets = secretFolders()
  if (!secrets) return { problem: LIST_UNREADABLE }
  // the store's real place may be outside the install (a linked store)
  if ([real(STORE_DIR) ?? STORE_DIR, ...secrets].some((s) => within(checked.resolved, s))) return { problem: 'no upload may come from this folder already' }
  return checked
}

// ---- a removal (DRIVELISTLEVETEL1224) ----

/** The list a removal is about, its rows as key + note. */
function removalList(list: 'target' | 'source'): { file: string; read: ListRead<{ key: string; note?: string; row: FolderRow | SourceRow }> } {
  if (list === 'target') {
    const read = readFolderList()
    return { file: allowedFoldersPath(), read: read.ok ? { ...read, rows: read.rows.map((row) => ({ key: row.id, note: row.note, row })) } : read }
  }
  const read = readSourceList()
  return { file: uploadSourcesPath(), read: read.ok ? { ...read, rows: read.rows.map((row) => ({ key: row.path, note: row.note, row })) } : read }
}

/** The name on a list row: out of a note noteFor wrote, or a hand-written note as it is; cut to NAME_MAX. */
function nameOfNote(note: string | undefined): string {
  const m = /^(?:"([^]*)" )?\(Gromzo-jóváhagyás [0-9a-f-]{36}, \d{4}-\d{2}-\d{2}\)$/.exec(note ?? '')
  return [...(m ? m[1] ?? '' : note ?? '')].slice(0, NAME_MAX).join('')
}

type Refusal = { status: number; body: Record<string, unknown> }

/** The spec of a removal request, or why it is refused. A key must equal the list's own value: nothing is trimmed or
 *  resolved, so a source folder that no longer exists can go too. */
function removalSpec(body: Record<string, unknown>, requestedBy: string): DriveFolderRemoveSpec | Refusal {
  if (body.op !== 'remove') return { status: 400, body: { error: 'op may only be "remove"' } }
  if (body.list === 'secret') return { status: 400, body: { error: 'secret_list_no_removal', message: 'A folder cannot be taken off the secret list by a request: that would loosen the upload ban.' } }
  const list = body.list === 'target' ? 'target' : 'source'
  const shape = list === 'target' ? '{"op": "remove", "list": "target", "folders": [{"id": "<folder id>"}]}' : '{"op": "remove", "list": "source", "path": "<absolute folder>"}'
  const field = list === 'target' ? 'folders' : 'path'
  const raw = list === 'target' ? body.folders : [{ id: body.path }]
  if (!Object.keys(body).every((k) => ['op', 'list', field, 'requested_by'].includes(k)) || !Array.isArray(raw) || raw.length < 1 || raw.length > TARGET_IDS_MAX
    || !raw.every((e) => isObj(e) && Object.keys(e).join(',') === 'id' && typeof e.id === 'string')) {
    return { status: 400, body: { error: `a removal must be ${shape}, with 1 to ${TARGET_IDS_MAX} folders` } }
  }
  const keys = (raw as Array<{ id: string }>).map((e) => e.id).sort()
  const { file, read } = removalList(list)
  if (!read.ok) return { status: 409, body: { error: 'list_unreadable', message: `${file} is ${read.why}; nothing can be taken off until it is fixed.` } }
  const missing = keys.filter((k) => !read.rows.some((r) => r.key === k))
  if (missing.length) return { status: 409, body: { error: 'not_listed', folders: missing, message: `Not on the list: ${missing.join(', ')}.` } }
  // a source row under another listed one changes nothing by going: the owner would decide on nothing
  const over = list === 'source' ? read.rows.find((r) => r.key !== keys[0] && within(keys[0], r.key)) : undefined
  if (over) return { status: 409, body: { error: 'still_covered', path: over.key, message: `The folder above it is on the list too, so its files would go on without asking: ${over.key}.` } }
  const rows = keys.map((key) => ({ key, name: nameOfNote(read.rows.find((r) => r.key === key)?.note) }))
  return { op: 'remove', list, rows, list_sha256: read.sha256, requested_by: requestedBy }
}

/** Takes the spec's rows off, all or none. Returns null when written, else the reason nothing was written. */
function applyRemoval(spec: DriveFolderRemoveSpec): string | null {
  const { file, read } = removalList(spec.list)
  if (!read.ok) return `list_unreadable:${read.why}`
  if (read.sha256 !== spec.list_sha256) return 'list_changed'
  const gone = new Set(spec.rows.map((r) => r.key))
  const kept = read.rows.filter((r) => !gone.has(r.key))
  if (kept.length !== read.rows.length - gone.size) return 'not_listed'
  writeList(file, spec.list === 'target' ? 'folders' : 'sources', kept.map((r) => r.row))
  return null
}

const rowCount = (spec: DriveFolderSpec): number => 'op' in spec ? spec.rows.length : spec.list === 'source' ? 1 : spec.folders.length

// ---- filing ----

/** Files a request. body: {"list": "target", "folders": [{"id", "name"?}...]}, {"list": "source", "path", "name"?} or
 *  {"list": "secret", "folders": [{"path", "name"?}...]}; a removal is removalSpec's. requestedBy: as the route resolved it (self-declared on the shared token; the card says it is not verified). */
export function fileDriveFolderAllow(requestedBy: string, body: unknown, gromzoSource: string | null, lang: ApprovalLang = 'hu', post: GromzoPost = defaultPost): { status: number; body: Record<string, unknown>; gromzoPost?: Promise<unknown> } {
  if (!isRequesterName(requestedBy)) return { status: 400, body: { error: 'the requester is not a valid agent name' } }
  if (!isObj(body) || (body.list !== 'target' && body.list !== 'source' && body.list !== 'secret')) {
    return { status: 400, body: { error: 'body must be {"list": "target", "folders": [{"id": "<folder id>", "name": "<name>"}]}, {"list": "source", "path": "<absolute folder>", "name": "<name>"} or {"list": "secret", "folders": [{"path": "<absolute folder>", "name": "<name>"}]}' } }
  }
  if (gromzoSource === null) return { status: 409, body: { error: 'gromzo_required', message: 'A drive_folder_allow request is approved only in the Gromzo app, and this install has no Gromzo.' } }
  const nameOf = (v: unknown): string | null => v === undefined ? '' : typeof v === 'string' ? v.trim() : null
  let spec: DriveFolderSpec
  if ('op' in body) {
    const removal = removalSpec(body, requestedBy)
    if ('status' in removal) return removal
    spec = removal
  } else if (body.list === 'target') {
    if (!Object.keys(body).every((k) => ['list', 'folders', 'requested_by'].includes(k))) return { status: 400, body: { error: 'a target request has list, folders and requested_by only' } }
    const raw = body.folders
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > TARGET_IDS_MAX) return { status: 400, body: { error: `folders must hold 1 to ${TARGET_IDS_MAX} folders` } }
    const folders: TargetFolder[] = []
    for (const e of raw) {
      if (!isObj(e) || !Object.keys(e).every((k) => k === 'id' || k === 'name') || typeof e.id !== 'string' || !DRIVE_FOLDER_ID_RX.test(e.id.trim())) {
        return { status: 400, body: { error: 'each folder must be {"id": "<Google Drive folder ID>", "name": "<name>"}' } }
      }
      const name = nameOf(e.name)
      if (name === null) return { status: 400, body: { error: 'a name must be a string' } }
      const id = e.id.trim()
      if (folders.some((f) => f.id === id)) return { status: 400, body: { error: `folder ${id} is given twice`, folder: id } }
      folders.push({ id, name })
    }
    const list = readFolderList()
    if (!list.ok) return { status: 409, body: { error: 'list_unreadable', message: `store/drive-allowed-folders.json is ${list.why}; nothing can be added until it is fixed.` } }
    const listed = folders.filter((f) => list.rows.some((r) => r.id === f.id)).map((f) => f.id)
    if (listed.length) return { status: 409, body: { error: 'already_listed', folders: listed, message: `Already on the list: ${listed.join(', ')}.` } }
    folders.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    spec = { list: 'target', folders, requested_by: requestedBy }
  } else if (body.list === 'secret') {
    if (!Object.keys(body).every((k) => ['list', 'folders', 'requested_by'].includes(k))) return { status: 400, body: { error: 'a secret request has list, folders and requested_by only' } }
    const raw = body.folders
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > TARGET_IDS_MAX) return { status: 400, body: { error: `folders must hold 1 to ${TARGET_IDS_MAX} folders` } }
    const folders: SecretFolder[] = []
    for (const e of raw) {
      if (!isObj(e) || !Object.keys(e).every((k) => k === 'path' || k === 'name') || typeof e.path !== 'string') {
        return { status: 400, body: { error: 'each folder must be {"path": "<absolute folder>", "name": "<name>"}' } }
      }
      const name = nameOf(e.name)
      if (name === null) return { status: 400, body: { error: 'a name must be a string' } }
      const checked = secretFolderProblem(e.path)
      if ('problem' in checked) return { status: 400, body: { error: checked.problem, path: e.path } }
      folders.push({ path: checked.resolved, name })
    }
    folders.sort((a, b) => (a.path < b.path ? -1 : 1)) // a folder given twice is refused by the spec check below
    spec = { list: 'secret', folders, requested_by: requestedBy }
  } else {
    if (!Object.keys(body).every((k) => ['list', 'path', 'name', 'requested_by'].includes(k))) return { status: 400, body: { error: 'a source request has list, path, name and requested_by only' } }
    if (typeof body.path !== 'string') return { status: 400, body: { error: 'path must be an absolute path' } }
    const name = nameOf(body.name)
    if (name === null) return { status: 400, body: { error: 'a name must be a string' } }
    const checked = sourceFolderProblem(body.path)
    if ('problem' in checked) return { status: 400, body: { error: checked.problem } }
    const list = readSourceList()
    if (!list.ok) return { status: 409, body: { error: 'list_unreadable', message: `store/drive-upload-sources.json is ${list.why}; nothing can be added until it is fixed.` } }
    if (list.rows.some((r) => r.path === checked.resolved)) return { status: 409, body: { error: 'already_listed', path: checked.resolved, message: 'This folder is already on the list.' } }
    spec = { list: 'source', path: checked.resolved, name, requested_by: requestedBy }
  }
  const problem = driveFolderAllowSpecProblem(spec)
  if (problem) return { status: 400, body: { error: problem } }
  const json = canonicalJson(spec)
  const hash = sha256(json)
  const id = randomUUID()
  const now = Math.floor(Date.now() / 1000)
  // One open request per spec hash: the same request again gets the open one back (the skill_approve way).
  const open = getDb().transaction((): string | null => {
    const row = getDb().prepare(`
      SELECT a.id FROM approvals a JOIN drive_folder_allow_specs s ON s.approval_id = a.id
      WHERE a.category = ? AND s.content_hash = ? AND (
        (a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?))
        OR (a.status = 'approved' AND a.consumed_at IS NULL AND a.resolved_at >= ?)
      )
      LIMIT 1
    `).get(DRIVE_FOLDER_ALLOW_CATEGORY, hash, now, now - DRIVE_FOLDER_ALLOW_CONSUME_WINDOW_S) as { id: string } | undefined
    if (row) return row.id
    createApproval({ id, agent_id: requestedBy, category: DRIVE_FOLDER_ALLOW_CATEGORY, action_description: renderDriveFolderAllow(spec, hash, lang), action_payload: null, timeout_at: now + DRIVE_FOLDER_ALLOW_TIMEOUT_S, content_hash: hash })
    getDb().prepare(`
      INSERT INTO drive_folder_allow_specs (approval_id, list_kind, spec_json, content_hash, requested_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, spec.list, json, hash, requestedBy, now)
    return null
  })()
  if (open) return { status: 409, body: { error: 'open_request_exists', approvalId: open, message: 'The same request is open; wait for the owner to decide it.' } }
  logger.info({ approvalId: id, requestedBy, list: spec.list, remove: 'op' in spec, count: rowCount(spec) }, 'drive_folder_allow request filed; waiting for the owner')
  let gromzoPost: Promise<unknown> = Promise.resolve('error')
  try {
    const approval = getDb().prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined
    if (approval) gromzoPost = post(approval, lang).catch((err) => { logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'drive_folder_allow: the Gromzo post failed'); return 'error' })
  } catch (err) {
    logger.error({ approvalId: id, err: err instanceof Error ? err.message : String(err) }, 'drive_folder_allow: the Gromzo post failed')
  }
  return { status: 201, body: { ok: true, approvalId: id, contentHash: hash }, gromzoPost }
}

// ---- consuming ----

export function driveFolderAllowOutcome(approvalId: string): string | null {
  const row = getDb().prepare('SELECT outcome FROM drive_folder_allow_specs WHERE approval_id = ?').get(approvalId) as { outcome: string | null } | undefined
  return row?.outcome ?? null
}

function setOutcome(approvalId: string, outcome: string): void {
  getDb().prepare('UPDATE drive_folder_allow_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ?').run(outcome, Math.floor(Date.now() / 1000), approvalId)
}

function alertMain(text: string): void {
  try { createAgentMessage('system', MAIN_AGENT_ID, text) } catch (err) { logger.error({ err }, 'drive_folder_allow alert to the main agent failed') }
}

export type DriveAllowConsumeStep = { go: true; spec: DriveFolderSpec } | { go: false; reason: string }

/** The transaction: consume, stamp, re-check the stored JSON and its content. Exported for the tests. */
export function consumeDriveFolderAllowStep(approvalId: string): DriveAllowConsumeStep {
  const db = getDb()
  return db.transaction((): DriveAllowConsumeStep => {
    const row = db.prepare('SELECT spec_json, content_hash FROM drive_folder_allow_specs WHERE approval_id = ?').get(approvalId) as { spec_json: string; content_hash: string } | undefined
    if (!row) return { go: false, reason: 'no_spec' }
    const c = consumeApproval({ id: approvalId, contentHash: row.content_hash, consumer: DRIVE_FOLDER_ALLOW_CATEGORY, messageId: approvalId, windowSeconds: DRIVE_FOLDER_ALLOW_CONSUME_WINDOW_S, category: DRIVE_FOLDER_ALLOW_CATEGORY })
    if (!c.ok) {
      if (c.reason !== 'already_consumed') {
        db.prepare('UPDATE drive_folder_allow_specs SET outcome = ?, outcome_at = ? WHERE approval_id = ? AND outcome IS NULL').run(`refused:consume_${c.reason}`, Math.floor(Date.now() / 1000), approvalId)
      }
      return { go: false, reason: `consume_refused:${c.reason}` }
    }
    const stamped = db.prepare('UPDATE drive_folder_allow_specs SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL').run(Math.floor(Date.now() / 1000), approvalId).changes
    if (stamped !== 1) throw new Error('drive_folder_allow spec already consumed while its approval was not')
    const refuse = (reason: string): DriveAllowConsumeStep => { setOutcome(approvalId, `refused:${reason}`); return { go: false, reason } }
    if (sha256(row.spec_json) !== row.content_hash) return refuse('spec_changed')
    let spec: unknown
    try { spec = JSON.parse(row.spec_json) } catch { return refuse('spec_changed') }
    if (driveFolderAllowSpecProblem(spec) !== null) return refuse('spec_invalid')
    return { go: true, spec: spec as DriveFolderSpec }
  })()
}

/** The note the server writes on each new row: the agent-given name, the approval and the date. */
function noteFor(name: string, approvalId: string): string {
  const date = new Date().toISOString().slice(0, 10)
  return `${name ? `"${name}" ` : ''}(Gromzo-jóváhagyás ${approvalId}, ${date})`
}

/** Adds the spec's rows, all or none. Returns null when written, else the reason nothing was written. */
function applySpec(spec: DriveFolderAllowSpec, approvalId: string): string | null {
  if (spec.list === 'target') {
    const list = readFolderList()
    if (!list.ok) return `list_unreadable:${list.why}`
    const listed = spec.folders.filter((f) => list.rows.some((r) => r.id === f.id))
    if (listed.length) return `already_listed:${listed.map((f) => f.id).join(',')}`
    writeList(allowedFoldersPath(), 'folders', [...list.rows, ...spec.folders.map((f) => ({ id: f.id, note: noteFor(f.name, approvalId) }))])
    return null
  }
  // a local folder is checked again now: it may have been removed, replaced by a link or banned since the filing
  if (spec.list === 'secret') {
    for (const f of spec.folders) {
      const checked = secretFolderProblem(f.path)
      if ('problem' in checked) return `secret_invalid:${checked.problem}`
      if (checked.resolved !== f.path) return 'secret_moved'
    }
    const list = readSecretList()
    if (!list.ok) return `list_unreadable:${list.why}`
    writeList(secretFoldersPath(), 'folders', [...list.rows, ...spec.folders.map((f) => ({ path: f.path, note: noteFor(f.name, approvalId) }))])
    return null
  }
  const checked = sourceFolderProblem(spec.path)
  if ('problem' in checked) return `source_invalid:${checked.problem}`
  if (checked.resolved !== spec.path) return 'source_moved'
  const list = readSourceList()
  if (!list.ok) return `list_unreadable:${list.why}`
  if (list.rows.some((r) => r.path === spec.path)) return 'already_listed'
  writeList(uploadSourcesPath(), 'sources', [...list.rows, { path: spec.path, note: noteFor(spec.name, approvalId) }])
  return null
}

/** The drive_folder_allow consumer: called after an approved decision of this category committed. */
export function consumeDriveFolderAllow(approval: Approval): void {
  if (approval.category !== DRIVE_FOLDER_ALLOW_CATEGORY || approval.status !== 'approved') return
  const step = consumeDriveFolderAllowStep(approval.id)
  if (!step.go) {
    if (!step.reason.startsWith('consume_refused:already_consumed')) {
      alertMain(`A drive_folder_allow jóváhagyott kérése (${approval.id}) nem futott le: ${step.reason}. A lista nem változott; ha még kell, a kérést újra be kell adni.`)
    }
    return
  }
  const spec = step.spec
  try {
    setStoreWriteActor(`approval:${approval.id}:${approval.resolved_by ?? ''}`)
    const why = 'op' in spec ? applyRemoval(spec) : applySpec(spec, approval.id)
    if (why) {
      setOutcome(approval.id, `refused:${why}`)
      alertMain(`A drive_folder_allow jóváhagyott kérése (${approval.id}) nem íródott be: ${why}. A lista nem változott.`)
      return
    }
  } catch (err) {
    setOutcome(approval.id, `failed:exception:${err instanceof Error ? err.message : String(err)}`)
    alertMain(`A drive_folder_allow jóváhagyott kérése (${approval.id}) hibával megállt: ${err instanceof Error ? err.message : String(err)}. Nézd meg a listát, változott-e.`)
    return
  } finally {
    clearStoreWriteActor()
  }
  setOutcome(approval.id, 'applied')
  logger.info({ approvalId: approval.id, list: spec.list, remove: 'op' in spec, count: rowCount(spec) }, 'drive_folder_allow applied from an approved request')
  if ('op' in spec) {
    alertMain(`[drive_folder_allow alkalmazva] id:${approval.id} A gazda Gromzóban jóváhagyta, a szerver ${spec.rows.length} mappát levett a store/${spec.list === 'target' ? 'drive-allowed-folders.json' : 'drive-upload-sources.json'} listáról.`)
    return
  }
  alertMain(spec.list === 'target'
    ? `[drive_folder_allow alkalmazva] id:${approval.id} A gazda Gromzóban jóváhagyta, a szerver ${spec.folders.length} mappát vett fel a store/drive-allowed-folders.json listára.`
    : spec.list === 'secret' ? `[drive_folder_allow alkalmazva] id:${approval.id} A gazda Gromzóban jóváhagyta, a szerver ${spec.folders.length} titok-mappát vett fel a store/upload-secret-folders.json listára.`
    : `[drive_folder_allow alkalmazva] id:${approval.id} A gazda Gromzóban jóváhagyta, a szerver egy forrásmappát vett fel a store/drive-upload-sources.json listára.`)
}

let registered = false
export function registerDriveFolderAllowConsumer(): void {
  if (registered) return
  registerApprovalConsumer(DRIVE_FOLDER_ALLOW_CATEGORY, consumeDriveFolderAllow)
  registered = true
}

export function sweepDriveFolderAllowOnStart(): { consumed: number; interrupted: number } {
  const db = getDb()
  const pending = db.prepare(`
    SELECT a.* FROM approvals a JOIN drive_folder_allow_specs s ON s.approval_id = a.id
    WHERE a.category = ? AND a.status = 'approved' AND a.consumed_at IS NULL AND s.consumed_at IS NULL AND s.outcome IS NULL
  `).all(DRIVE_FOLDER_ALLOW_CATEGORY) as Approval[]
  const interrupted = db.prepare('SELECT approval_id FROM drive_folder_allow_specs WHERE consumed_at IS NOT NULL AND outcome IS NULL').all() as Array<{ approval_id: string }>
  for (const r of interrupted) {
    setOutcome(r.approval_id, 'interrupted')
    alertMain(`A drive_folder_allow jóváhagyott kérése (${r.approval_id}) a fogyasztás után megszakadt (újraindulás). Nem futtatom újra; nézd meg a listát, és ha kell, a kérést újra be kell adni.`)
  }
  for (const a of pending) consumeDriveFolderAllow(a)
  return { consumed: pending.length, interrupted: interrupted.length }
}
