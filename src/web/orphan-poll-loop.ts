// Orphan wait-loop reaper for a stuck agent session.
//
// The measured case (seen twice, on two different agents):
// an agent started a background Bash call shaped like
//     until grep -q status /tmp/claude-1000/<proj>/<session>/tasks/<id>.output; do sleep 3; done
// to wait for a helper agent. The helper had already finished, its output never
// contained the word, and the loop ran on for 37 minutes. For all that time the
// router read the pane as not ready ("pane not idle on the first read (unknown)"),
// two inter-agent messages sat pending, the [session-stuck] alert fired after
// 10 minutes, and the fix was a hand `kill <pid>` by the main agent (18:04).
//
// What this module does, and nothing else: when the router is about to escalate
// a stuck, non-busy session, it looks at the session's claude process and its
// DIRECT children (that is where Claude Code runs a Bash tool call:
// `/bin/bash -c source <snapshot> ... && eval '<command>' < /dev/null ...`,
// measured on this host 2026-10-16). A child is reaped only if ALL of these hold:
//   1. its eval'd command IS a poll loop: it starts with `until` or `while`, it
//      has `sleep`, `do` and `done`, and it names at least one LITERAL
//      `.../tasks/<id>.output` path (a `$VAR` path cannot be resolved here, so
//      such a loop is never touched -- not guessing is the brake);
//   2. it has been running for more than ORPHAN_LOOP_MIN_AGE_MS;
//   3. every output file it waits on has been quiet (unmodified) for more than
//      ORPHAN_OUTPUT_QUIET_MS, or no longer exists -- a task that still writes
//      is still running, and its waiter is left alone;
//   4. it runs as the dashboard's own uid.
// One SIGTERM per pid (never a pattern kill: `pkill -f` matches the caller's
// own command line), re-checked against /proc right before the signal so a
// reused pid is never hit. Only the waiting loop dies; the task it waited for
// is a different process and is not touched.

import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { exactTmuxTarget } from '../tmux-target.js'
import { resolveFromPath } from '../platform.js'

const TMUX = resolveFromPath('tmux')

export const ORPHAN_LOOP_MIN_AGE_MS = 20 * 60 * 1000
export const ORPHAN_OUTPUT_QUIET_MS = 10 * 60 * 1000

/** One direct child of the claude process, as read from /proc. */
export interface ChildProc {
  pid: number
  /** Seconds since the process started. */
  elapsedSec: number
  /** The bash -c script argument (argv[2] of `/bin/bash -c <script>`), or the joined argv. */
  script: string
}

export interface OrphanLoop {
  pid: number
  elapsedSec: number
  outputs: string[]
  /** Seconds since the most recently modified output was written; null when none of them exists. */
  quietSec: number | null
}

/**
 * The command a Claude Code Bash tool call runs, taken from the wrapper script
 * `source <snapshot> ... && eval '<command>' < /dev/null && pwd -P >| <file>`.
 * null when the script is not that wrapper. A single quote inside the command
 * is written as `'"'"'` by the wrapper (measured /proc/<pid>/cmdline,
 * 2026-10-16, Claude Code on this host); the POSIX `'\''` form is accepted too.
 * Both are restored here.
 */
export function evaledCommand(script: string): string | null {
  const m = /&& eval '((?:[^']|'"'"'|'\\'')*)' < \/dev\/null(?: && pwd -P >\| \S+)?\s*$/.exec(script)
  if (!m) return null
  return m[1].replace(/'"'"'|'\\''/g, "'")
}

