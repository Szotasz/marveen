// Action log writers (#2838): the places that MAKE a change record it, so "is it already done?" can be answered from
// a durable row instead of an agent's context. The table and its insert live in db.ts; this module is the safe
// front door (a failed write is logged, never thrown into the caller's request) and the main-branch reflog sweep.
import { execFileSync } from 'node:child_process'
import { insertActionLog } from './db.js'
import { logger } from './logger.js'

/** Record one action. Never throws: the change it describes has already happened, so a logging failure must not
 *  turn it into an error answer. Returns whether a row was written. */
export function recordAction(type: string, summary: string, keys: Record<string, string> = {},
  agentId?: string | null, opts: { createdAt?: number; dedup?: string } = {}): boolean {
  try {
    return insertActionLog({ type, summary, keys, agentId, createdAt: opts.createdAt, dedup: opts.dedup })
  } catch (err) {
    logger.warn({ err, type, keys }, 'action-log: row not written')
    return false
  }
}

/** One reflog entry of the branch: the new sha, when, and git's own subject ("merge x: Fast-forward",
 *  "commit: msg", "reset: moving to y"). */
export interface ReflogEntry { sha: string; ts: number; subject: string }

export function readBranchReflog(root: string, branch = 'main'): ReflogEntry[] {
  let out: string
  try {
    out = execFileSync('git', ['-C', root, 'reflog', 'show', '--date=unix', '--format=%H%x09%gd%x09%gs', `refs/heads/${branch}`, '--'],
      { encoding: 'utf-8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return [] // not a git checkout, or no such branch: nothing to sweep
  }
  const entries: ReflogEntry[] = []
  for (const line of out.split('\n')) {
    const [sha, selector, ...rest] = line.split('\t')
    const ts = Number(/@\{(\d+)\}$/.exec(selector ?? '')?.[1])
    if (!/^[0-9a-f]{40}$/.test(sha ?? '') || !Number.isFinite(ts) || ts <= 0) continue
    entries.push({ sha, ts, subject: rest.join('\t') })
  }
  return entries
}

/** Write one `git_main` row per reflog move of the branch that is not recorded yet. A reflog entry is a move that
 *  happened, whoever made it (an agent session, the update script, a human), so this also catches moves outside
 *  any tool hook. The dedup key (sha + time) makes repeated sweeps idempotent. Returns the number of new rows. */
export function sweepBranchReflog(root: string, branch = 'main'): number {
  let added = 0
  // git lists the newest first; insert oldest first, so id order is time order also within one second.
  for (const e of readBranchReflog(root, branch).reverse()) {
    if (recordAction('git_main', `${branch} -> ${e.sha.slice(0, 12)}: ${e.subject}`.slice(0, 500),
      { sha: e.sha, branch }, null, { createdAt: e.ts, dedup: `git_main:${branch}:${e.sha}:${e.ts}` })) added++
  }
  return added
}
