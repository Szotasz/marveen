// CLAUDE_ROTATION_SWITCH_AT_PERCENT: the proactive switch threshold is a setting (default 90, 50..100), read at
// decision time through the source the IO layer registers (setRotationSwitchAtSource).
import { describe, it, expect, afterEach } from 'vitest'
import {
  decideRotationAction,
  candidateFromObservation,
  rotationSwitchAtPercent,
  rotationGate,
  idleProbeGate,
  setRotationSwitchAtSource,
  ROTATION_SWITCH_AT_DEFAULT,
  type ObservedWindow,
  type RotationCandidate,
} from '../claude-plan-rotation.js'
import { activeReadingNearLimit } from '../claude-plan-rotate-heartbeat.js'
import { getSettingDefinition, validateSettingValue } from '../config-registry.js'

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)
const NOW_S = NOW / 1000
const FAR = NOW_S + 3 * 3600 // well past nearResetMs
const candidates: RotationCandidate[] = [{ planId: 'other', freeFivePct: 100, freeSevenDayPct: 100 }]
const win = (usedPercent: number, status?: string): ObservedWindow => ({ usedPercent, resetsAt: FAR, ...(status ? { status } : {}) })
const decide = (five: ObservedWindow, seven?: ObservedWindow) =>
  decideRotationAction({ activePlanId: 'active', activeFiveHour: five, activeSevenDay: seven, candidates, nowMs: NOW })

afterEach(() => setRotationSwitchAtSource(() => ROTATION_SWITCH_AT_DEFAULT))

describe('CLAUDE_ROTATION_SWITCH_AT_PERCENT registry entry', () => {
  it('is an int, default 90, allowed 50..100, no restart', () => {
    const def = getSettingDefinition('CLAUDE_ROTATION_SWITCH_AT_PERCENT')!
    expect(def).toBeDefined()
    expect(def.type).toBe('int')
    expect(def.default).toBe(90)
    expect(def.requiresRestart).toBe(false)
    expect(validateSettingValue(def, 100).ok).toBe(true)
    expect(validateSettingValue(def, 50).ok).toBe(true)
    expect(validateSettingValue(def, 49).ok).toBe(false)
    expect(validateSettingValue(def, 101).ok).toBe(false)
  })
})

describe('default 90: behaviour unchanged', () => {
  it('no source registered -> 90 on both windows, probe gate 80 / 85', () => {
    expect(rotationSwitchAtPercent()).toBe(90)
    expect(rotationGate()).toMatchObject({ switchAtPercent: 90, switchAtSevenDayPercent: 90 })
    expect(idleProbeGate()).toEqual({ fiveHourPercent: 80, sevenDayPercent: 85 })
  })

  it('rotates at 90% (5h and 7d), not at 89%', () => {
    expect(decide(win(89)).action).toBe('no-pressure')
    expect(decide(win(90)).action).toBe('rotate')
    expect(decide(win(10), win(90)).action).toBe('rotate')
  })
})

describe('100: switch only when the window is used up', () => {
  it('no proactive switch at 95%, a switch at 100% and at rejected', () => {
    setRotationSwitchAtSource(() => 100)
    expect(decide(win(95)).action).toBe('no-pressure')
    expect(decide(win(10), win(95)).action).toBe('no-pressure')
    expect(decide(win(100)).action).toBe('rotate')
    expect(decide(win(40, 'rejected')).action).toBe('rotate')
    expect(decide(win(10), win(40, 'rejected')).action).toBe('rotate')
  })

  it('the derived probe gate moves with it (90 / 95), and a 95% 7d plan is still a candidate', () => {
    setRotationSwitchAtSource(() => 100)
    expect(idleProbeGate()).toEqual({ fiveHourPercent: 90, sevenDayPercent: 95 })
    expect(activeReadingNearLimit({ fiveHour: win(89) } as never, NOW)).toBe(false)
    expect(activeReadingNearLimit({ fiveHour: win(90) } as never, NOW)).toBe(true)
    expect(candidateFromObservation('p', { windows: { seven_day: win(95) } }, NOW)).not.toBeNull()
  })

  it('read at decision time: a changed value applies on the next call', () => {
    let v: unknown = 90
    setRotationSwitchAtSource(() => v)
    expect(decide(win(95)).action).toBe('rotate')
    v = 100
    expect(decide(win(95)).action).toBe('no-pressure')
  })
})

describe('an invalid value falls back to 90', () => {
  it.each([[0], [49], [101], [150], [92.5], ['abc'], [''], [null], [undefined], [NaN]])('%s -> 90', (value) => {
    setRotationSwitchAtSource(() => value)
    expect(rotationSwitchAtPercent()).toBe(90)
    expect(decide(win(90)).action).toBe('rotate')
  })

  it('a throwing source -> 90', () => {
    setRotationSwitchAtSource(() => { throw new Error('settings unreadable') })
    expect(rotationSwitchAtPercent()).toBe(90)
  })

  it('the probe gate never goes below 0 (lowest allowed value 50 -> 40 / 45)', () => {
    setRotationSwitchAtSource(() => 50)
    expect(idleProbeGate()).toEqual({ fiveHourPercent: 40, sevenDayPercent: 45 })
  })
})
