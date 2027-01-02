// DRIVELISTGZ1221: the stored spec behind a drive_folder_allow approval. The owner approves on the Gromzo app only, and
// the server then adds to one of the two lists the Drive gate reads (scripts/hooks/calendar-invite-gate.py):
//   - target: 1..12 Drive folder IDs for store/drive-allowed-folders.json, where a new file goes without asking;
//   - source: one local folder for store/drive-upload-sources.json, from which a PDF may be uploaded into a listed
//     folder without asking (the owner's GO, Marveen 48754; the gate's rule: Dani 48847).
// or to the list the upload gate reads (scripts/hooks/db-write-gate.mjs localSecretDirs, GSECRETLOCALLIST1220):
//   - secret: 1..12 local folders for store/upload-secret-folders.json, from which no upload or attachment may go.
// One request is one list, never two (Samu 48842). The names come from the agent: nothing checks them,
// nor whether a folder is shared (the gate has no Drive client, Dani 48747), and the card says so.
// A request with "op": "remove" takes rows off the target or the source list (DRIVELISTLEVETEL1224), never off the
// secret one: there a removal would loosen (Samu 115040).
// This file holds what the Gromzo post, the filing and the consumer all need; the filing, the consumer and the sweep
// are in drive-folder-allow-approval.ts.
import { createHash } from 'node:crypto'
import { getDb, type Approval } from '../db.js'
import { DRIVE_FOLDER_ID_RX } from '../config-registry.js'
import { isRequesterName } from './permission-change-spec.js'
import { driveFolderUrl } from './setting-change-spec.js'
import { safeFileName } from './skill-quarantine.js'

export const DRIVE_FOLDER_ALLOW_CATEGORY = 'drive_folder_allow'
/** The owner adds a year's month folders in one round (Samu 48842 1). */
export const TARGET_IDS_MAX = 12
/** An agent-given name, at most this many characters (it is shown, never trusted). */
export const NAME_MAX = 100

export interface TargetFolder { id: string; name: string }
export interface SecretFolder { path: string; name: string }
export type DriveFolderAllowSpec =
  | { list: 'target'; folders: TargetFolder[]; requested_by: string }
  | { list: 'source'; path: string; name: string; requested_by: string }
  | { list: 'secret'; folders: SecretFolder[]; requested_by: string }
/** Rows taken off one list. key: the folder ID (target) or the path (source), as the list holds it; name: the one on the
 *  list, not the requester's. list_sha256: the list file's bytes at the filing; another file at approval is refused. */
export interface DriveFolderRemoveSpec { op: 'remove'; list: 'target' | 'source'; rows: Array<{ key: string; name: string }>; list_sha256: string; requested_by: string }
export type DriveFolderSpec = DriveFolderAllowSpec | DriveFolderRemoveSpec

const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex')
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const keysAre = (o: Record<string, unknown>, keys: string[]): boolean => Object.keys(o).sort().join(',') === [...keys].sort().join(',')
const nameOk = (v: unknown): v is string => typeof v === 'string' && [...v].length <= NAME_MAX
const pathOk = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/') && v.length <= 1024 && !/[\0\n\r]/.test(v)

function removeSpecProblem(spec: Record<string, unknown>): string | null {
  if (!keysAre(spec, ['op', 'list', 'rows', 'list_sha256', 'requested_by'])) return 'a removal has exactly op, list, rows, list_sha256 and requested_by'
  if (spec.op !== 'remove') return 'op must be remove'
  if (spec.list !== 'target' && spec.list !== 'source') return 'only the target and the source list have a removal'
  if (typeof spec.list_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(spec.list_sha256)) return 'list_sha256 must be a sha256'
  const r = spec.rows
  if (!Array.isArray(r) || r.length < 1 || r.length > TARGET_IDS_MAX) return `rows must hold 1 to ${TARGET_IDS_MAX} rows`
  for (let i = 0; i < r.length; i++) {
    const e = r[i]
    if (!isObj(e) || !keysAre(e, ['key', 'name'])) return 'each row has exactly key and name'
    if (spec.list === 'target' ? typeof e.key !== 'string' || !DRIVE_FOLDER_ID_RX.test(e.key) : !pathOk(e.key)) return 'each key must be a folder ID (target) or an absolute path (source)'
    if (!nameOk(e.name)) return `each name must be a string of at most ${NAME_MAX} characters`
    if (i > 0 && !((r[i - 1] as { key: string }).key < (e.key as string))) return 'rows must be sorted by key, each key once'
  }
  return null
}

