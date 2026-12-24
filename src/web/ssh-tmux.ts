import { mkdirSync } from 'node:fs'
import { encodeClaudeProjectDir } from '../claude-project-dir.js'
import { join } from 'node:path'
import { userInfo } from 'node:os'
import { execFileSync } from 'node:child_process'
import { ROOT_SANDBOX_ENV } from './root-sandbox-env.js'

// SSH + tmux transport primitives.
//
// Every tmux operation against a remote agent is routed through here so the
// quoting and connection-option logic lives in ONE airtight, unit-tested place.
// When `host` is null these helpers reduce to a bare local tmux call (the exact
// pre-remote behavior); when `host` is set the tmux command is shell-quoted and
// wrapped in `ssh <opts> <host> '<quoted tmux cmd>'`.
//
// SECURITY: shQuote is the injection boundary. Remote tmux args include
// arbitrary inter-agent message content (via `send-keys -l <chunk>`), so a
// quoting flaw here is a remote command injection. POSIX single-quoting is the
// canonical airtight escape: wrap in single quotes, and replace every embedded
// single quote with the four-char sequence '\'' (close-quote, escaped-quote,
// open-quote). Inside single quotes EVERYTHING else (spaces, $, ;, &, globs,
// brackets) is literal.

/** POSIX single-quote a string so it survives re-parsing by a remote shell. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// Private ControlMaster socket directory. `/tmp/<file>` is world-writable on
// Linux (sticky-bit 1777) which permits a pre-creation socket-hijack race;
// XDG_RUNTIME_DIR (mode 0700, per-user) avoids it. Falls back to a per-uid
// /tmp subdir that we create mode 0700 ourselves.
export function controlDir(): string {
  const xdg = process.env.XDG_RUNTIME_DIR
  if (xdg && xdg.trim()) return join(xdg.trim(), 'marveen-ssh')
  // No XDG_RUNTIME_DIR (rare on the Linux target): a per-user private /tmp dir.
  // getuid is always present on Linux; the no-getuid fallback (non-POSIX) uses
  // the username so distinct users never collide on the same /tmp path.
  let id: string
  if (typeof process.getuid === 'function') id = String(process.getuid())
  else { try { id = userInfo().username } catch { id = 'default' } }
  return `/tmp/marveen-ssh-${id}`
}

/** ControlMaster socket path template (ssh expands %r/%h/%p itself). */
export const CONTROL_PATH: string = join(controlDir(), 'cm-%r@%h:%p')

// Shared ssh options for every remote call.
//  - BatchMode=yes        : never block on an interactive auth prompt.
//  - ConnectTimeout=5     : bound the TCP handshake when the host is offline.
//  - ServerAliveInterval/CountMax: detect an alive-but-unresponsive remote in
//    ~4s (ConnectTimeout alone does NOT bound a hung post-connect command).
//  - ControlMaster=auto + ControlPersist=60 : multiplex one connection so the
//    5s delivery loop / watchers reuse it instead of re-handshaking each tick.
export const SSH_OPTS: readonly string[] = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  '-o', 'ServerAliveInterval=2',
  '-o', 'ServerAliveCountMax=2',
  '-o', 'ControlMaster=auto',
  '-o', `ControlPath=${CONTROL_PATH}`,
  '-o', 'ControlPersist=60',
]

export interface TmuxInvocation {
  file: string
  args: string[]
}

/**
 * Build the {file, args} to run `tmux <tmuxArgs>` locally (host null) or on a
 * remote host over ssh. The remote command rides as ONE shell-quoted string so
 * the remote shell re-parses it back into the same argv.
 */
