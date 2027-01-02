import { createAgentMessage, getDb } from '../db.js'
import { sweepPromises } from '../promises.js'
import { logger } from '../logger.js'

// Promise log v1: the once-a-minute sweep that queues the due and overdue
// reminders (src/promises.ts sweepPromises).
//
// An in-process interval like the dashboard's other maintenance runners, started
// by web.ts next to the schedule runner and cleared in server.close. Nothing runs
// at import and nothing runs at start: the first tick is one minute in, and that
// tick finds every deadline that passed while the dashboard was down -- the
// markers in the database say which reminders were already queued, so a restart
// neither loses one nor repeats one.
//
// The sweep and its queue writes are synchronous and each event is one SQLite
// transaction, so a tick either finishes or throws; a throw is logged here and
// the next tick simply tries again (the marker was rolled back with the message).
const INTERVAL_MS = 60_000

function sweep(): void {
  try {
    sweepPromises(getDb(), Math.floor(Date.now() / 1000), createAgentMessage)
  } catch (err) {
    // Never let a maintenance sweep take the process down, and never swallow it.
    logger.error({ err }, 'Promise sweep failed')
  }
}

export function startPromiseRunner(): NodeJS.Timeout {
  return setInterval(sweep, INTERVAL_MS)
}