/** The first problem of a spec's CONTENT, or null. The consumer checks this after the hash too. A target spec keeps its
 *  folders sorted by id, each id once, so the hash binds the sorted, repeat-free list (Samu 48842 1). */
export function driveFolderAllowSpecProblem(spec: unknown): string | null {
  if (!isObj(spec)) return 'spec must be an object'
  if (!isRequesterName(spec.requested_by)) return 'requested_by must be an agent name'
  if ('op' in spec) return removeSpecProblem(spec)
  if (spec.list === 'target') {
    if (!keysAre(spec, ['list', 'folders', 'requested_by'])) return 'a target spec has exactly list, folders and requested_by'
    const f = spec.folders
    if (!Array.isArray(f) || f.length < 1 || f.length > TARGET_IDS_MAX) return `folders must hold 1 to ${TARGET_IDS_MAX} folders`
    for (let i = 0; i < f.length; i++) {
      const e = f[i]
      if (!isObj(e) || !keysAre(e, ['id', 'name'])) return 'each folder has exactly id and name'
      if (typeof e.id !== 'string' || !DRIVE_FOLDER_ID_RX.test(e.id)) return 'each id must be a Google Drive folder ID'
      if (!nameOk(e.name)) return `each name must be a string of at most ${NAME_MAX} characters`
      if (i > 0 && !((f[i - 1] as TargetFolder).id < e.id)) return 'folders must be sorted by id, each id once'
    }
    return null
  }
  if (spec.list === 'source') {
    if (!keysAre(spec, ['list', 'path', 'name', 'requested_by'])) return 'a source spec has exactly list, path, name and requested_by'
    if (!pathOk(spec.path)) return 'path must be an absolute path'
    if (!nameOk(spec.name)) return `name must be a string of at most ${NAME_MAX} characters`
    return null
  }
  if (spec.list === 'secret') {
    if (!keysAre(spec, ['list', 'folders', 'requested_by'])) return 'a secret spec has exactly list, folders and requested_by'
    const f = spec.folders
    if (!Array.isArray(f) || f.length < 1 || f.length > TARGET_IDS_MAX) return `folders must hold 1 to ${TARGET_IDS_MAX} folders`
    for (let i = 0; i < f.length; i++) {
      const e = f[i]
      if (!isObj(e) || !keysAre(e, ['path', 'name'])) return 'each folder has exactly path and name'
      if (!pathOk(e.path)) return 'each path must be an absolute path'
      if (!nameOk(e.name)) return `each name must be a string of at most ${NAME_MAX} characters`
      if (i > 0 && !((f[i - 1] as SecretFolder).path < e.path)) return 'folders must be sorted by path, each path once'
    }
    return null
  }
  return 'list must be target, source or secret'
}

/** A quote, a backslash, or a character that reads as a quote on the phone (Dani 6441244345): every Quotation_Mark
 *  character, and the double-prime look-alikes (Dani 6441593125). */
const QUOTE_LIKE_RE = /["\\\p{Quotation_Mark}\u2033\u2036\u02BA\u02DD\u3003\u05F4]/gu

/** An agent-given text on the card: in quotes, every control, separator, bidi or invisible character as <U+XXXX>. A quote,
 *  a backslash or a quote look-alike inside it is <U+XXXX> too, so it cannot close the quote and add words that read as
 *  the server's (Samu 6440966332, Dani 6441244345). */
function quoted(v: string): string {
  return `"${safeFileName(v.replace(QUOTE_LIKE_RE, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`))}"`
}

/** The title of a removal's Gromzo card; an addition keeps the category's own title. */
export function driveFolderRemoveTitle(spec: DriveFolderSpec | null, lang: 'hu' | 'en'): string | null {
  return spec && 'op' in spec ? (lang === 'hu' ? 'Mappa levétele a Drive-listáról' : 'Take a folder off a Drive list') : null
}

/** A removal's lines. The exceptions are the gate's own (calendar-invite-gate.py): the work folder counts as a listed
 *  target, a listed subfolder is a source of its own, INTERNAL_APPROVALS=log or DRIVE_WORK_WITHOUT_ASKING=on or
 *  subfolders lets a local file into an allowed folder, and subfolders also lets one into a folder inside an allowed one. */
