// GLOBAL SUITE SEAM: no test may reach the operator's live tmux sessions or launchd jobs.
//
// Why: where a test's mock of node:child_process does not apply (an import cycle may load the module under test
// before the mock), the real code runs, and the test shows a failed assertion only. A mock protects the calls it
// catches; this seam is for the others.
//
// Three layers, installed before any test module is imported:
//  1. TMUX_TMPDIR points at a directory with no server in it, and TMUX is gone (while TMUX is set, tmux takes the
//     socket from it and ignores TMUX_TMPDIR). A child that inherits the environment sees no live session.
//  2. The functions of node:child_process refuse tmux without a server of its own, and launchctl always, with an
//     error that names the call. They also put layers 1 and 3 into the environment of every child, because many
//     tests build that environment themselves. The builtin module itself is changed, not vi.mock()ed: a test's own
//     vi.mock would replace such a mock, and it is the broken mock this is for. A test's working mock still wins.
//  3. A stand-in for tmux and launchctl on PATH, right before the real one, for what a script or a shell starts.
//
// A test that wants a real tmux uses a server of its own: an existing TMUX_TMPDIR, -L or -S. `tmux -V` is free. A
// fake tmux or launchctl in the test's scratch directory runs as it is.
//
// Known limits:
//  - /bin/launchctl by its full path inside a script or a shell command.
//  - A login shell (bash -l, zsh -l) may build PATH anew and put the real program before the stand-in: tmux is
//    then still kept away by TMUX_TMPDIR, launchctl is not.
//  - A script that itself removes TMUX_TMPDIR, or sets it to /tmp or to a directory that does not exist, and calls
//    tmux by its full path or with -L default.
//  - A copy of the real program in the test's scratch directory counts as a fake: such a tmux is still kept away by
//    TMUX_TMPDIR, such a launchctl is not.
// MARVEEN_TEST_REAL_TMUX=1 installs nothing, for a deliberate live measurement.
import cp from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { guardedEnv, refusal, seamTmuxDir } from './live-session-guard.js'

type AnyFn = (...args: any[]) => any
const INSTALLED = Symbol.for('marveen.live-session-seam')

/** The call's arguments with the guarded environment in its options; throws when the program is refused. */
function guardedArgs(name: string, given: any[]): any[] {
  const args = [...given]
  const isShellCommand = name === 'exec' || name === 'execSync'
  // (file, args?, options?, callback?), and (command, options?, callback?) for the shell forms
  const at = isShellCommand || (args[1] != null && !Array.isArray(args[1])) ? 1 : 2
  while (args.length < at) args.push(undefined)
  if (typeof args[at] === 'function') args.splice(at, 0, undefined)
  const env: NodeJS.ProcessEnv = args[at]?.env ?? process.env
  // Behind a shell the first argument is a command line, not a program: layers 1 and 3 answer there. (exec itself
  // calls execFile with its whole command line and a shell.)
  if (!isShellCommand && name !== 'fork' && !args[at]?.shell) {
    const why = refusal(String(args[0]), at === 2 ? (args[1] ?? []).map(String) : [], env)
    if (why) throw new Error(why)
  }
  args[at] = { ...args[at], env: guardedEnv(env) }
  return args
}

if (process.env.MARVEEN_TEST_REAL_TMUX !== '1') {
  mkdirSync(seamTmuxDir(), { recursive: true, mode: 0o700 })
  const env = guardedEnv(process.env)
  process.env.TMUX_TMPDIR = env.TMUX_TMPDIR
  if (env.PATH) process.env.PATH = env.PATH
  delete process.env.TMUX

  const builtin = cp as unknown as Record<string | symbol, any>
  if (!builtin[INSTALLED]) {
    for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
      const original: AnyFn = builtin[name]
      const guarded: AnyFn = (...args) => original(...guardedArgs(name, args))
      const promised: AnyFn | undefined = (original as any)[promisify.custom]
      if (promised) {
        // Throws at once where the original does (a NUL byte in an argument): the caller has no promise to reject.
        Object.defineProperty(guarded, promisify.custom, { value: (...args: any[]) => promised(...guardedArgs(name, args)) })
      }
      builtin[name] = guarded
    }
    Object.defineProperty(builtin, INSTALLED, { value: true })
    syncBuiltinESMExports()
  }
}