const TASK_OUTPUT_RX = /(\/[^\s'"`;|&<>()$]*\/tasks\/[A-Za-z0-9_-]+\.output)(?![\w.-])/g

/**
 * The literal task-output paths a poll loop waits on, or null when the command
 * is not a poll loop on a task output (see rule 1 in the header).
 */
export function pollLoopOutputs(command: string): string[] | null {
  const cmd = command.trim()
  if (!/^(?:until|while)\s/.test(cmd)) return null
  if (!/\bsleep\b/.test(cmd) || !/\bdo\b/.test(cmd) || !/\bdone\b/.test(cmd)) return null
  const paths = [...new Set([...cmd.matchAll(TASK_OUTPUT_RX)].map(m => m[1]))]
  return paths.length > 0 ? paths : null
}

/**
 * Pure selection. `mtimeMs` answers a path's modification time, or null when
 * the file does not exist.
 */
export function selectOrphanPollLoops(
  children: ChildProc[],
  mtimeMs: (path: string) => number | null,
  now: number,
): OrphanLoop[] {
  const out: OrphanLoop[] = []
  for (const c of children) {
    const cmd = evaledCommand(c.script)
    if (cmd == null) continue
    const outputs = pollLoopOutputs(cmd)
    if (!outputs) continue
    if (c.elapsedSec * 1000 <= ORPHAN_LOOP_MIN_AGE_MS) continue
    const times = outputs.map(p => mtimeMs(p))
    const newest = times.reduce<number | null>((a, t) => (t == null ? a : a == null ? t : Math.max(a, t)), null)
    if (newest != null && now - newest <= ORPHAN_OUTPUT_QUIET_MS) continue
    out.push({ pid: c.pid, elapsedSec: c.elapsedSec, outputs, quietSec: newest == null ? null : Math.round((now - newest) / 1000) })
  }
  return out
}

// ---- I/O (Linux /proc) ------------------------------------------------------

export interface OrphanLoopSeams {
  /** The claude process of the session, or null. */
  claudePid: (session: string) => number | null
  /** Direct children of a pid. */
  children: (pid: number) => ChildProc[]
  mtimeMs: (path: string) => number | null
  /** Re-read right before the signal: still the same script and still our uid? */
  stillSame: (pid: number, script: string) => boolean
  kill: (pid: number) => void
  now: () => number
}

let clkTck: number | null = null
function clockTicks(): number {
  if (clkTck == null) {
    try { clkTck = parseInt(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf-8', timeout: 2000 }).trim(), 10) || 100 } catch { clkTck = 100 }
  }
  return clkTck
}

function procStat(pid: number): { ppid: number; startTicks: number; comm: string } | null {
  try {
    const st = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    const close = st.lastIndexOf(')')
    const comm = st.slice(st.indexOf('(') + 1, close)
    const f = st.slice(close + 2).split(' ')
    // after the comm: state(0) ppid(1) ... starttime is field 22 overall = index 19 here
    return { ppid: parseInt(f[1], 10), startTicks: parseInt(f[19], 10), comm }
  } catch { return null }
}

function procArgv(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf-8')
    const argv = raw.split('\0')
    if (argv[argv.length - 1] === '') argv.pop()
    return argv
  } catch { return null }
}

function scriptOf(argv: string[]): string {
  // `/bin/bash -c <script>`: the script is the argument after -c
  const i = argv.indexOf('-c')
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : argv.join(' ')
}

function procUid(pid: number): number | null {
  try {
    const m = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf-8'))
    return m ? parseInt(m[1], 10) : null
  } catch { return null }
}

function uptimeSec(): number {
  return parseFloat(readFileSync('/proc/uptime', 'utf-8').split(' ')[0])
}

function procChildren(parent: number): ChildProc[] {
  const kids: ChildProc[] = []
  const up = uptimeSec()
  const tck = clockTicks()
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue
    const pid = parseInt(d, 10)
    const st = procStat(pid)
    if (!st || st.ppid !== parent) continue
    const argv = procArgv(pid)
    if (!argv) continue
    kids.push({ pid, elapsedSec: Math.max(0, Math.round(up - st.startTicks / tck)), script: scriptOf(argv) })
  }
  return kids
}

/** The claude process of a pane: the pane leader itself, or its child named claude (wrapper shape). */
export function claudePidOfPane(panePid: number, comm: (pid: number) => string | null, children: (pid: number) => number[]): number | null {
  if (comm(panePid) === 'claude') return panePid
  for (const c of children(panePid)) if (comm(c) === 'claude') return c
  return null
}

function defaultClaudePid(session: string): number | null {
  try {
    const raw = execFileSync(TMUX, ['list-panes', '-t', exactTmuxTarget(session), '-F', '#{pane_pid}'], { timeout: 3000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    const pane = parseInt(raw.split('\n')[0]?.trim() ?? '', 10)
    if (!Number.isFinite(pane) || pane <= 1) return null
    return claudePidOfPane(pane, p => procStat(p)?.comm ?? null, p => procChildren(p).map(c => c.pid))
  } catch { return null }
}

export const defaultOrphanLoopSeams: OrphanLoopSeams = {
  claudePid: defaultClaudePid,
  children: procChildren,
  mtimeMs: (p) => { try { return statSync(p).mtimeMs } catch { return null } },
  stillSame: (pid, script) => {
    const argv = procArgv(pid)
    return argv != null && scriptOf(argv) === script && procUid(pid) === process.getuid?.()
  },
  kill: (pid) => { process.kill(pid, 'SIGTERM') },
  now: () => Date.now(),
}

export interface ReapedLoop extends OrphanLoop { signalled: boolean; error?: string }

/**
 * Find and stop the orphan wait loops of one local session. Returns what was
 * found, with the outcome per pid; [] when there is nothing to do or /proc is
 * not available (not Linux). Never throws.
 */
export function reapOrphanPollLoops(session: string, seams: OrphanLoopSeams = defaultOrphanLoopSeams): ReapedLoop[] {
  try {
    if (seams === defaultOrphanLoopSeams && !existsSync('/proc/self/stat')) return []
    const claude = seams.claudePid(session)
    if (claude == null) return []
    const kids = seams.children(claude)
    const found = selectOrphanPollLoops(kids, seams.mtimeMs, seams.now())
    const byPid = new Map(kids.map(k => [k.pid, k.script]))
    return found.map((f) => {
      const script = byPid.get(f.pid) ?? ''
      if (!seams.stillSame(f.pid, script)) return { ...f, signalled: false, error: 'changed before the signal (pid reused, exited, or not our uid)' }
      try {
        seams.kill(f.pid)
        return { ...f, signalled: true }
      } catch (err) {
        return { ...f, signalled: false, error: (err as NodeJS.ErrnoException)?.code ?? String(err) }
      }
    })
  } catch {
    return []
  }
}

/** The one-line notice to the main agent. */
export function formatOrphanLoopNotice(agent: string, session: string, stuckMs: number, pendingCount: number, reaped: ReapedLoop[]): string {
  const min = Math.round(stuckMs / 60000)
  const parts = reaped.map((r) => {
    const age = Math.round(r.elapsedSec / 60)
    const quiet = r.quietSec == null ? 'the output file is gone' : `the output file quiet for ${Math.round(r.quietSec / 60)} min`
    const outcome = r.signalled ? 'SIGTERM sent' : `NOT stopped (${r.error ?? 'unknown'})`
    return `pid ${r.pid} (${age} min, waits on ${r.outputs.map(p => p.split('/').pop()).join(', ')}, ${quiet}): ${outcome}`
  })
  return `[orphan-wait-loop] Agent '${agent}' (tmux ${session}) was not-ready for ${min} min with ${pendingCount} pending message(s); a background wait loop on a finished task was found: ${parts.join('; ')}. Only the loop was stopped, not the task; delivery is retried on the next tick.`
}
