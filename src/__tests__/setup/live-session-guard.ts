// The rules of live-session-seam.ts, without its side effects, so that a test can read them.
// The recorded values are read from the environment at call time (live-session-run-dir.ts sets them).
//
// tmux looks for its socket directory in "$TMUX_TMPDIR:/tmp/" (the list is in the binary): a TMUX_TMPDIR that does
// not exist falls back to /tmp, where the operator's server is. So only a directory that exists is a test's own.
import { accessSync, constants, realpathSync } from 'node:fs'
import { basename, delimiter, dirname, join } from 'node:path'
import { tmpdir, userInfo } from 'node:os'

const REAL = { tmux: 'MARVEEN_SEAM_REAL_TMUX', launchctl: 'MARVEEN_SEAM_REAL_LAUNCHCTL' } as const
type Guarded = keyof typeof REAL

const HINT = 'Is a mock missing or no longer applied? See src/__tests__/setup/live-session-seam.ts.'
const NO_TMUX = `a test may not call tmux without a server of its own (an existing TMUX_TMPDIR, -L or -S). ${HINT}`
const NO_LAUNCHCTL = `a test may not reach the live launchd. ${HINT}`

/** The directory of the run (live-session-run-dir.ts). */
const runDir = (): string => process.env.MARVEEN_SEAM_TMUX_RUN_DIR!

/** The TMUX_TMPDIR of this worker: a directory with no server in it. */
export function seamTmuxDir(): string {
  return join(runDir(), (process.env.VITEST_POOL_ID || String(process.pid)).replace(/[^A-Za-z0-9_-]/g, '_'))
}

const resolved = (path: string): string | null => {
  try { return realpathSync(path) } catch { return null }
}

/** The binary of this name on PATH, by its real path, or null. */
export function findReal(name: string, path = process.env.PATH ?? ''): string | null {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(dir, name), constants.X_OK)
      return resolved(join(dir, name))
    } catch { /* not in this one */ }
  }
  return null
}

/** Where the operator's tmux servers have their sockets, by both spellings of each directory. */
export function liveSocketDirs(tmuxTmpdir: string | undefined, tmux: string | undefined): string[] {
  const own = `tmux-${userInfo().uid}`
  const dirs = [join('/tmp', own), ...(tmuxTmpdir ? [join(tmuxTmpdir, own)] : []), ...(tmux ? [dirname(tmux.split(',')[0]!)] : [])]
  return [...new Set(dirs.flatMap((dir) => [dir, join(resolved(dirname(dir)) ?? dirname(dir), basename(dir))]))]
}

const liveDirs = (): string[] => (process.env.MARVEEN_SEAM_LIVE_TMUX_DIRS ?? '').split(':').filter(Boolean)

const isLiveSocket = (path: string): boolean => {
  const dir = dirname(path)
  return liveDirs().some((live) => live === dir || live === resolved(dir))
}

/** A TMUX_TMPDIR a test chose for itself: it exists, it is not the seam's, and its servers are not the operator's. */
function isOwnTmuxDir(dir: string | undefined): boolean {
  const home = dir ? resolved(dir) : null
  if (!home || home.startsWith(`${resolved(runDir())}/`)) return false
  return !isLiveSocket(join(home, `tmux-${userInfo().uid}`, 'default'))
}

/**
 * PATH with the stand-in of tmux and launchctl right before the directory the real one would be found in. What a
 * test put before that stays first, and where the real one is not on PATH, the stand-in is not either.
 */
export function guardedPath(path: string): string {
  const dirs = path.split(delimiter)
  for (const name of Object.keys(REAL) as Guarded[]) {
    const binary = process.env[REAL[name]]
    if (!binary) continue
    const guard = join(runDir(), `bin-${name}`)
    const at = dirs.findIndex((dir) => dir === guard || (dir !== '' && resolved(join(dir, name)) === binary))
    if (at >= 0 && dirs[at] !== guard) dirs.splice(at, 0, guard)
  }
  return dirs.join(delimiter)
}

/**
 * The environment a child gets: the seam's tmux directory unless the test has its own, no live TMUX, the guarded PATH.
 * A test that states a child's exact environment expects guardedEnv() of it.
 */
export function guardedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = { ...env }
  if (process.env.MARVEEN_TEST_REAL_TMUX === '1') return next
  if (!isOwnTmuxDir(env.TMUX_TMPDIR)) next.TMUX_TMPDIR = seamTmuxDir()
  if (env.TMUX && isLiveSocket(env.TMUX.split(',')[0]!)) delete next.TMUX
  if (env.PATH) next.PATH = guardedPath(env.PATH)
  return next
}

/**
 * A fake a test wrote into its scratch directory. By the real path, so a link to the real program is not one, and
 * neither is the seam's own stand-in. What cannot be found is not one either.
 */
function isOwnFake(name: Guarded, file: string, env: NodeJS.ProcessEnv): boolean {
  const program = file.includes('/') ? resolved(file) : findReal(file, env.PATH ?? '')
  const scratch = resolved(tmpdir())
  if (!program || !scratch || !program.startsWith(`${scratch}/`)) return false
  return program !== process.env[REAL[name]] && !program.startsWith(`${resolved(runDir())}/`)
}

/** Why this program may not be started from a test, or null. */
export function refusal(file: string, args: readonly string[], env: NodeJS.ProcessEnv): string | null {
  const name = basename(file)
  if (name !== 'tmux' && name !== 'launchctl') return null
  if (isOwnFake(name, file, env)) return null
  if (name === 'launchctl') return `${file} ${args.join(' ')}: ${NO_LAUNCHCTL}`
  let own = isOwnTmuxDir(env.TMUX_TMPDIR)
  for (let i = 0; i < args.length && args[i]!.startsWith('-'); i++) {
    const flag = args[i]!.slice(0, 2)
    if (flag === '-V') return null
    if (!['-c', '-f', '-L', '-S', '-T'].includes(flag)) continue
    const value = args[i]!.length > 2 ? args[i]!.slice(2) : (args[++i] ?? '')
    if (flag === '-L') own = true
    if (flag === '-S') {
      own = !isLiveSocket(value)
      if (!own) break
    }
  }
  return own ? null : `${file} ${args.join(' ')}: ${NO_TMUX}`
}

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/** The program a script finds first on PATH: the same rules as refusal(), for what is started outside this process. */
export function standIn(name: Guarded): string {
  if (name === 'launchctl') return `#!/bin/sh\necho "launchctl $*: ${NO_LAUNCHCTL}" >&2\nexit 97\n`
  const sockets = liveDirs().map((dir) => `${quote(dir)}/*`).join('|')
  const homes = liveDirs().map((dir) => quote(dirname(dir))).join('|')
  return `#!/bin/sh
own=
home="$(cd "\${TMUX_TMPDIR:-/tmp}" 2>/dev/null && pwd -P)"
case "$home" in ''|${quote(resolved(runDir()) ?? runDir())}/*|${homes}) ;; *) own=1 ;; esac
while getopts ':c:f:L:S:T:2CDdhlNquUvV' flag; do
  case "$flag" in
    V) own=1; break ;;
    L) own=1 ;;
    S) case "$OPTARG" in ${sockets}) own=; break ;; *) own=1 ;; esac ;;
  esac
done
if [ -z "$own" ]; then
  echo "tmux $*: ${NO_TMUX}" >&2
  exit 97
fi
exec ${quote(process.env[REAL.tmux] ?? '')} "$@"
`
}