export function buildTmuxInvocation(
  host: string | null,
  localTmuxBin: string,
  tmuxArgs: string[],
  remoteTmuxBin = 'tmux',
  runAsUser: string | null = null,
): TmuxInvocation {
  // Local agent that owns its own OS user: run tmux AS that user. tmux rejects a
  // cross-user connection even when the socket's permissions allow it (measured
  // 2026-08-19), so this is the only route that works. `-n` fails loudly instead
  // of waiting for a password nobody can type; the sudoers rule grants this one
  // binary for this one target user and nothing else.
  //
  // A remote (ssh) agent already runs as whoever the ssh login is, so host wins
  // and runAsUser is not applied there -- the two are alternatives, not layers.
  if (host == null && runAsUser) {
    return { file: 'sudo', args: ['-n', '-u', runAsUser, localTmuxBin, ...tmuxArgs] }
  }
  if (host == null) return { file: localTmuxBin, args: tmuxArgs }
  // remoteTmuxBin is a trusted constant ('tmux'); only the args carry data, so
  // only the args are quoted. The whole thing is a single argv element for ssh.
  const remoteCmd = [remoteTmuxBin, ...tmuxArgs.map(shQuote)].join(' ')
  return { file: 'ssh', args: [...SSH_OPTS, host, remoteCmd] }
}

/**
 * Build an ssh invocation for a raw remote command (e.g. `which claude`, or a
 * `test -d <shQuoted path>` probe). The caller is responsible for shQuoting any
 * data embedded in `remoteCmd`.
 */
export function buildSshExec(host: string, remoteCmd: string): TmuxInvocation {
  return { file: 'ssh', args: [...SSH_OPTS, host, remoteCmd] }
}

/**
 * The same for a question about the host's claude (its version, whether it is there), on the PATH the launch command
 * uses: with two installs, the bare ssh PATH may find another claude than the one that starts (LATESTMODELREMOTE1223).
 */
export function buildRemoteClaudeProbe(host: string, remoteCmd: string): TmuxInvocation {
  return buildSshExec(host, `${REMOTE_PATH_EXPORT} && ${remoteCmd}`)
}

/** True when `session` appears as an exact line in `tmux list-sessions` output. */
export function sessionInList(listOutput: string, session: string): boolean {
  return listOutput.split('\n').some(line => line.trim() === session)
}

export type AgentRunState = 'running' | 'stopped' | 'unreachable'

/**
 * Classify an agent's run state from a `tmux list-sessions` result. `listOutput`
 * is null when the query itself failed (exec threw / ssh error). For a remote
 * agent a failed query means "unreachable" (the session is almost certainly
 * still alive on the laptop, we just cannot see it) -- NOT "stopped", so callers
 * never auto-restart or double-start it. For a local agent a failed query means
 * there is no tmux server, i.e. stopped.
 */
export function classifyRunState(
  listOutput: string | null,
  session: string,
  isRemote: boolean,
): AgentRunState {
  if (listOutput == null) return isRemote ? 'unreachable' : 'stopped'
  return sessionInList(listOutput, session) ? 'running' : 'stopped'
}

/**
 * Classify run state when the `tmux list-sessions` probe FAILED (threw), from
 * the exec exit status. The key distinction for a remote agent: `tmux
 * list-sessions` exits non-zero ("no server running", typically 1) on a
 * perfectly REACHABLE laptop that simply has no tmux server/session yet -- that
 * is 'stopped' (and must be startable), NOT 'unreachable'. Only a real ssh
 * transport failure (exit 255) or a killed/timed-out connection (no numeric
 * status) is 'unreachable'. Local failures are always 'stopped' (no tmux server).
 */
export function classifyRunStateFromExit(
  exitStatus: number | null | undefined,
  isRemote: boolean,
): AgentRunState {
  if (!isRemote) return 'stopped'
  if (typeof exitStatus === 'number' && exitStatus !== 255) return 'stopped'
  return 'unreachable'
}

/** The PATH a remote agent's claude is started with. */
const REMOTE_PATH_EXPORT = 'export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"'

/**
 * Build the channel-less remote launch command run inside `tmux new-session -d`.
 * Uses the laptop's own `~/.claude` login (no token/vault/CLAUDE_CONFIG_DIR env,
 * no --channels). PATH covers both macOS (/opt/homebrew) and Linux ($HOME/.local)
 * binary locations. The model is shell-quoted so a `[1m]` suffix is not globbed.
 */
