// PLANUSAGECAP1213: a plan's own usage cap (ClaudePlan.usageCapPercent). The owner asked for it on the Claude plans
// card: "meddig használhat egy előfizetést, pl. 90%-ig vagy a megadott értékig". The cap replaces the global switch
// threshold (ROTATION_GATE, 90%) for that plan, on both windows: rotation leaves it at the cap and never lands on it
// at/over the cap. Without a cap every number below must equal the pre-cap behaviour (the back-compat pins).
import { describe, it, expect } from 'vitest'
import {
  validUsageCapPercent, switchThresholds, nearLimitThresholds, candidateFromObservation, candidateHeadroom,
  hasSufficientHeadroom, decideRotationAction, ROTATION_GATE, IDLE_PROBE_GATE, type ObservedWindow,
} from '../claude-plan-rotation.js'
import { decideAndRecord, activeReadingNearLimit } from '../claude-plan-rotate-heartbeat.js'
import { reusesLastReading } from '../claude-plan-subagent-rotation.js'
import { validatePlan, usageCapFieldError, type ClaudePlan } from '../web/claude-plans.js'
import type { ClaudePlansState, ObservedPlanState } from '../web/claude-plans-state.js'
import { PROBE_SOURCE } from '../claude-plan-usage-probe.js'

const NOW = Date.UTC(2026, 11, 13, 20, 0, 0)
const NOW_S = NOW / 1000
const win = (usedPercent: number, inSec = 3 * 24 * 3600): ObservedWindow => ({ usedPercent, resetsAt: NOW_S + inSec })

describe('validUsageCapPercent', () => {
  it('accepts whole numbers 1..100 only', () => {
    for (const ok of [1, 50, 90, 100]) expect(validUsageCapPercent(ok)).toBe(ok)
    for (const bad of [0, 101, -5, 50.5, '50', null, undefined, Number.NaN]) expect(validUsageCapPercent(bad)).toBeNull()
  })
})

describe('thresholds: the cap replaces the global gate, no cap changes nothing', () => {
  it('no cap = ROTATION_GATE and IDLE_PROBE_GATE exactly', () => {
    expect(switchThresholds()).toEqual({ fiveHourPercent: ROTATION_GATE.switchAtPercent, sevenDayPercent: ROTATION_GATE.switchAtSevenDayPercent })
    expect(nearLimitThresholds()).toEqual({ fiveHourPercent: IDLE_PROBE_GATE.fiveHourPercent, sevenDayPercent: IDLE_PROBE_GATE.sevenDayPercent })
  })

  it('a cap of 50 switches at 50 on both windows, near-limit the same distance below (40 / 45)', () => {
    expect(switchThresholds(50)).toEqual({ fiveHourPercent: 50, sevenDayPercent: 50 })
    expect(nearLimitThresholds(50)).toEqual({ fiveHourPercent: 40, sevenDayPercent: 45 })
  })

  it('a cap above 90 never moves the near-limit zone above the global one; a tiny cap never below 0', () => {
    expect(nearLimitThresholds(98)).toEqual({ fiveHourPercent: IDLE_PROBE_GATE.fiveHourPercent, sevenDayPercent: IDLE_PROBE_GATE.sevenDayPercent })
    expect(nearLimitThresholds(3)).toEqual({ fiveHourPercent: 0, sevenDayPercent: 0 })
  })

  it('an invalid cap is ignored (the global gate applies)', () => {
    expect(switchThresholds(0)).toEqual(switchThresholds())
    expect(switchThresholds(250)).toEqual(switchThresholds())
  })
})

describe('the active plan is left at its own cap (decideRotationAction)', () => {
  const candidates = [{ planId: 'other', freeFivePct: 100, freeSevenDayPct: 100 }]
  it('7d at 55%: no pressure without a cap, rotate with a cap of 50', () => {
    const base = { activePlanId: 'hajni', activeFiveHour: win(10, 3600), activeSevenDay: win(55), candidates, nowMs: NOW }
    expect(decideRotationAction(base).action).toBe('no-pressure')
    expect(decideRotationAction({ ...base, activeCapPercent: 50 })).toMatchObject({ action: 'rotate', targetPlanId: 'other', trigger: '7d' })
  })

  it('5h at 60%: rotate with a cap of 50 (both windows are capped)', () => {
    const d = decideRotationAction({ activePlanId: 'hajni', activeFiveHour: win(60, 3600), activeSevenDay: win(20), candidates, nowMs: NOW, activeCapPercent: 50 })
    expect(d).toMatchObject({ action: 'rotate', trigger: '5h' })
  })

  it('a cap of 95 lets the plan run past the global 90%', () => {
    const d = decideRotationAction({ activePlanId: 'p', activeFiveHour: win(10, 3600), activeSevenDay: win(92), candidates, nowMs: NOW, activeCapPercent: 95 })
    expect(d.action).toBe('no-pressure')
  })
})

describe('a plan at/over its cap is never a target (candidateFromObservation)', () => {
  const obs = (five: number, seven: number) => ({ observedAt: NOW - 60_000, windows: { five_hour: win(five, 3600), seven_day: win(seven) } })

  it('7d at the cap excludes; below it the candidate carries the cap', () => {
    expect(candidateFromObservation('hajni', obs(5, 50), NOW, 50)).toBeNull()
    expect(candidateFromObservation('hajni', obs(5, 49), NOW, 50)).toMatchObject({ planId: 'hajni', capPercent: 50 })
  })

  it('5h: with a cap, at the cap excludes; without one only a spent window (100%) does, as before', () => {
    expect(candidateFromObservation('hajni', obs(60, 10), NOW, 50)).toBeNull()
    expect(candidateFromObservation('hajni', obs(60, 10), NOW)).not.toBeNull()
    expect(candidateFromObservation('hajni', obs(100, 10), NOW)).toBeNull()
  })

  it('without a cap the candidate is unchanged (no capPercent key)', () => {
    expect(candidateFromObservation('p', obs(10, 20), NOW)).not.toHaveProperty('capPercent')
  })
})

