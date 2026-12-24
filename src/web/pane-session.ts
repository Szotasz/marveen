import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readAgentConfigFile } from './atomic-write.js'
import { sessionPanePids } from './heavy-job-owner.js'
import { parseProcSnapshot, resolveToolRoot } from './stuck-tool-call-watcher.js'

/**
 * The id of the Claude session that runs in this tmux session NOW, which is also the name of its transcript. Asked from
 * the pane's own process, not from the project folder: there the newest file can belong to the replaced session or to
 * another process started in the same folder.
 *
 * Claude Code keeps <config root>/sessions/<pid>.json with the session id of each running process (seen on 2.1.356 and
 * 2.1.358; not a documented file). Null when the file or the process cannot be read: the caller then knows nothing
 * about the transcript, which is not the same as a quiet one.
 */
export function paneSessionId(
  session: string,
  invoke: (tmuxArgs: string[]) => { file: string; args: string[] },
  configDir: string | undefined,
  perUser: boolean,
): string | null {
  try {
    const panes = sessionPanePids(session, invoke)
    if (panes === null) return null
    const procs = parseProcSnapshot(execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,stat=,cputime=,comm='], {
      timeout: 5000, encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024,
    }))
    for (const pane of panes) {
      const { root } = resolveToolRoot(procs, pane)
      if (root === null) continue
      const id = sessionIdOfProcess(root, configDir ?? join(homedir(), '.claude'), perUser)
      if (id !== null) return id
    }
  } catch { /* cannot be told */ }
  return null
}

/** The id becomes a file name, so nothing but an id passes. */
export function sessionIdOfProcess(pid: number, configRoot: string, perUser: boolean): string | null {
  try {
    const entry = JSON.parse(readAgentConfigFile(join(configRoot, 'sessions', `${pid}.json`), perUser)) as { pid?: unknown; sessionId?: unknown } | null
    const id = entry?.sessionId
    return entry?.pid === pid && typeof id === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? id : null
  } catch { return null }
}
