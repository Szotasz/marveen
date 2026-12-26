// PERUSERMCPREAD1224: the one reader and writer of an agent's .mcp.json. The path tells whose file it is, so no caller has
// to know how the agent runs. In the folder of a guarded agent nothing is trusted: no link is followed, and what does not
// fit is refused. Guarded are the agents that something keeps apart from the dashboard: a per-user agent (runAsUser), which
// also has to be able to read the file, so its group gets that right; and a Codex agent in its box, which runs as the
// dashboard's own user, so its file stays 0600. For every other file it does what it did before: 0600, owned by the
// dashboard's user.
import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AGENTS_BASE_DIR, readAgentRunAsUser, readJsonObjectForWrite, readsPlainFilesOnly } from './agent-config.js'
import { groupIsShared, readAgentConfigFile, tightenMcpJsonMode, writeFileOwnedBy, writeMcpJsonFile, writeOwnFileRechecked, writePerUserAgentFile } from './atomic-write.js'

/** The group may read, never write: the dashboard writes the file, the agent only reads it. */
const GROUP_READ_MODE = 0o640
const ID_PROGRAM = '/usr/bin/id'

/** `path` is the normalized one: every check and every write uses it, never the path as it was given.
 *  `user`: the agent's own OS user; null for a boxed agent, which has none. */
interface GuardedFile { agent: string; user: string | null; path: string }
type Ids = { uid: number; gid: number }

function fileOfGuardedAgent(base: string, full: string): GuardedFile | null {
  const inside = relative(base, full)
  if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) return null
  const [agent, ...rest] = inside.split(sep)
  if (rest.length === 0) return null
  const user = readAgentRunAsUser(agent)
  return user === null && !readsPlainFilesOnly(agent) ? null : { agent, user, path: join(AGENTS_BASE_DIR, inside) }
}

/** Whose guarded agent's folder the file is in; null for every other file (another agent's, the project's, the owner's).
 *  A path that leads there through a link from outside (an external project's) counts too. */
function guardedFile(path: string): GuardedFile | null {
  const full = resolve(path)
  const named = fileOfGuardedAgent(AGENTS_BASE_DIR, full)
  if (named) return named
  let real: string, base: string
  try {
    real = join(realpathSync.native(dirname(path)), basename(full))
    base = realpathSync.native(AGENTS_BASE_DIR)
  } catch { return null }
  return fileOfGuardedAgent(base, real)
}

export function isGuardedAgentFile(path: string): boolean {
  return guardedFile(path) !== null
}

function refuse(file: GuardedFile, why: string): never {
  throw new Error(`${file.path} of agent ${file.agent} was left as it is: ${why}`)
}

