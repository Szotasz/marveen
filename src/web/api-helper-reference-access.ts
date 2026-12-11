import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

/** A successful open checks the whole path, including ancestors, symlinks and ACLs.
 * Mode bits alone cannot prove access. Never widen permissions to make a pointer work.
 */
export function canReadApiHelperReference(reference: string, runAsUser: string | null): boolean {
  try {
    if (runAsUser === null) {
      const fd = openSync(reference, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        if (!fstatSync(fd).isFile()) return false
        readFileSync(fd)
        return true
      } finally { closeSync(fd) }
    }
    // Even a named current user may launch with different supplementary groups.
    // Without the ability to assume the target's full credentials, access is unknown.
    // Do not infer it from the dashboard user's access or retain its supplementary groups.
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(runAsUser) || process.getuid?.() !== 0) return false
    execFileSync(process.execPath, ['-e', `
      const { execFileSync } = require('node:child_process');
      const fs = require('node:fs');
      const [user, path] = process.argv.slice(1);
      const uidText = execFileSync('id', ['-u', user], { encoding: 'utf8' }).trim();
      const gidText = execFileSync('id', ['-g', user], { encoding: 'utf8' }).trim();
      if (!/^[0-9]+$/.test(uidText) || !/^[0-9]+$/.test(gidText)) process.exit(1);
      const uid = Number(uidText);
      const gid = Number(gidText);
      if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) process.exit(1);
      process.initgroups(user, gid);
      process.setgid(gid);
      process.setuid(uid);
      const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      if (!fs.fstatSync(fd).isFile()) process.exit(1);
      fs.readFileSync(fd);
      fs.closeSync(fd);
    `, runAsUser, reference], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 3000 })
    return true
  } catch { return false }
}

/** Inspect strictly here: the launch resolver intentionally treats malformed/unreadable
 * config as defaults, which is not sufficient evidence for shortening instructions.
 */
export function agentCanReadApiHelperReference(reference: string, configPath: string | null): boolean {
  try {
    let config: Record<string, unknown> = {}
    if (configPath !== null) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
        config = parsed as Record<string, unknown>
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false
      }
    }
    // A local filesystem check says nothing about a remote agent's filesystem.
    if (config.remoteHost || config.remoteWorkdir) return false
    const raw = config.runAsUser
    if (raw !== undefined && raw !== null && typeof raw !== 'string') return false
    const user = typeof raw === 'string' ? raw.trim() : ''
    if (user && !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) return false
    return canReadApiHelperReference(reference, user || null)
  } catch { return false }
}
