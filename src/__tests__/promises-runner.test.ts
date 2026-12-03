// Promise log v1: the once-a-minute runner (src/web/promise-runner.ts) and its wiring in src/web.ts.
//
// The clock is fake and the runner's collaborators are doubles: db.ts would open the
// real store, and the sweep itself is promises-sweep.test.ts's subject. What is under
// test here is the schedule (nothing at import, nothing at start, one tick a minute),
// what each tick passes, and that one failure neither stops the interval nor is
// swallowed. src/web.ts imports most of the dashboard, so its wiring is read as text.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const handle = { fake: 'the current database handle' }
const fake = {
  handle,
  getDb: vi.fn(),
  createAgentMessage: vi.fn(),
  sweepPromises: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}
vi.mock('../db.js', () => ({ getDb: fake.getDb, createAgentMessage: fake.createAgentMessage }))
vi.mock('../promises.js', () => ({ sweepPromises: fake.sweepPromises }))
vi.mock('../logger.js', () => ({ logger: fake.logger }))

const RUNNER_SOURCE = join(__dirname, '..', 'web', 'promise-runner.ts')
const WEB_SOURCE = join(__dirname, '..', 'web.ts')

/** A fresh copy of the runner module, so "at import" means at import every time. */
const importRunner = async (): Promise<typeof import('../web/promise-runner.js')> => {
  vi.resetModules()
  return import('../web/promise-runner.js')
}