function removeLines(spec: DriveFolderRemoveSpec, hu: boolean): string[] {
  const target = spec.list === 'target'
  const n = spec.rows.length
  return [
    target
      ? (hu ? `Drive-mappák levétele az engedett listáról (${n} mappa)` : `Take Drive folders off the allowed list (${n} folders)`)
      : (hu ? `Helyi forrásmappa levétele a listáról (${n} mappa)` : `Take a local source folder off the list (${n} folders)`),
    hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`,
    ...spec.rows.map((r, i) => `${i + 1}. ${target ? driveFolderUrl(r.key) : quoted(r.key)}${r.name ? ` ${hu ? 'a listán így szerepel:' : 'on the list as'} ${quoted(r.name)}` : ''}`),
    ...(target
      ? [
          hu
            ? 'A név a listáról való, a felvételkor sem ellenőrizte senki. Ha nem vagy biztos benne, nyisd meg a mappát a címén.'
            : 'The name is the one on the list; nobody checked it when it was added either. If you are not sure, open the folder at its address.',
          hu
            ? 'Ha jóváhagyod: az ügynökök ezután ide csak a te jóváhagyásoddal tehetnek új fájlt. A mappában lévő fájlok és a megosztásuk nem változnak.'
            : 'If you approve: from then on agents may put a new file here only with your approval. The files already in the folder and their sharing do not change.',
          hu
            ? 'Kivétel a beállított munkamappád (OWNER_DRIVE_FOLDER): oda a lista nélkül is kérdés nélkül mehet új fájl. Ha a Drive-munkát az almappákra is engedted (DRIVE_WORK_WITHOUT_ASKING: subfolders), kivétel az a mappa is, amelyik egy engedett mappa vagy a munkamappád alatt van.'
            : 'The exception is your work folder (OWNER_DRIVE_FOLDER): a new file goes there without asking even off the list. With DRIVE_WORK_WITHOUT_ASKING set to subfolders, so is a folder that is inside an allowed folder or your work folder.',
        ]
      : [
          hu
            ? 'Ha jóváhagyod: ebből a mappából ezután a PDF is csak a te jóváhagyásoddal tölthető fel a Drive-ra. A mappában lévő fájlok nem változnak.'
            : 'If you approve: from then on a PDF from this folder goes up to Drive only with your approval too. The files in the folder do not change.',
          hu
            ? 'Kivétel: a külön is listán álló almappája, és ha a Drive-munkát (DRIVE_WORK_WITHOUT_ASKING: on vagy subfolders) vagy a belső lépéseket (INTERNAL_APPROVALS: log) gomb nélkülire állítottad, mert akkor az engedett Drive-mappákba innen is mehet fájl kérdés nélkül.'
            : 'The exceptions: a subfolder that is on the list by itself, and DRIVE_WORK_WITHOUT_ASKING set to on or subfolders or INTERNAL_APPROVALS set to log, because then a file from here too may go into the allowed Drive folders without asking.',
        ]),
  ]
}

/** The owner's text. */
export function renderDriveFolderAllow(spec: DriveFolderSpec, hash: string, lang: 'hu' | 'en'): string {
  const hu = lang === 'hu'
  const lines: string[] = []
  if ('op' in spec) {
    lines.push(...removeLines(spec, hu))
  } else if (spec.list === 'target') {
    lines.push(hu
      ? `Drive-mappák felvétele az engedett listára (${spec.folders.length} mappa)`
      : `Add Drive folders to the allowed list (${spec.folders.length} folders)`)
    lines.push(hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`)
    spec.folders.forEach((f, i) => {
      lines.push(`${i + 1}. ${f.id}${f.name ? ` ${hu ? 'az ügynök szerint' : 'named by the agent'} ${quoted(f.name)}` : ''}`)
    })
    lines.push(hu
      ? 'A neveket és azt, hogy a mappa meg van-e osztva, senki nem ellenőrizte: a kapu csak az azonosítót látja.'
      : 'Nobody checked the names, nor whether a folder is shared: the gate sees only the ID.')
    lines.push(hu
      ? 'Ha jóváhagyod: az ügynökök ezekbe a mappákba új fájlt kérdés nélkül tehetnek, és aki egy mappát látja, ezeket a fájlokat is látja. Ha a Drive-munkát gomb nélkülire állítottad (DRIVE_WORK_WITHOUT_ASKING: on vagy subfolders), a gépről feltöltött és a Drive-odon már meglévő fájlokat is; subfolders mellett mindez a mappák almappáira is áll. Ha egy mappát később megosztasz, a felvett forrásmappa minden PDF-je kérdés nélkül azokhoz is eljut.'
      : 'If you approve: agents may put a new file into these folders without asking, and anyone who can see a folder sees these files too. With DRIVE_WORK_WITHOUT_ASKING set to on or subfolders, this covers files uploaded from the machine and files already on your Drive as well; with subfolders, all of it holds for the subfolders of these folders too. If you share a folder later, every PDF of a listed source folder reaches those people too, without asking.')
  } else if (spec.list === 'secret') {
    lines.push(hu
      ? `Titok-mappák felvétele a feltöltés tiltólistájára (${spec.folders.length} mappa)`
      : `Add secret folders to the upload ban list (${spec.folders.length} folders)`)
    lines.push(hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`)
    spec.folders.forEach((f, i) => {
      lines.push(`${i + 1}. ${quoted(f.path)}${f.name ? ` ${hu ? 'az ügynök szerint' : 'named by the agent'} ${quoted(f.name)}` : ''}`)
    })
    lines.push(hu
      ? 'Ha jóváhagyod: az ügynökök feltöltő és csatoló eszközei ezekből a mappákból semmit nem küldhetnek ki, és ezt jóváhagyás sem oldja fel. A felvétel csak szigorít, más tiltást nem gyengít. A listáról levenni ügynök nem tud.'
      : 'If you approve: the agents\' upload and attachment tools can send nothing out of these folders, and no approval releases that. It only tightens: no other ban gets weaker. No agent can take a folder off the list.')
  } else {
    lines.push(hu
      ? 'Helyi forrásmappa felvétele: innen PDF kérdés nélkül tölthető fel az engedett Drive-mappákba'
      : 'Add a local source folder: a PDF from here may be uploaded into the allowed Drive folders without asking')
    lines.push(hu
      ? `Kérte: ${spec.requested_by} (nem ellenőrzött: a kérő nevét semmi nem igazolja).`
      : `Requested by: ${spec.requested_by} (not verified: nothing confirms the requester).`)
    lines.push(`${hu ? 'Mappa' : 'Folder'}: ${quoted(spec.path)}`)
    if (spec.name) lines.push(`${hu ? 'Az ügynök szerint' : 'Named by the agent'}: ${quoted(spec.name)}`)
    lines.push(hu
      ? 'Ha jóváhagyod: ebből a mappából csak PDF, csak az engedett Drive-mappákba megy fel kérdés nélkül; minden más feltöltés és a titkos fájlok tilalma változatlan. Aki ebbe a mappába ír, azt is feltöltheti. Ha egy engedett mappát később megosztasz, ennek a mappának minden PDF-je kérdés nélkül azokhoz is eljut.'
      : 'If you approve: from this folder only a PDF, and only into the allowed Drive folders, goes up without asking; every other upload and the ban on secret files stay as they are. Whoever writes into this folder can have that uploaded too. If you share an allowed folder later, every PDF of this folder reaches those people too, without asking.')
  }
  lines.push(`${hu ? 'Ellenőrző kód' : 'Check code'}: ${hash.slice(0, 8)}`)
  return lines.join('\n')
}

/** The stored spec of a drive_folder_allow approval, only while it still hashes to the approval's content hash and its
 *  content passes driveFolderAllowSpecProblem. */
export function verifiedDriveFolderAllow(approval: Approval): DriveFolderSpec | null {
  if (approval.category !== DRIVE_FOLDER_ALLOW_CATEGORY || !approval.content_hash) return null
  const row = getDb().prepare('SELECT spec_json FROM drive_folder_allow_specs WHERE approval_id = ?').get(approval.id) as { spec_json: string } | undefined
  if (!row || sha256(row.spec_json) !== approval.content_hash) return null
  let spec: unknown
  try { spec = JSON.parse(row.spec_json) } catch { return null }
  return driveFolderAllowSpecProblem(spec) === null ? spec as DriveFolderSpec : null
}

/** The Gromzo card's text: rendered again from the verified stored spec, never from the approval row's description. */
export function driveFolderAllowCardText(approval: Approval, lang: 'hu' | 'en'): string | null {
  const spec = verifiedDriveFolderAllow(approval)
  return spec && approval.content_hash ? renderDriveFolderAllow(spec, approval.content_hash, lang) : null
}
