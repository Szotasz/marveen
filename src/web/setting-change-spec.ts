// GSETTINGGROMZO1220: the stored spec behind a setting_change approval: one setting (today only OWNER_DRIVE_FOLDER, the
// owner's work folder) set to a new value or cleared, which the owner approves on the Gromzo app only and the server
// then writes. This file holds what the Gromzo post, the filing and the consumer all need (the content check, the
// owner's text, the verified read of the stored spec); the filing, the consumer and the sweep are in
// setting-change-approval.ts.
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'
import { DRIVE_FOLDER_ID_RX } from '../config-registry.js'
import { isRequesterName } from './permission-change-spec.js'

export const SETTING_CHANGE_CATEGORY = 'setting_change'
/** The one key a setting_change may change. A second key comes with its own table of texts, not before. */
export const SETTING_CHANGE_KEY = 'OWNER_DRIVE_FOLDER'

/** from: the effective value at filing ('' when unset); to: the new value, '' to clear the setting. */
export interface SettingChangeSpec { key: string; from: string; to: string; requested_by: string }

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const SPEC_FIELDS = ['from', 'key', 'requested_by', 'to']

export const driveFolderUrl = (id: string): string => `https://drive.google.com/drive/folders/${id}`

/** The first problem of a spec's CONTENT as an error text; null when it may be filed or applied (Samu F1: the consumer
 *  checks this after the hash too, so a stored row with a valid hash still changes only the one key to a folder ID). */
export function settingChangeSpecProblem(spec: unknown): string | null {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return 'spec must be an object'
  const s = spec as Record<string, unknown>
  if (Object.keys(s).sort().join(',') !== SPEC_FIELDS.join(',')) return 'spec must have exactly key, from, to and requested_by'
  if (s.key !== SETTING_CHANGE_KEY) return `key must be ${SETTING_CHANGE_KEY}`
  if (typeof s.to !== 'string' || (s.to !== '' && !DRIVE_FOLDER_ID_RX.test(s.to))) return 'to must be empty (clear) or a Google Drive folder ID'
  if (typeof s.from !== 'string') return 'from must be a string'
  if (s.from === s.to) return 'to must differ from from'
  if (!isRequesterName(s.requested_by)) return 'requested_by must be an agent name'
  return null
}

/** A folder value on the card: the ID and its link, or a plain word when there is none. A value that is not a folder
 *  ID (one saved before the registry checked the shape) is named, never printed: the gate ignores it anyway. */
function folderLines(label: string, id: string, hu: boolean): string[] {
  if (id === '') return [`${label}: ${hu ? 'nincs beállítva' : 'not set'}`]
  if (!DRIVE_FOLDER_ID_RX.test(id)) return [`${label}: ${hu ? 'nem mappa-azonosító alakú érték (a kapu figyelmen kívül hagyja)' : 'a value that is not a folder ID (the gate ignores it)'}`]
  return [`${label}: ${id}`, `${hu ? 'Megnyitás' : 'Open'}: ${driveFolderUrl(id)}`]
}

/** The owner's text. The requester is self-declared on the shared token, and the card says so. */
export function renderSettingChange(spec: SettingChangeSpec, hash: string, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  const clear = spec.to === ''
  return [
    clear
      ? (hu ? `A munkamappa-beállítás törlése (Google Drive, ${spec.key})` : `Clear the work folder setting (Google Drive, ${spec.key})`)
      : (hu ? `Új munkamappa beállítása (Google Drive, ${spec.key})` : `Set a new work folder (Google Drive, ${spec.key})`),
    hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
    ...(clear ? [] : folderLines(hu ? 'Új mappa' : 'New folder', spec.to, hu)),
    ...folderLines(hu ? 'Mostani mappa' : 'Current folder', spec.from, hu),
    clear
      ? (hu
          ? 'Ha jóváhagyod: a mostani mappába is csak külön jóváhagyással kerül új fájl, és az új és az újrainduló ügynökök nem kapnak munkamappát.'
          : 'If you approve: a new file goes into the current folder only with a separate approval too, and new and restarting agents get no work folder.')
      : (hu
          ? 'Ha jóváhagyod: az ügynökök ebbe a mappába külön kérdés nélkül hozhatnak létre új fájlt, és aki a mappát látja, ezeket a fájlokat is látni fogja. Az új és az újrainduló ügynökök ezt a mappát kapják meg az eredményeik helyéül.'
          : 'If you approve: agents may create new files in this folder without asking again, and anyone who can see the folder will see these files too. New and restarting agents get this folder as the place for their results.'),
    `${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`,
  ].join('\n')
}

/** The stored spec of a setting_change approval, only while it still hashes to the approval's content hash and its
 *  content passes settingChangeSpecProblem. */
export function verifiedSettingChange(approval: Approval): SettingChangeSpec | null {
  if (approval.category !== SETTING_CHANGE_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM setting_change_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || sha256(row.spec_json) !== approval.content_hash) return null
  let spec: unknown
  try { spec = JSON.parse(row.spec_json) } catch { return null }
  return settingChangeSpecProblem(spec) === null ? spec as SettingChangeSpec : null
}
