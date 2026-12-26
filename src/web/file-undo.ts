// IMPORTFILEROLLBACK1224: what a failed multi-file change needs to put the files back as they were. The old content
// stays in memory (it can be a vault key): no copy on disk, nothing of it in a log line or an error.
import {
  closeSync, constants as fsConstants, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { atomicWriteFileSync } from './atomic-write.js'

type Before =
  | { kind: 'none' }
  | { kind: 'link'; target: string }
  | { kind: 'file'; content: Buffer; mode: number; uid: number; gid: number }

export interface UndoResult {
  /** Files and folders that are not as they were. */
  failed: string[]
  /** Files with their old content and mode, but not their old owner (only root may give a file away). */
  ownerLost: { path: string; uid: number; gid: number }[]
}

/** What stands at the path, read without following a link. Neither a file nor a link: an error, so the change stops. */
function readBefore(path: string): Before {
  const seen = lstatSync(path, { throwIfNoEntry: false })
  if (!seen) return { kind: 'none' }
  // The atomic write renames over the link itself, so the file behind it is never touched.
  if (seen.isSymbolicLink()) return { kind: 'link', target: readlinkSync(path) }
  if (!seen.isFile()) throw new Error(`${path} is not a regular file; refusing to overwrite it`)
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
  } catch (err) {
    throw new Error(`${path} exists but cannot be read (${(err as NodeJS.ErrnoException).code}); refusing to overwrite it`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new Error(`${path} is not a regular file; refusing to overwrite it`)
    // Plain rights only.
    return { kind: 'file', content: readFileSync(fd), mode: st.mode & 0o777, uid: st.uid, gid: st.gid }
  } finally { closeSync(fd) }
}

interface Staged { path: string; tmp?: string; ownerLost?: { uid: number; gid: number } }

/** Prepares the old state beside the path; only the rename in `place` is left after it. */
function stage(path: string, before: Before): Staged {
  if (before.kind === 'none') return { path }
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    if (before.kind === 'link') { symlinkSync(before.target, tmp); return { path, tmp } }
    const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
    try {
      writeFileSync(fd, before.content)
      let ownerLost: Staged['ownerLost']
      const now = fstatSync(fd)
      // On the open file and before the rename: by path, a per-user agent could swap in a link to another file.
      if (now.uid !== before.uid || now.gid !== before.gid) {
        try { fchownSync(fd, before.uid, before.gid) } catch { ownerLost = { uid: before.uid, gid: before.gid } }
      }
      fchmodSync(fd, before.mode)
      return { path, tmp, ownerLost }
    } finally { closeSync(fd) }
  } catch (err) {
    drop({ path, tmp })
    throw err
  }
}

function place({ path, tmp }: Staged): void {
  if (tmp === undefined) rmSync(path, { force: true })
  else renameSync(tmp, path)
}

function drop({ tmp }: Staged): void {
  if (tmp !== undefined) { try { rmSync(tmp, { force: true }) } catch { /* the caller names the file */ } }
}

export class FileUndo {
  private before = new Map<string, Before>()
  private touched = new Set<string>()
  private madeDirs: string[] = []

  /** `together`: files that are of use only as a set (a vault's key and its content); they go back all or none. */
  constructor(private together: string[][] = []) {}

  /** Keeps what stands at the path now. The first call counts. */
  remember(path: string): void {
    if (!this.before.has(path)) this.before.set(path, readBefore(path))
  }

  /** Before a function that writes the path itself. A path only remembered, never touched, is left alone by `restore`. */
  touch(path: string): void {
    this.remember(path)
    this.touched.add(path)
  }

  write(path: string, content: string | Buffer, opts?: { mode?: number }): void {
    this.touch(path)
    atomicWriteFileSync(path, content, opts)
  }

  mkdir(path: string): void {
    // The topmost folder it had to make, so an empty parent does not stay behind.
    const made = mkdirSync(path, { recursive: true })
    if (made !== undefined) this.madeDirs.push(made)
  }

  /** Puts everything back, the last write first. Never throws: one file's failure does not stop the others. */
  restore(): UndoResult {
    const result: UndoResult = { failed: [], ownerLost: [] }
    const left = new Set([...this.touched].reverse())
    for (const path of left) {
      const set = (this.together.find((g) => g.includes(path)) ?? [path]).filter((p) => left.has(p))
      for (const p of set) left.delete(p)
      const staged: Staged[] = []
      try {
        for (const p of set) staged.push(stage(p, this.before.get(p)!))
      } catch {
        staged.forEach(drop)
        result.failed.push(...set)
        continue
      }
      for (const s of staged) {
        try {
          place(s)
          if (s.ownerLost) result.ownerLost.push({ path: s.path, ...s.ownerLost })
        } catch {
          drop(s)
          result.failed.push(s.path)
        }
      }
    }
    for (const dir of this.madeDirs.reverse()) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { result.failed.push(dir) }
    }
    return result
  }
}
