// STAMPMODE1224: the own config dir of a per-user agent (runAsUser), and the plugins dir in it. The router makes them, and
// under the usual umask their group then has no write right: writePerUserAgentFile refuses such a dir, and the agent can
// save nothing in it. Here the router gives the dir it owns the agent dir's group and 2770, when that group has full
// rights on the parent anyway. Only these two dirs, never a config dir the operator set.
import {
  closeSync, constants as fsConstants, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { logger } from '../logger.js'
import { notifyChannel } from '../notify.js'
import { groupIsShared, hasRoutersGroup } from './atomic-write.js'

const SHARED_DIR_MODE = 0o2770

/** Why a dir was left as it is; the text is the owner's. */
const LEFT = {
  'not a real dir': 'a mappa helyén nem valódi mappa áll, vagy a dashboard nem tudja megnyitni',
  'not the router\'s': 'a mappa nem a dashboard felhasználójáé, és a csoportja nem írhatja',
  'the parent is not shared': 'a felette lévő mappát a közös csoport nem írhatja, vagy az nem alkalmas rá',
  'another group': 'a mappa csoportját kézzel állították be, és az a csoport nem írhatja',
  'the agent cannot read it': 'a mappát az ügynök ma sem olvashatja, ezért a dashboard nem nyitja ki',
  'new but not empty': 'a most létrehozott mappa helyén egy nem üres mappa áll',
  'the rights could not be set': 'a jogokat nem sikerült beállítani, a mappa a régi jogával maradt',
  'the rights are half set': 'a jogokat nem sikerült beállítani, és a régi állapot sem állt vissza teljesen',
} as const
export type LeftReason = keyof typeof LEFT

/** null: the dir is usable, or was made so. */
function settle(path: string, made: boolean, name: string): LeftReason | null {
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch { return 'not a real dir' }
  try {
    const dir = fstatSync(fd)
    const parent = lstatSync(dirname(path))
    if (groupIsShared(dir, parent)) return null
    const unsetGroup = hasRoutersGroup(dir, parent)
    if (dir.uid !== process.getuid!()) return 'not the router\'s'
    if (dir.gid !== parent.gid && !unsetGroup) return 'another group'
    if (!parent.isDirectory() || (parent.mode & 0o070) !== 0o070 || (parent.mode & 0o1000) !== 0) return 'the parent is not shared'
    if (made) {
      // The agent can write the parent, so another dir of the router's may stand here by now.
      if (!isEmpty(fd, path)) return 'new but not empty'
    } else {
      // Only the write right may be new: what is in the dir may be readable by everyone who gets into it.
      const today = unsetGroup ? 0o005 : 0o050
      if ((dir.mode & today) !== today) return 'the agent cannot read it'
    }
    return share(fd, dir.gid, dir.mode & 0o7777, parent.gid, path, name)
  } finally { closeSync(fd) }
}

/** The group first, read back, then its rights, read back too: at no moment has another group the write right. */
function share(fd: number, oldGid: number, oldMode: number, gid: number, path: string, name: string): LeftReason | null {
  const quiet = oldMode & ~0o022
  try {
    if (oldGid !== gid) {
      if (quiet !== oldMode) fchmodSync(fd, quiet)
      fchownSync(fd, -1, gid)
      if (fstatSync(fd).gid !== gid) throw new Error('the dir did not get the parent\'s group')
    }
    fchmodSync(fd, SHARED_DIR_MODE)
    // The system may drop the setgid bit without an error when the router is not in the group.
    if ((fstatSync(fd).mode & 0o7777) !== SHARED_DIR_MODE) throw new Error('the dir did not get its rights')
  } catch (err) {
    logger.warn({ err, name, path }, 'per-user config dir: the rights could not be set (STAMPMODE1224)')
    try {
      fchmodSync(fd, quiet)
      if (fstatSync(fd).gid !== oldGid) fchownSync(fd, -1, oldGid)
      fchmodSync(fd, oldMode)
      const now = fstatSync(fd)
      if (now.gid === oldGid && (now.mode & 0o7777) === oldMode) return 'the rights could not be set'
    } catch { /* told below */ }
    return 'the rights are half set'
  }
  logger.info({ name, path, from: { gid: oldGid, mode: oldMode.toString(8) }, to: { gid, mode: SHARED_DIR_MODE.toString(8) } },
    'per-user config dir: shared with the agent\'s group (STAMPMODE1224)')
  return null
}

/** Asked from the opened dir. Where only the name can be listed (macOS), the name must still be the opened dir after it. */
function isEmpty(fd: number, path: string): boolean {
  try {
    if (process.platform === 'linux') return readdirSync(`/proc/self/fd/${fd}`).length === 0
    if (readdirSync(path).length !== 0) return false
    const opened = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true })
    return opened.dev === named.dev && opened.ino === named.ino
  } catch { return false }
}

/** What the owner was told, `path` -> reason: once for each reason, and again only after the dir was fine in between. */
const told = new Map<string, Set<LeftReason>>()
export function resetPerUserDirAlerts(): void { told.clear() }

/** Makes the dir if it is missing, and shares it with the agent's group where that is safe. False: it stays as it was,
 *  and the owner is told, because this agent's settings are then not refreshed. */
export function readyPerUserDir(name: string, path: string): boolean {
  mkdirSync(dirname(path), { recursive: true })
  let made = true
  // Without the group's write right, as under the usual umask: a 0002 umask would leave 775 or 2775, which settle() takes
  // for a dir that is shared already, and leaves with the wrong group or readable by everyone who gets into the parent.
  try { mkdirSync(path, { mode: 0o755 }) } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    made = false
  }
  const left = settle(path, made, name)
  if (left === null) {
    told.delete(path)
    return true
  }
  logger.warn({ name, path, reason: left }, 'per-user config dir: left as it is, the agent\'s settings are not refreshed (STAMPMODE1224)')
  const reasons = told.get(path) ?? new Set()
  if (!reasons.has(left)) {
    told.set(path, reasons.add(left))
    void notifyChannel(
      `⚠️ ${name}: ennek a külön felhasználóval futó ügynöknek a beállításai nem frissülnek. Mappa: ${path}. Ok: ${LEFT[left]}. ` +
      'Javítás: a mappa csoportja legyen a dashboard és az ügynök közös csoportja, a joga 2770, utána indítsd újra az ügynököt.',
    ).catch(() => { /* notifyChannel logs internally */ })
  }
  return false
}
