// DRIVEALTALANOS1229, step 2: is a Drive folder inside one the owner allowed, and shared with nobody else? The Drive gate
// (scripts/hooks/calendar-invite-gate.py drive_subfolder_of) asks before it lets a file into a folder that is not on the
// list, and only while DRIVE_WORK_WITHOUT_ASKING is subfolders; on any other value nothing here reads the login.
//
// The login is the one the google-drive MCP server (@piotr-agier/google-drive-mcp) uses, read from its own files.
// It is used for two things: a fresh access token, and GET reads of a folder's place and sharing. Nothing is written
// back, a fresh token lives in memory only, and no log line or answer holds a token, a name, an address or Google's text.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DRIVE_FOLDER_ID_RX } from '../config-registry.js'
import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { readFolderList } from './drive-folder-allow-approval.js'

/** The whole question, token and every read together. The gate waits a little longer, and its hook is cut off at 10 s. */
export const DRIVE_SUBFOLDER_BUDGET_MS = 6_000
/** How many levels above the folder the allowed one may be. */
export const DRIVE_SUBFOLDER_MAX_LEVELS = 10
const MAX_PERMISSION_PAGES = 5
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const FILES_URL = 'https://www.googleapis.com/drive/v3/files'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
/** Settings that make the Drive server use another login than its token file. */
const OTHER_LOGIN_KEYS = ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_DRIVE_MCP_ACCESS_TOKEN', 'GOOGLE_DRIVE_MCP_REFRESH_TOKEN']

/** allowed: the closest allowed folder above. reason: a short code, never Google's text. */
export type DriveSubfolderAnswer = { inside: true; allowed: string; reason: 'inside' } | { inside: false; reason: string }

/** Why the answer is no, as its code. */
class No extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function readJson(path: string, code: string): Record<string, unknown> {
  let data: unknown
  try { data = JSON.parse(readFileSync(path, 'utf8')) } catch { throw new No(code) }
  if (!isObj(data)) throw new No(code)
  return data
}

interface DriveLogin { clientId: string; clientSecret: string; refreshToken: string; accessToken: string; expiresAt: number }

/** The Drive server's own login: its entry in the shared Claude config says where its files are, as the server reads them. */
function readDriveLogin(): DriveLogin {
  const servers = readJson(join(homedir(), '.claude.json'), 'no_login').mcpServers
  const entry = Object.values(isObj(servers) ? servers : {}).find((s) => isObj(s) && Array.isArray(s.args)
    && s.args.some((a) => typeof a === 'string' && a.startsWith('@piotr-agier/google-drive-mcp')))
  if (!isObj(entry)) throw new No('no_login')
  const env = isObj(entry.env) ? entry.env : {}
  const path = (key: string): string | null => (typeof env[key] === 'string' && env[key] ? env[key] : null)
  if (OTHER_LOGIN_KEYS.some((k) => path(k))) throw new No('other_login')
  const dir = join(homedir(), '.config', 'google-drive-mcp')

  const keys = readJson(path('GOOGLE_DRIVE_OAUTH_CREDENTIALS') ?? join(dir, 'gcp-oauth.keys.json'), 'no_login')
  const client = isObj(keys.installed) ? keys.installed : isObj(keys.web) ? keys.web : keys
  const store = readJson(path('GOOGLE_DRIVE_MCP_TOKEN_PATH') ?? join(dir, 'tokens.json'), 'no_login')
  const accounts = store.version === 2 && isObj(store.accounts) ? store.accounts : {}
  // the server's own choice when a call names no account
  const account = accounts[String(store.defaultAccount ?? '')] ?? Object.values(accounts)[0]
  if (!isObj(account) || typeof account.refreshToken !== 'string' || !account.refreshToken
    || typeof client.client_id !== 'string' || typeof client.client_secret !== 'string') throw new No('no_login')
  return {
    clientId: client.client_id, clientSecret: client.client_secret, refreshToken: account.refreshToken,
    accessToken: typeof account.accessToken === 'string' ? account.accessToken : '',
    expiresAt: typeof account.expiryDate === 'number' ? account.expiryDate : 0,
  }
}

/** A token this module asked for, and the login it belongs to. Never stored anywhere else. */
let fresh: { refreshToken: string; accessToken: string; expiresAt: number } | null = null

async function accessToken(signal: AbortSignal): Promise<string> {
  const login = readDriveLogin()
  const soon = Date.now() + 60_000
  if (login.accessToken && login.expiresAt > soon) return login.accessToken
  if (fresh && fresh.refreshToken === login.refreshToken && fresh.expiresAt > soon) return fresh.accessToken
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: login.clientId, client_secret: login.clientSecret, refresh_token: login.refreshToken }).toString(),
    redirect: 'error',
    signal,
  })
  if (res.status !== 200) throw new No(`login_${res.status}`)
  const data: unknown = await res.json()
  if (!isObj(data) || typeof data.access_token !== 'string' || typeof data.expires_in !== 'number') throw new No('login_answer')
  fresh = { refreshToken: login.refreshToken, accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 }
  return fresh.accessToken
}