describe('headroom is measured up to the cap', () => {
  it('cap 50: 40% used is 10 points of headroom and sufficient; 46% is past the near-limit line (45)', () => {
    const at = (seven: number) => candidateFromObservation('hajni', { observedAt: NOW, windows: { five_hour: win(0, 3600), seven_day: win(seven) } }, NOW, 50)!
    expect(candidateHeadroom(at(40))).toBe(10)
    expect(hasSufficientHeadroom(at(40))).toBe(true)
    expect(candidateHeadroom(at(46))).toBe(4)
    expect(hasSufficientHeadroom(at(46))).toBe(false)
    // The same 46% on an uncapped plan is plenty.
    const free = candidateFromObservation('p', { observedAt: NOW, windows: { five_hour: win(0, 3600), seven_day: win(46) } }, NOW)!
    expect(hasSufficientHeadroom(free)).toBe(true)
  })

  it('no cap: the old min() of the two free percentages', () => {
    expect(candidateHeadroom({ planId: 'p', freeFivePct: 70, freeSevenDayPct: 40 })).toBe(40)
  })
})

describe('validatePlan / usageCapFieldError (the registry and the write routes)', () => {
  const raw = { id: 'pro', label: 'Pro', configDir: '/opt/claude-pro', planType: 'personal', channelsAllowed: true }
  it('a valid cap is kept, an invalid one is dropped on read (the plan stays usable)', () => {
    expect(validatePlan({ ...raw, usageCapPercent: 50 }, '/home/x')?.usageCapPercent).toBe(50)
    for (const bad of [0, 101, '50', 50.5]) {
      const p = validatePlan({ ...raw, usageCapPercent: bad }, '/home/x')
      expect(p, String(bad)).not.toBeNull()
      expect(p?.usageCapPercent, String(bad)).toBeUndefined()
    }
  })

  it('the write side refuses a bad cap, and lets absent / null / empty (= no cap) through', () => {
    expect(usageCapFieldError({})).toBeNull()
    expect(usageCapFieldError({ usageCapPercent: null })).toBeNull()
    expect(usageCapFieldError({ usageCapPercent: '' })).toBeNull()
    expect(usageCapFieldError({ usageCapPercent: 75 })).toBeNull()
    for (const bad of [0, 101, '75', 7.5, true]) expect(usageCapFieldError({ usageCapPercent: bad }), String(bad)).toMatch(/usageCapPercent/)
  })
})

describe('decideAndRecord wiring: the plans\' caps reach the decision', () => {
  function plan(over: Partial<ClaudePlan> = {}): ClaudePlan {
    return { id: 'pro', label: 'Pro', configDir: '/opt/claude-pro', planType: 'personal', channelsAllowed: true, ...over }
  }
  const reading = (five: number, seven: number) => ({ source: 'probe', fiveHour: win(five, 3600), sevenDay: win(seven) })
  const state = (extra: Record<string, ObservedPlanState> = {}): ClaudePlansState => ({ activePlanByAgent: { marveen: 'hajni' }, plans: extra })

  it('the active plan\'s cap: 7d at 60% rotates with cap 50, stays quiet without', () => {
    const plans = [plan({ id: 'hajni', label: 'Hajni', configDir: '/opt/h', usageCapPercent: 50 }), plan({ id: 'peti', label: 'Peti', configDir: '/opt/p' })]
    const capped = decideAndRecord({ agentId: 'marveen', plans, state: state(), activeReading: reading(10, 60), nowMs: NOW })
    expect(capped.printLine).toMatch(/^ROTATE agent=marveen target=peti .*trigger=7d/)
    const uncapped = decideAndRecord({ agentId: 'marveen', plans: [{ ...plans[0], usageCapPercent: undefined }, plans[1]], state: state(), activeReading: reading(10, 60), nowMs: NOW })
    expect(uncapped.printLine).toBeNull()
  })

  it('a target\'s cap: the only other plan over its cap leaves NO_ALTERNATIVE', () => {
    const plans = [plan({ id: 'hajni', label: 'Hajni', configDir: '/opt/h' }), plan({ id: 'peti', label: 'Peti', configDir: '/opt/p', usageCapPercent: 50 })]
    const peti: ObservedPlanState = { observedAt: NOW - 60_000, source: PROBE_SOURCE, windows: { five_hour: win(5, 3600), seven_day: win(55) } }
    const r = decideAndRecord({ agentId: 'marveen', plans, state: state({ peti }), activeReading: reading(10, 95), nowMs: NOW })
    expect(r.printLine).toMatch(/^NO_ALTERNATIVE agent=marveen /)
  })
})

describe('near-limit probing follows the cap', () => {
  it('activeReadingNearLimit: 7d at 46% is near with cap 50, not without', () => {
    const r = { source: 'probe', fiveHour: win(5, 3600), sevenDay: win(46) }
    expect(activeReadingNearLimit(r, NOW)).toBe(false)
    expect(activeReadingNearLimit(r, NOW, 50)).toBe(true)
  })

  it('sub-agents: a fresh quiet reading is reused without a cap, re-measured when it is near the cap', () => {
    const obs: ObservedPlanState = { observedAt: NOW - 60_000, source: PROBE_SOURCE, windows: { five_hour: win(5, 3600), seven_day: win(46) } }
    expect(reusesLastReading(obs, NOW)).toBe(true)
    expect(reusesLastReading(obs, NOW, 50)).toBe(false)
  })
})
