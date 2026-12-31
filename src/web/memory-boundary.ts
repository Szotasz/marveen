import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { STORE_DIR } from '../config.js'
import { logger } from '../logger.js'

// --- Per-agent auto-memory isolation (opt-in) --------------------------------
//
// Claude Code keys its file-based auto-memory (MEMORY.md + memory/*.md under
// ~/.claude/projects/<key>/) to the ENCLOSING GIT WORKTREE ROOT of the session
// cwd, falling back to the cwd itself outside any repo. Agent sessions run with
// cwd = agents/<name> INSIDE the install repo, so by default every sub-agent
// and the main agent resolve to the SAME install-root project key and share
// one auto-memory.
//
// On a single-operator install that sharing is desirable: one fleet-wide
// MEMORY.md carries the operator's corrections to every agent. On a multi-user
// install (one human principal per agent) it is a cross-principal leak.
//
// Planting a stub git repo in the agent dir stops the walk-up there, so the
// agent's auto-memory lands under its own per-agent project key. Everything
// else is untouched: session transcripts already use per-cwd keys, and the
// shared ~/.claude/projects tree (or a .claude-config projects symlink) keeps
// working exactly as before. The stub ignores all content via .git/info/exclude
// so the agent dir never shows up as a dirty checkout. With the flag off, the
// next start takes the stub down again (removeMemoryBoundaryDir), but only one
// this file created (MARKER) and nobody has used since.
//
// Trade-off the operator opts into: an isolated agent no longer sees the
// shared fleet MEMORY.md; fleet-wide rules must reach it via CLAUDE.md or
// shared SQLite memories instead.

/** Written into a stub before it is moved into the agent's folder, and never into a repo that was there before. */
const MARKER = 'marveen-memory-boundary'

function kindOf(path: string): 'missing' | 'dir' | 'other' {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return 'missing'
  return st.isDirectory() ? 'dir' : 'other'
}

const isMarked = (gitDir: string): boolean =>
  kindOf(gitDir) === 'dir' && (lstatSync(join(gitDir, MARKER), { throwIfNoEntry: false })?.isFile() ?? false)

/**
 * A whole stub made in `base`, then moved to `gitDir` by one rename: the agent's folder never holds a half-made one, and
 * nothing is written through or deleted in it. What appeared at `gitDir` meanwhile (a repo, a file, a link) stops the rename.
 */
function placeStub(base: string, gitDir: string): void {
  const work = mkdtempSync(join(base, 'memory-boundary-'))
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: work, timeout: 10_000 })
    const made = join(work, '.git')
    writeFileSync(join(made, MARKER), 'Created by Marveen for memoryIsolation; removed at the first start after it is turned off.\n')
    mkdirSync(join(made, 'info'), { recursive: true })
    writeFileSync(join(made, 'info', 'exclude'), '*\n')
    renameSync(made, gitDir)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** failed: gets the reason when it returns false for an agent dir that is there. */
export function provisionMemoryBoundaryDir(dir: string, failed: (why: string) => void = () => {}): boolean {
  if (!existsSync(dir)) return false
  const gitDir = join(dir, '.git')
  try {
    if (kindOf(gitDir) === 'missing') {
      try {
        placeStub(STORE_DIR, gitDir)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
        // an agent dir moved to another disk and linked back (listAllAgentNames): made next to it there
        placeStub(dirname(realpathSync(dir)), gitDir)
      }
      return true
    }
    // A repo of the agent's own is a boundary already, and its exclude file is not ours.
    if (!isMarked(gitDir)) return true
    // (Re)write the exclude on every call: idempotent, and it also repairs a
    // stub whose exclude was lost. `*` keeps `git status` empty forever.
    const infoDir = join(gitDir, 'info')
    mkdirSync(infoDir, { recursive: true })
    writeFileSync(join(infoDir, 'exclude'), '*\n')
    return true
  } catch (err) {
    logger.warn({ dir, err }, 'memory-boundary: could not provision stub git root; agent keeps the shared auto-memory key')
    // without the random end of the work folder's name, so the same reason reads the same at every start
    failed((err instanceof Error ? err.message : String(err)).replace(/memory-boundary-\w{6}/g, 'memory-boundary-*'))
    return false
  }
}