async function driveGet(path: string, params: Record<string, string>, token: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(`${FILES_URL}/${path}?${new URLSearchParams({ supportsAllDrives: 'true', ...params })}`, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal,
  })
  if (res.status !== 200) throw new No(`google_${res.status}`)
  const data: unknown = await res.json()
  if (!isObj(data)) throw new No('google_answer')
  return data
}

/** The parents of a plain folder in the owner's own Drive; anything else is a no. */
async function folderParents(id: string, token: string, signal: AbortSignal): Promise<string[]> {
  const f = await driveGet(id, { fields: 'id,mimeType,trashed,parents,driveId' }, token, signal)
  if (f.id !== id || typeof f.trashed !== 'boolean') throw new No('google_answer')
  if (f.mimeType !== FOLDER_MIME) throw new No('not_a_folder')
  if (f.trashed) throw new No('trashed')
  if (f.driveId !== undefined) throw new No('shared_drive')
  if (f.parents === undefined) return []
  if (!Array.isArray(f.parents) || !f.parents.every((p) => typeof p === 'string' && DRIVE_FOLDER_ID_RX.test(p))) throw new No('google_answer')
  return f.parents as string[]
}

/** Every grant on a folder, one line each: kind, grantee (Google's ID of it, never an address), role, and what else
 *  changes who gets in. Every page is read, or the answer is no. */
async function folderGrants(id: string, token: string, signal: AbortSignal): Promise<Set<string>> {
  const grants = new Set<string>()
  let pageToken = ''
  for (let page = 0; page < MAX_PERMISSION_PAGES; page++) {
    const r = await driveGet(`${id}/permissions`, {
      pageSize: '100', fields: 'nextPageToken,permissions(id,type,role,view,allowFileDiscovery,expirationTime)', ...(pageToken ? { pageToken } : {}),
    }, token, signal)
    if (!Array.isArray(r.permissions)) throw new No('grants_unreadable')
    for (const p of r.permissions as unknown[]) {
      if (!isObj(p) || !p.id || !p.type || !p.role) throw new No('grants_unreadable')
      grants.add(JSON.stringify([p.type, p.id, p.role, p.view ?? null, p.allowFileDiscovery ?? null, p.expirationTime ?? null]))
    }
    if (r.nextPageToken === undefined) {
      if (grants.size === 0) throw new No('grants_unreadable') // the owner's own grant is always there
      return grants
    }
    if (typeof r.nextPageToken !== 'string' || !r.nextPageToken) throw new No('grants_unreadable')
    pageToken = r.nextPageToken
  }
  throw new No('too_many_grants')
}

/** The folders the gate lets a file into by themselves: the list and the work folder. A list that cannot be read is empty. */
function allowedFolders(): Set<string> {
  const list = readFolderList()
  const work = String(getEffectiveSettingValue('OWNER_DRIVE_FOLDER')).trim()
  return new Set([...(list.ok ? list.rows.map((r) => r.id) : []), ...(DRIVE_FOLDER_ID_RX.test(work) ? [work] : [])])
}

async function findAllowedAbove(folderId: string, signal: AbortSignal): Promise<string> {
  const allowed = allowedFolders()
  if (allowed.size === 0) throw new No('nothing_allowed')
  const token = await accessToken(signal)
  const seen = new Set([folderId])
  let at = folderId
  for (let level = 0; level < DRIVE_SUBFOLDER_MAX_LEVELS; level++) {
    const parents = await folderParents(at, token, signal)
    if (parents.length !== 1) throw new No(parents.length === 0 ? 'not_inside' : 'many_parents')
    at = parents[0]
    if (seen.has(at)) throw new No('loop')
    seen.add(at)
    if (!allowed.has(at)) continue
    await folderParents(at, token, signal) // the allowed folder itself: a plain folder, not in the trash
    const here = await folderGrants(folderId, token, signal)
    const above = await folderGrants(at, token, signal)
    // exactly the same grants, or a no: a lower role too, and a grant the subfolder lacks
    if (here.size !== above.size || [...here].some((g) => !above.has(g))) throw new No('shared_differently')
    return at
  }
  throw new No('too_deep')
}

/** Never throws: whatever goes wrong is a no, and the gate then asks the owner. */
export async function driveSubfolderAnswer(folderId: string): Promise<DriveSubfolderAnswer> {
  let answer: DriveSubfolderAnswer
  try {
    if (String(getEffectiveSettingValue('DRIVE_WORK_WITHOUT_ASKING')).trim().toLowerCase() !== 'subfolders') throw new No('off')
    answer = { inside: true, allowed: await findAllowedAbove(folderId, AbortSignal.timeout(DRIVE_SUBFOLDER_BUDGET_MS)), reason: 'inside' }
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    answer = { inside: false, reason: err instanceof No ? err.message : name === 'TimeoutError' ? 'timeout' : 'failed' }
  }
  logger.info({ folderId, reason: answer.reason }, 'drive subfolder question answered')
  return answer
}