/** The numeric ids of an OS user; null when the name does not resolve, and for uid 0. */
function osUserIds(user: string): Ids | null {
  const ask = (flag: string): number | null => {
    try {
      const said = execFileSync(ID_PROGRAM, [flag, '--', user], { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      return /^\d+$/.test(said) ? Number(said) : null
    } catch { return null }
  }
  const uid = ask('-u'), gid = ask('-g')
  return uid === null || uid === 0 || gid === null ? null : { uid, gid }
}

const isRoot = (): boolean => process.getuid?.() === 0
/** A boxed agent cannot give a file to another user, so there the owner says nothing. */
const ownerFits = (ids: Ids | null, st: Stats): boolean => ids === null || st.uid === ids.uid || st.uid === process.getuid?.()

/** Throws unless every folder from the agent's own down to the file is a real one, and what stands at the path is nothing
 *  or a plain file (`old`), for a per-user agent one of its own or of the dashboard. `ids`: null for a boxed agent. */
function checkPlace(file: GuardedFile): { ids: Ids | null; old: Stats | undefined } {
  const ids = file.user === null ? null : osUserIds(file.user)
  if (file.user !== null && ids === null) refuse(file, `its OS user ${file.user} is not known here`)
  let folder = join(AGENTS_BASE_DIR, file.agent)
  for (const part of ['', ...relative(folder, dirname(file.path)).split(sep).filter(Boolean)]) {
    folder = join(folder, part)
    if (!lstatSync(folder).isDirectory()) refuse(file, `${folder} is not a real folder`)
  }
  const old = lstatSync(file.path, { throwIfNoEntry: false })
  if (old) {
    if (!old.isFile() || old.nlink !== 1) refuse(file, 'a link or something else than a plain file stands there')
    if (!ownerFits(ids, old)) refuse(file, 'the file there belongs to another user')
  }
  return { ids, old }
}

/** Whether the folder's group is the way for the agent to read a file in it: the group of the agent's own folder, shared
 *  with the agent (groupIsShared, which writePerUserAgentFile asks too). Whoever has its rights can replace the file
 *  anyway, so reading gives them nothing new; in a sticky folder they cannot, so there the group gets nothing. */
function groupMayRead(file: GuardedFile): boolean {
  const folder = dirname(file.path)
  const dir = lstatSync(folder)
  const own = lstatSync(join(AGENTS_BASE_DIR, file.agent))
  return dir.isDirectory() && dir.gid === own.gid && (dir.mode & 0o1000) === 0
    && groupIsShared(own, lstatSync(AGENTS_BASE_DIR)) && groupIsShared(dir, lstatSync(dirname(folder)))
}

/** Everything a write needs, asked before it: throws when the file would have to stay as it is. */
function checkWrite(file: GuardedFile): Ids | null {
  const { ids } = checkPlace(file)
  if (ids !== null && !isRoot() && !groupMayRead(file)) {
    refuse(file, 'its folder is sticky, or it is not shared with the agent\'s group')
  }
  return ids
}

/** For a caller that saves other things in the same request: throws when writeAgentMcpFile would refuse. */
export function checkAgentMcpWrite(path: string): void {
  const file = guardedFile(path)
  if (file !== null) checkWrite(file)
}

/** The text of the file, and never another one's: a folder on the way may be swapped for a link between the caller's check
 *  and the open, and back again. So the place is checked after the open, and what was opened has to be what stands there. */
function readChecked(file: GuardedFile): string {
  return readAgentConfigFile(file.path, true, (opened) => {
    const { old, ids } = checkPlace(file)
    if (old?.dev !== opened.dev || old.ino !== opened.ino) refuse(file, 'another file was opened than the one that stands there')
    if (!ownerFits(ids, opened)) refuse(file, 'the opened file belongs to another user')
  })
}

/** The read half of a read-modify-write. Absent -> {}; throws when the file cannot be used, and then nothing is written. */
export function readAgentMcpFile(path: string): Record<string, unknown> {
  const file = guardedFile(path)
  if (file === null) return readJsonObjectForWrite(path)
  checkPlace(file)
  return readJsonObjectForWrite(file.path, () => readChecked(file))
}

/** Throws, and leaves the old file as it is, when the place does not fit or the agent could not read the new one. */
export function writeAgentMcpFile(path: string, data: string): void {
  const file = guardedFile(path)
  if (file === null) return writeMcpJsonFile(path, data)
  const ids = checkWrite(file)
  const recheck = (): void => { checkPlace(file) }
  if (ids === null) return writeOwnFileRechecked(file.path, data, recheck)
  if (isRoot()) return writeFileOwnedBy(file.path, data, ids, recheck)
  writePerUserAgentFile(file.path, data, dirname(file.path), GROUP_READ_MODE)
}

/** At a start: takes the rights nobody needs off the file. A per-user agent's file that the dashboard owns is written
 *  again instead, because until now it stayed closed to the agent. Returns whether the file changed; throws only for a
 *  guarded agent's file that has to stay as it is. */
export function settleAgentMcpFile(path: string): boolean {
  const file = guardedFile(path)
  if (file === null) return tightenMcpJsonMode(path)
  if (!lstatSync(file.path, { throwIfNoEntry: false })) return false
  checkPlace(file)
  if (file.user === null) return tightenMcpJsonMode(file.path)
  const old = lstatSync(file.path)
  const group = !isRoot() && groupMayRead(file) && old.gid === lstatSync(dirname(file.path)).gid
  if (old.uid !== process.getuid?.()) return tightenMcpJsonMode(file.path, group ? 0o040 : 0)
  if (group && (old.mode & 0o777) === GROUP_READ_MODE) return false
  const text = readChecked(file)
  try {
    writeAgentMcpFile(file.path, text)
    return true
  } catch (err) {
    // Its group and world rights go in any case: keys may stand in it.
    tightenMcpJsonMode(file.path)
    throw err
  }
}
