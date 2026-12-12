import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shouldHoldRespawnAfterWake } from '../web/channel-monitor.js'
import {
  lastWakeAtMs,
  recordClockSample,
  resetSleepWakeDetectorForTest,
  setWakeProbeForTest,
  startSleepWakeDetector,
} from '../web/sleep-wake-detector.js'

// KEEPALIVEWAKE1207: on a laptop install 32 of 33 main respawns fired within
// 1 s of a wake, because the keepalive probe was suspended during the sleep and
// the monitor judged the file before the probe had its turn.

const GRACE = 10 * 60 * 1000

describe('shouldHoldRespawnAfterWake', () => {
  it('holds when the poller is alive, the sleep explains the age, and the wake is fresh', () => {
    expect(shouldHoldRespawnAfterWake({ pollerAlive: true, staleDueToSleep: true, msSinceWake: 1_000, graceMs: GRACE })).toBe(true)
  })

  it('does not hold once the grace has passed (a real deafness after wake still recovers)', () => {
    expect(shouldHoldRespawnAfterWake({ pollerAlive: true, staleDueToSleep: true, msSinceWake: GRACE, graceMs: GRACE })).toBe(false)
  })

  it('does not hold when the poller is dead, sleep or not', () => {
    expect(shouldHoldRespawnAfterWake({ pollerAlive: false, staleDueToSleep: true, msSinceWake: 1_000, graceMs: GRACE })).toBe(false)
  })

  it('does not hold when no sleep explains the staleness', () => {
    expect(shouldHoldRespawnAfterWake({ pollerAlive: true, staleDueToSleep: false, msSinceWake: 1_000, graceMs: GRACE })).toBe(false)
  })

  it('does not hold when the wake time is unknown or in the future', () => {
    expect(shouldHoldRespawnAfterWake({ pollerAlive: true, staleDueToSleep: true, msSinceWake: null, graceMs: GRACE })).toBe(false)
    expect(shouldHoldRespawnAfterWake({ pollerAlive: true, staleDueToSleep: true, msSinceWake: -5_000, graceMs: GRACE })).toBe(false)
  })
})

describe('lastWakeAtMs', () => {
  afterEach(() => resetSleepWakeDetectorForTest())

  it('is null before any wake and returns the latest recorded wake', () => {
    resetSleepWakeDetectorForTest()
    expect(lastWakeAtMs()).toBeNull()
    const t0 = 1_800_000_000_000
    // Linux-style proof: the wall clock runs ahead of the monotonic one.
    setWakeProbeForTest({ platform: 'linux', lastWakeMs: () => null })
    startSleepWakeDetector()
    recordClockSample(t0, 0)
    recordClockSample(t0 + 30 * 60_000, 15_000)
    expect(lastWakeAtMs()).toBe(t0 + 30 * 60_000)
  })
})

describe('checkMainKeepaliveStaleness wiring', () => {
  const src = readFileSync(join(__dirname, '../web/channel-monitor.ts'), 'utf-8')
  const fnStart = src.indexOf('function checkMainKeepaliveStaleness')
  const fnEnd = src.indexOf('\nfunction ', fnStart + 1)
  const body = src.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined)

  it('consults the post-wake hold after the staleness decision and before the loop breaker and the respawn', () => {
    const decision = body.indexOf('shouldRespawnForStaleKeepalive(')
    const hold = body.indexOf('shouldHoldRespawnAfterWake(')
    const loop = body.indexOf('decideKeepaliveLoop(')
    const respawn = body.indexOf('respawnMarveenSessionFresh(')
    expect(hold).toBeGreaterThan(decision)
    expect(hold).toBeLessThan(loop)
    expect(hold).toBeLessThan(respawn)
  })
})