export function buildRemoteLaunchCommand(opts: {
  workdir: string
  model: string
  continue: boolean
}): string {
  const cont = opts.continue ? '--continue ' : ''
  // CHANSPARE925: no Agent view on remote agents either (parity with every local launch).
  // ROOTRESPAWN1001: evaluated on the REMOTE host, where claude runs.
  return `${REMOTE_PATH_EXPORT} && export CLAUDE_CODE_DISABLE_AGENT_VIEW=1 && ${ROOT_SANDBOX_ENV} && cd ${shQuote(opts.workdir)} && claude ${cont}--dangerously-skip-permissions --model ${shQuote(opts.model)}`
}

/**
 * Build the remote `test -d` command that probes whether a prior Claude Code
 * session dir exists for an absolute workdir (so the launcher knows whether to
 * pass --continue). $HOME MUST stay outside the single-quoted region so the
 * remote shell expands it; only the validated, leading-dash-encoded segment is
 * single-quoted. The two adjacent quotings concatenate into one path word, so
 * the leading '-' is never parsed as a `test` flag. (shQuoting the whole path --
 * including $HOME -- would test a directory literally named "$HOME", which never
 * exists, silently dropping --continue on every remote launch.)
 */
export function buildContinueProbeCommand(absWorkdir: string): string {
  const encoded = encodeClaudeProjectDir(absWorkdir)
  return 'test -d "$HOME/.claude/projects/"' + shQuote(encoded)
}

/**
 * REMOTESAWTURN1022: the remote command that prints the remote clock and the
 * mtime of the newest transcript of an absolute workdir, both in epoch
 * seconds: `<now> <mtime>`. With no transcript dir or no .jsonl file, only
 * `<now>` is printed and the exit status stays 0. `$HOME` stays outside the
 * single quotes for the same reason as in buildContinueProbeCommand. Both the
 * GNU form (`stat -c %Y`) and the BSD form (`stat -f %m`) are tried, because the
 * remote may be either.
 */
export function buildRemoteTranscriptMtimeCommand(absWorkdir: string): string {
  const encoded = encodeClaudeProjectDir(absWorkdir)
  const dir = '"$HOME/.claude/projects/"' + shQuote(encoded)
  return (
    `printf '%s' "$(date +%s)"; ` +
    `m=$(for f in ${dir}/*.jsonl; do stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null; done | sort -n | tail -1); ` +
    `[ -n "$m" ] && printf ' %s' "$m"; echo; exit 0`
  )
}

/**
 * Parse the output of buildRemoteTranscriptMtimeCommand into a local-clock
 * epoch ms estimate of the newest transcript write, or null when there is no
 * usable reading. The age is measured on the remote clock (remote now minus
 * remote mtime), so a skewed remote clock cancels out. The age is then projected
 * back from `localBeforeMs`, the local clock read before the ssh call.
 *
 * Conservative by construction: the result is never later than the true
 * write. The ssh latency only moves it earlier, and the extra second covers
 * the whole-second truncation of both remote readings. A write from before an
 * injection therefore cannot pass for a turn started after it. An mtime in the
 * remote future is a clock fault and yields null.
 */
export function parseRemoteTranscriptMtime(stdout: string, localBeforeMs: number): number | null {
  const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(stdout)
  if (!m) return null
  const ageS = Number(m[1]) - Number(m[2])
  if (!Number.isFinite(ageS) || ageS < 0) return null
  return localBeforeMs - (ageS + 1) * 1000
}

let controlDirEnsured = false

/** Create the private ControlMaster socket dir (mode 0700) once, best-effort. */
export function ensureControlDir(): void {
  if (controlDirEnsured) return
  try {
    mkdirSync(controlDir(), { recursive: true, mode: 0o700 })
    controlDirEnsured = true
  } catch {
    /* best effort: a missing dir only costs us connection multiplexing */
  }
}

/**
 * Drop a dead/stale ControlMaster master for `host` before a fresh connection.
 * After a marveen restart the previous run's socket can linger; with
 * BatchMode=yes a dead socket may fail fast instead of falling back, so we
 * proactively tell ssh to exit any existing master. No master => harmless error.
 */
export function cleanStaleSshSockets(host: string): void {
  try {
    execFileSync('ssh', ['-O', 'exit', '-o', `ControlPath=${CONTROL_PATH}`, host], {
      timeout: 3000,
      stdio: 'ignore',
    })
  } catch {
    /* no live master to drop -- expected on the common path */
  }
}
