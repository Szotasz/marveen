import { writeFileSync, readFileSync, chmodSync, renameSync, openSync, fstatSync, lstatSync, fchownSync, fchmodSync, closeSync, rmSync, constants as fsConstants, type Stats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

// Atomic write: write to a sibling tmp file and rename over the target, so a
// crash/kill mid-write can never leave a zero-byte or half-written state file.
// Use this for anything the dashboard depends on surviving a restart
// (dashboard-token, agent CLAUDE.md / SOUL.md, telegram env + access.json).
export function atomicWriteFileSync(
  path: string,
  data: string | Buffer,
  opts: { mode?: number } = {},
): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  // Create the tmp file at the requested mode from the FIRST byte. Writing it
  // mode-less and chmod-ing afterwards leaves a short-lived tmp that already
  // holds the full (possibly credential) content at the umask default (0644)
  // in the same directory as the protected target -- a world-readable window
  // (VAULTMODE818). The chmod stays as a belt-and-suspenders: writeFileSync's
  // mode is still reduced by the umask, so for modes with bits the umask would
  // strip the explicit chmod enforces the exact value.
  try {
    writeFileSync(tmp, data, opts.mode !== undefined ? { mode: opts.mode } : undefined)
    if (opts.mode !== undefined) {
      try { chmodSync(tmp, opts.mode) } catch { /* best-effort */ }
    }
    renameSync(tmp, path)
  } catch (err) {
    // A failed write (a full disk) leaves no part of the content behind.
    try { rmSync(tmp, { force: true }) } catch { /* the write's own error counts */ }
    throw err
  }
}

// MCPJSON0600-1121: a .mcp.json can carry MCP server env (keys, tokens), so it is written owner-only (0600), and
// through the rename above, which replaces a symlink at the path instead of following it to another file.
export const MCP_JSON_MODE = 0o600
export function writeMcpJsonFile(path: string, data: string): void {
  atomicWriteFileSync(path, data, { mode: MCP_JSON_MODE })
}

/** An existing .mcp.json written before MCPJSON0600-1121 is 0644: narrow a regular file (never a symlink) to 0600.
 *  Returns whether it changed the mode; any error leaves the file as it is. */
export function tightenMcpJsonMode(path: string): boolean {
  // O_NOFOLLOW + fchmod on the opened descriptor: a path swapped for a symlink between a check and a chmod cannot
  // redirect the chmod to another file (the open itself refuses a symlink). O_NONBLOCK: opening a FIFO with no
  // writer for reading would block this synchronous call on Linux; the isFile check then rejects it.
  let fd: number | null = null
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || (st.mode & 0o077) === 0) return false
    fchmodSync(fd, MCP_JSON_MODE)
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) { try { closeSync(fd) } catch { /* already closed */ } }
  }
}

// AGENTCFGLINK1224: a file of an agent's config dir; a per-user agent's (runAsUser) only when it is that agent's own regular file.
export function readAgentConfigFile(path: string, perUser: boolean): string {
  if (!perUser) return readFileSync(path, 'utf-8')
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1) throw new Error('not the agent\'s own regular file')
    return readFileSync(fd, 'utf-8')
  } finally { closeSync(fd) }
}

/** The router's dir with the router's own group on it, while the folder above has another one: mkdir put it there. */
export function hasRoutersGroup(dir: Stats, above: Stats): boolean {
  return dir.uid === process.getuid!() && dir.gid === process.getgid!() && dir.gid !== above.gid
}

/** Whether the dir's group has full rights on it, and the agent is in that group as far as the rights show it. In the
 *  router's own group it is not when everyone else may read the dir: a 002 umask makes such a dir. Closed to everyone
 *  else, somebody set it by hand, for an agent in the router's group (STAMPMODE1224). */
export function groupIsShared(dir: Stats, above: Stats): boolean {
  if ((dir.mode & 0o070) !== 0o070) return false
  return !(hasRoutersGroup(dir, above) && (dir.mode & 0o005) === 0o005)
}

/** Whether a per-user agent can read and write this file of its config dir: its own one, or one shared with the dir's
 *  group. An earlier version left the router's files closed to it, and those with nothing to change were never written
 *  again (STAMPMODE1224). */
export function agentCanUseFile(path: string, configDir = dirname(path)): boolean {
  const file = lstatSync(path)
  return file.uid !== process.getuid!() || (file.gid === lstatSync(configDir).gid && (file.mode & 0o060) === 0o060)
}

// STAMPMODE1224: every write of the router into the own config dir of a per-user agent (runAsUser). The file belongs to
// the router's user, so the agent reads it through the config dir's group: exactly 0660, whatever the old file had.
// Throws, and leaves the old file as it was, when the config dir is not a real dir shared with the agent's group, or when
// the file cannot be given to that group: a file the agent cannot read must not replace the one it reads.
export function writePerUserAgentFile(path: string, data: string, configDir = dirname(path)): void {
  const dir = lstatSync(configDir)
  if (!dir.isDirectory() || !lstatSync(dirname(path)).isDirectory()) throw new Error('the config dir is not a real directory')
  if (!groupIsShared(dir, lstatSync(dirname(configDir)))) throw new Error('the config dir is not shared with the agent\'s group')
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  // On the opened file from here on: the agent can write this dir, so a name may be swapped for a link at any time. The
  // group comes before its rights, so no other group can read the file, not even for a moment.
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  try {
    try {
      writeFileSync(fd, data)
      fchownSync(fd, -1, dir.gid)
      if (fstatSync(fd).gid !== dir.gid) throw new Error('the file did not get the config dir\'s group')
      fchmodSync(fd, 0o660)
    } finally { closeSync(fd) }
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}
