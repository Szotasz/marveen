// GSLASHCMD1222: the live wiring of the Gromzo commands (gromzo-commands.ts holds the rules and takes these as
// arguments): mxd's socket, the quota text the Telegram hook shows, and the queue of busy writes.

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'
import { logger } from '../logger.js'
import { answerGromzo, socketTrust, startGromzoCommands, type GromzoCommandDeps } from './gromzo-commands.js'
import { mxdDashCall, resolveMxdDashSock } from './mxd-dash.js'
import { PENDING_WRITE_TTL_MS, queuePendingWrite, runPendingWrite, setGromzoAnswer } from './pending-write.js'

const QUOTA_SCRIPT = join(PROJECT_ROOT, 'scripts', 'hooks', 'usage_text.py')
const QUOTA_FAILED = 'Nem sikerült lekérdezni a keret-állapotot.'

/** The same text the hook puts in front of /usage on Telegram; the script answers a failed query with a line itself. */
export function quotaText(script = QUOTA_SCRIPT): Promise<string> {
  return new Promise((resolve) => {
    execFile('python3', ['-I', '-S', script], { timeout: 25_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      const text = String(stdout ?? '').trim()
      if (err || !text) logger.warn({ code: (err as NodeJS.ErrnoException | null)?.code }, 'gromzo commands: no quota text')
      resolve(err || !text ? QUOTA_FAILED : text)
    })
  })
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })

/** Starts the loop for this dashboard process, and gives queued Gromzo writes their way back. */
export function startLiveGromzoCommands(): { stop: () => void } {
  const deps: GromzoCommandDeps = {
    socket: resolveMxdDashSock,
    trust: (socket) => socketTrust(socket),
    call: (socketPath, request, timeoutMs) => mxdDashCall(request, { socketPath, timeoutMs }),
    now: Date.now,
    sleep,
    quota: () => quotaText(),
    queue: (text, continuation, now) => {
      if (continuation === null) logger.warn('gromzo commands: a queued write has no id for its outcome')
      queuePendingWrite(text, { ownerId: 0, channel: 'gromzo', ...(continuation === null ? {} : { continuation }) }, now)
      // mxd takes the later answer for 15 minutes: the deadline is looked at when it passes, not at the next sweep.
      setTimeout(() => {
        runPendingWrite(Date.now()).catch((err) => logger.warn({ err }, 'gromzo commands: the queued write failed'))
      }, PENDING_WRITE_TTL_MS + 1_000).unref()
    },
  }
  setGromzoAnswer(async (id, text) => (await answerGromzo(id, text, false, deps)).sent)
  const loop = startGromzoCommands(deps)
  return { stop: () => { loop.stop(); setGromzoAnswer(null) } }
}