beforeEach(() => {
  vi.useFakeTimers()
  // Half a second past the minute, so that an un-floored "now" would be visible in the assertions.
  vi.setSystemTime(new Date('2026-11-29T12:00:00.500Z'))
  fake.getDb.mockReset().mockReturnValue(fake.handle)
  fake.createAgentMessage.mockReset()
  fake.sweepPromises.mockReset()
  fake.logger.error.mockReset()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('startPromiseRunner', () => {
  it('runner_ticks_once_per_minute', async () => {
    // Importing the module allocates no timer and runs no sweep: there is no timer at import, no immediate first
    // run, and no initial setTimeout either.
    const runner = await importRunner()
    expect(vi.getTimerCount()).toBe(0)
    expect(fake.sweepPromises).not.toHaveBeenCalled()
    expect(fake.getDb).not.toHaveBeenCalled()
    const source = readFileSync(RUNNER_SOURCE, 'utf8')
    expect(source.match(/setInterval\(/g)).toHaveLength(1)
    expect(source).not.toMatch(/setTimeout\(/)

    const started = Date.now()
    const interval = runner.startPromiseRunner()
    expect(vi.getTimerCount()).toBe(1) // exactly one interval...
    expect(interval).toBeTypeOf('object') // ...and the handle comes back to the caller
    // Starting it runs nothing either: the first tick is a minute in.
    expect(fake.sweepPromises).not.toHaveBeenCalled()

    vi.advanceTimersByTime(59_999)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(0) // zero: one millisecond short
    vi.advanceTimersByTime(1)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(1) // one: at 60 000 ms
    vi.advanceTimersByTime(60_000)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(2) // two: at 120 000 ms

    // Each tick sweeps the CURRENT database handle with the clock in whole seconds, through the dashboard's own
    // queue writer -- the same function object every time.
    const secondsAt = (ms: number) => Math.floor((started + ms) / 1000)
    expect(fake.sweepPromises.mock.calls).toEqual([
      [fake.handle, secondsAt(60_000), fake.createAgentMessage],
      [fake.handle, secondsAt(120_000), fake.createAgentMessage],
    ])
    for (const [db, now, send] of fake.sweepPromises.mock.calls) {
      expect(db).toBe(fake.handle)
      expect(Number.isInteger(now), `now = ${String(now)}`).toBe(true)
      expect(now).not.toBe((started + 60_000) / 1000) // floored, not the raw clock
      expect(send).toBe(fake.createAgentMessage)
    }

    // "Current" means asked for on every tick: a handle that changes between ticks is seen at the next one.
    const reopened = { fake: 'a database reopened since the last tick' }
    fake.getDb.mockReturnValue(reopened)
    vi.advanceTimersByTime(60_000)
    expect(fake.getDb).toHaveBeenCalledTimes(3)
    expect(fake.sweepPromises.mock.calls[2]).toEqual([reopened, secondsAt(180_000), fake.createAgentMessage])

    // The ticks allocated nothing else, and the returned handle is the one that stops it.
    expect(vi.getTimerCount()).toBe(1)
    clearInterval(interval)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(600_000)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(3)
    expect(fake.logger.error).not.toHaveBeenCalled()
  })

  it('runner_keeps_ticking_after_error', async () => {
    const runner = await importRunner()
    const interval = runner.startPromiseRunner()
    const failure = new Error('SQLITE_BUSY: database is locked')

    // First tick: the sweep throws. It is logged, once, and it does not escape the tick.
    fake.sweepPromises.mockImplementationOnce(() => { throw failure })
    expect(() => vi.advanceTimersByTime(60_000)).not.toThrow()
    expect(fake.sweepPromises).toHaveBeenCalledTimes(1)
    expect(fake.logger.error).toHaveBeenCalledTimes(1)
    const [fields, message] = fake.logger.error.mock.calls[0] as [Record<string, unknown>, string]
    expect(fields.err).toBe(failure)
    expect(message).toMatch(/promise/i)

    // The interval survived the failure...
    expect(vi.getTimerCount()).toBe(1)

    // ...and the second tick runs the sweep again.
    vi.advanceTimersByTime(60_000)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(2)
    expect(fake.sweepPromises.mock.calls[1]).toEqual([fake.handle, Math.floor(Date.now() / 1000), fake.createAgentMessage])
    expect(fake.logger.error).toHaveBeenCalledTimes(1)

    // A failure before the sweep even starts (the handle cannot be read) is caught the same way, and the loop lives on.
    fake.getDb.mockImplementationOnce(() => { throw new Error('database not open') })
    vi.advanceTimersByTime(60_000)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(2) // nothing to sweep without a handle...
    expect(fake.logger.error).toHaveBeenCalledTimes(2) // ...so it is logged, and not forgotten
    vi.advanceTimersByTime(60_000)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(3)

    // Clearing the returned interval stops the ticks.
    clearInterval(interval)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(600_000)
    expect(fake.sweepPromises).toHaveBeenCalledTimes(3)
  })
})

describe('wiring in src/web.ts', () => {
  it('runner_is_wired_and_stopped_with_dashboard', () => {
    const lines = readFileSync(WEB_SOURCE, 'utf8').split('\n')
    const trimmed = lines.map((line) => line.trim())
    const only = (exact: string): number => {
      const hits = trimmed.flatMap((line, i) => (line === exact ? [i] : []))
      expect(hits, `lines equal to: ${exact}`).toHaveLength(1)
      return hits[0]
    }

    // Imported once, each.
    only(`import { tryHandlePromises } from './web/routes/promises.js'`)
    only(`import { startPromiseRunner } from './web/promise-runner.js'`)

    // The promise router is dispatched: awaited, right after the notes route, and returning on a handled request.
    const notes = only('if (await tryHandleNotes(routeCtx)) return')
    const promises = only('if (await tryHandlePromises(routeCtx)) return')
    expect(promises).toBe(notes + 1)

    // The runner starts once, under the same servicesOff gate as the schedule runner and next to it: a WEB_ONLY or
    // second instance (servicesOff) never starts it.
    const schedule = only('const scheduleInterval = servicesOff ? undefined : startScheduleRunner()')
    const start = only('const promiseInterval = servicesOff ? undefined : startPromiseRunner()')
    expect(start).toBeGreaterThan(schedule)
    expect(start - schedule).toBeLessThanOrEqual(8)

    // server.close clears that same handle, inside the close override, next to the schedule runner's.
    const closeStart = lines.findIndex((line) => line.startsWith('  server.close = (cb'))
    const closeEnd = only('return origClose(cb)')
    expect(closeStart).toBeGreaterThan(0)
    const scheduleClear = only('clearInterval(scheduleInterval)')
    const clear = only('clearInterval(promiseInterval)')
    expect(clear).toBe(scheduleClear + 1)
    expect(clear).toBeGreaterThan(closeStart)
    expect(clear).toBeLessThan(closeEnd)

    // The sweep itself lives in the runner module: web.ts neither sweeps on its own nor writes these reminders.
    const web = lines.join('\n')
    expect(web).not.toMatch(/sweepPromises/)
    expect(web.match(/tryHandlePromises\(/g)).toHaveLength(1)
    expect(web.match(/startPromiseRunner\(\)/g)).toHaveLength(1)
  })
})