/** What a fresh `git init` leaves in .git, with our marker. Anything else there is somebody's work. */
const STUB_ENTRIES = new Set(['HEAD', 'branches', 'config', 'description', 'hooks', 'info', 'objects', 'refs', MARKER])
const STUB_CONFIG_KEYS = new Set(['repositoryformatversion', 'filemode', 'bare', 'logallrefupdates', 'ignorecase', 'precomposeunicode', 'symlinks'])

/** Whether a directory holds no file at any depth; a symlink counts as a file. */
const holdsNoFile = (dir: string): boolean =>
  readdirSync(dir, { withFileTypes: true }).every((e) => e.isDirectory() && holdsNoFile(join(dir, e.name)))

/** The first sign that a marked stub was used since it was created; null when it is as `git init` left it. */
function stubUse(gitDir: string): string | null {
  // a `git fetch` with no remote leaves an empty FETCH_HEAD: no work of anybody's
  const emptyFetch = (name: string): boolean => name === 'FETCH_HEAD' && lstatSync(join(gitDir, name)).isFile() && lstatSync(join(gitDir, name)).size === 0
  const extra = readdirSync(gitDir).filter((name) => !STUB_ENTRIES.has(name) && !emptyFetch(name)).sort()
  if (extra.length > 0) return `.git/${extra[0]}`
  for (const name of ['branches', 'hooks', 'info', 'objects', 'refs']) {
    if (kindOf(join(gitDir, name)) === 'other') return `.git/${name}`
  }
  for (const name of ['branches', 'objects', 'refs']) {
    if (existsSync(join(gitDir, name)) && !holdsNoFile(join(gitDir, name))) return `.git/${name}`
  }
  const only = (name: string, known: (entry: string) => boolean): boolean =>
    !existsSync(join(gitDir, name)) || readdirSync(join(gitDir, name)).every(known)
  if (!only('hooks', (e) => e.endsWith('.sample'))) return '.git/hooks'
  if (!only('info', (e) => e === 'exclude')) return '.git/info'
  const config = readFileSync(join(gitDir, 'config'), 'utf-8').split('\n').map((l) => l.trim()).filter(Boolean)
  const asCreated = config.every((l) => l === '[core]' || STUB_CONFIG_KEYS.has(l.split('=')[0].trim().toLowerCase()))
  return asCreated ? null : '.git/config'
}

/**
 * What turning the flag off finds in an agent dir. none: no .git, the agent is on the shared memory. foreign: a .git
 * without our marker (the agent's own repo, or a stub from before the marker), never touched here. used: our stub with
 * something in it, left alone. stub: our stub as created, the next start removes it.
 */
export type MemoryBoundaryState = { state: 'none' | 'foreign' | 'stub' } | { state: 'used'; what: string }

export function memoryBoundaryState(dir: string): MemoryBoundaryState {
  const gitDir = join(dir, '.git')
  if (kindOf(gitDir) === 'missing') return { state: 'none' }
  if (!isMarked(gitDir)) return { state: 'foreign' }
  const what = stubUse(gitDir)
  return what === null ? { state: 'stub' } : { state: 'used', what }
}

/** Takes down our own, unused stub. Call it only while the agent does not run. Returns why a marked one stayed, else null. */
export function removeMemoryBoundaryDir(dir: string): string | null {
  try {
    const found = memoryBoundaryState(dir)
    if (found.state === 'used') return found.what
    // rmSync does not follow a symlink: it removes the link itself
    if (found.state === 'stub') rmSync(join(dir, '.git'), { recursive: true })
    return null
  } catch (err) {
    logger.warn({ dir, err }, 'memory-boundary: could not check or remove the stub git root')
    return err instanceof Error ? err.message : String(err)
  }
}
