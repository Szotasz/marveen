// MAINCALLER1222: is the process at the other end of this request inside the main agent's own session? The shared token and
// the X-Agent-Id header do not tell: every sub-agent can read the one and write the other. The kernel does: the socket's
// inode is in /proc/net/tcp, its holder in /proc/<pid>/fd, and the holder must descend from the main session's first pane.
// shortcut: Linux and IPv4 loopback only, anything else is "no" (the owner is asked); add lsof when a macOS install needs it.
// Not an OS boundary: the agents share one OS user.
import { execFileSync } from 'node:child_process'
import type http from 'node:http'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { logger } from '../logger.js'
import { resolveFromPath } from '../platform.js'
import { exactTmuxTarget } from '../tmux-target.js'
import { descendsFrom, liveHeavyJobDeps } from './heavy-job-owner.js'
import { MAIN_CHANNELS_SESSION } from './main-agent.js'

/** The leader of the session's oldest pane: a pane somebody opens beside it later is not the main agent. */
function mainPanePid(): number | null {
  const out = execFileSync(resolveFromPath('tmux'), ['list-panes', '-s', '-t', exactTmuxTarget(MAIN_CHANNELS_SESSION), '-F', '#{pane_id} #{pane_pid}'], { timeout: 3000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  const panes = [...out.matchAll(/^%(\d+) (\d+)$/gm)].map((m) => [Number(m[1]), Number(m[2])] as const)
  return panes.sort((a, b) => a[0] - b[0])[0]?.[1] ?? null
}

/** The processes that hold the client's end of this loopback connection. */
function clientPids(socket: { remotePort?: number; localPort?: number }): number[] {
  const at = (port: number | undefined) => `0100007F:${(port ?? 0).toString(16).toUpperCase().padStart(4, '0')}`
  const row = readFileSync('/proc/net/tcp', 'utf-8').split('\n').map((l) => l.trim().split(/\s+/))
    .find((c) => c[1] === at(socket.remotePort) && c[2] === at(socket.localPort))
  if (!row || !Number(row[9])) return []
  return readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number).filter((pid) => {
    try {
      return readdirSync(`/proc/${pid}/fd`).some((fd) => {
        try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${row[9]}]` } catch { return false }
      })
    } catch { return false } // gone in between, or another user's process
  })
}

export function calledFromMainSession(req: Pick<http.IncomingMessage, 'socket'>, panePid: () => number | null = mainPanePid): boolean {
  try {
    const pids = clientPids(req.socket)
    const root = pids.length ? panePid() : null
    return root !== null && pids.every((pid) => descendsFrom(pid, new Set([root]), liveHeavyJobDeps))
  } catch (err) {
    logger.warn({ err }, 'the calling process cannot be told: not taken for the main session')
    return false
  }
}
