// With Claude plan rotation on, usage-collect.py's `claude` entry is an estimate without windows, and the quota
// gate went blind ("Quota gate is blind", FAIL OPEN). The rotation side-car (store/claude-plans-state.json)
// measures every plan in use; src/quota-snapshot.ts lets those readings stand in, and only when they are real and
// fresh. Everything else keeps today's behaviour.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readQuotaSnapshot, snapshotFromPlansState, PLANS_STATE_SOURCE } from '../quota-snapshot.js'
import { decideQuotaAction, quotaBlindness } from '../quota-gate.js'
import { PLAN_ID_ALLOWED } from '../web/claude-plans.js'
import type { ClaudePlansState } from '../web/claude-plans-state.js'

const NOW = Date.parse('2026-11-25T15:30:00Z')
const MIN = 60_000
const resets = NOW / 1000 + 3 * 3600

function plan(observedAgoMin: number, fiveHour: number, source = 'probe') {
  return { observedAt: NOW - observedAgoMin * MIN, source, windows: { five_hour: { usedPercent: fiveHour, resetsAt: resets }, seven_day: { usedPercent: 40, resetsAt: resets + 86400 } } }
}

function state(extra: Partial<ClaudePlansState> = {}): ClaudePlansState {
  return {
    activePlanByAgent: { 'etelka-ai': 'a' },
    plans: { a: plan(5, 30), b: plan(3, 91), c: plan(1, 10) },
    fleet: { fleetPlanId: 'b', rotatedAt: NOW - 60 * MIN, outcome: 'rotated', restarted: [], failed: [], notRunning: [], line: '' },
    ...extra,
  }
}

describe('snapshotFromPlansState', () => {
  it('every plan in use, the fleet\'s and each agent\'s, keyed by plan; the oldest observation dates it', () => {
    const snap = snapshotFromPlansState(state(), NOW)!
    expect(snap.source).toBe(PLANS_STATE_SOURCE)
    expect(Object.keys(snap.windows!).sort()).toEqual(['a:five_hour', 'a:seven_day', 'b:five_hour', 'b:seven_day'])   // c is not in use
    expect(snap.windows!['b:five_hour']).toEqual({ used_percent: 91, resets_at: resets })
    expect(snap.generatedAtMs).toBe(NOW - 5 * MIN)   // plans-state-oldest
    expect(quotaBlindness(snap, NOW)).toBeNull()
    // the fleet's plan at 91%: background work waits, the owner's does not
    expect(decideQuotaAction({ snapshot: snap, nowMs: NOW, workClass: 'background' })).toMatchObject({ action: 'defer', pressure: 91 })
    expect(decideQuotaAction({ snapshot: snap, nowMs: NOW, workClass: 'owner-facing' }).action).toBe('run')
  })

  it('null (today\'s behaviour) when it cannot see the whole pool', () => {
    expect(snapshotFromPlansState({ activePlanByAgent: {}, plans: { a: plan(1, 50) } }, NOW)).toBeNull()   // nothing in use
    expect(snapshotFromPlansState(state({ activePlanByAgent: { 'etelka-ai': 'missing' } }), NOW)).toBeNull()
    expect(snapshotFromPlansState(state({ plans: { a: plan(5, 30), b: { ...plan(3, 91), windows: {} } } }), NOW)).toBeNull()
    expect(snapshotFromPlansState(state({ plans: { a: plan(5, 30), b: { ...plan(3, 91), observedAt: 0 } } }), NOW)).toBeNull()   // a failed first probe
    expect(snapshotFromPlansState(state({ plans: { a: plan(5, 30), b: plan(3, 91, 'estimate') } }), NOW)).toBeNull()   // plans-state-trusted-source
    expect(snapshotFromPlansState(state({ plans: { a: plan(25, 30), b: plan(3, 91) } }), NOW)).toBeNull()   // plans-state-fresh: one plan 25 min old
  })
})

describe('readQuotaSnapshot', () => {
  let dir = ''
  let file = ''
  const usage = (claude: object, agoMin = 1) => writeFileSync(file, JSON.stringify({ generated_at: new Date(NOW - agoMin * MIN).toISOString(), claude }))
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'qsnap-')); file = join(dir, 'usage-latest.json') })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('a trusted usage-latest.json reading is used as it is; the side-car is not read', () => {
    usage({ source: 'authoritative', windows: { five_hour: { used_percent: 12, resets_at: resets } } })
    const snap = readQuotaSnapshot(file, NOW, () => { throw new Error('must not be read') })!
    expect(snap.source).toBe('authoritative')
    for (const source of ['Authoritative', 'authoritative_cached', 'ratelimit_headers']) {
      usage({ source, windows: { five_hour: { used_percent: 12, resets_at: resets } } })
      expect(readQuotaSnapshot(file, NOW, () => state())!.source).toBe(source)   // usable plan readings do not replace it
    }
  })

  it('one session\'s reading (mod, statusline) gives way to the readings of every plan in use', () => {
    const own = { activePlanByAgent: { marveen: 'a', scout: 'b' }, plans: { a: plan(5, 21), b: plan(3, 95) }, fleet: undefined }
    for (const source of ['mod', 'statusline', 'Mod']) {
      usage({ source, windows: { five_hour: { used_percent: 21, resets_at: resets } } })
      const snap = readQuotaSnapshot(file, NOW, () => state(own), () => false)!
      expect(snap.source).toBe(PLANS_STATE_SOURCE)
      expect(decideQuotaAction({ snapshot: snap, nowMs: NOW, workClass: 'background' })).toMatchObject({ action: 'defer', pressure: 95 })
      // no plan in use, one plan's reading too old, or no readable side-car: the session's own reading stands, trusted
      const unusable = [
        () => state({ ...own, activePlanByAgent: {} }),
        () => state({ ...own, plans: { a: plan(5, 21), b: plan(25, 95) } }),
        () => { throw new Error('unreadable') },
      ]
      for (const plansState of unusable) {
        const kept = readQuotaSnapshot(file, NOW, plansState)!
        expect(kept.source).toBe(source)
        expect(decideQuotaAction({ snapshot: kept, nowMs: NOW, workClass: 'background' })).toMatchObject({ action: 'run', pressure: 21 })
      }
    }
  })

  describe('a main agent without a recorded plan: its own session\'s reading counts beside the plans in use', () => {
    const scoutOnly = (fiveHour: number) => () => state({ activePlanByAgent: { scout: 'b' }, plans: { b: plan(3, fiveHour) }, fleet: undefined })
    const session = (source: string, fiveHour: number, agoMin?: number) => usage({ source, windows: { five_hour: { used_percent: fiveHour, resets_at: resets } } }, agoMin)
    const read = (plansState: () => ClaudePlansState, noPlan = true) => readQuotaSnapshot(file, NOW, plansState, () => noPlan)!
    const background = (snapshot: ReturnType<typeof read>) => decideQuotaAction({ snapshot, nowMs: NOW, workClass: 'background' })

    it.each(['mod', 'statusline', 'Mod'])('%s: the most loaded of the two decides, whichever it is', source => {
      session(source, 95)
      const snap = read(scoutOnly(20))
      expect(snap.source).toBe(PLANS_STATE_SOURCE)
      expect(Object.keys(snap.windows!).sort()).toEqual(['b:five_hour', 'b:seven_day', 'own session:five_hour'])
      expect(background(snap)).toMatchObject({ action: 'defer', pressure: 95 })
      session(source, 20)
      expect(background(read(scoutOnly(95)))).toMatchObject({ action: 'defer', pressure: 95 })
      session(source, 20)
      expect(background(read(scoutOnly(30)))).toMatchObject({ action: 'run', pressure: 40 })
    })

    it('a plan of any allowed id keeps its own windows beside the session\'s', () => {
      const prefix = 'own session'
      expect(PLAN_ID_ALLOWED.test(prefix)).toBe(false)
      for (const id of ['session', 'own-session', 'ownsession']) {
        expect(PLAN_ID_ALLOWED.test(id)).toBe(true)
        session('mod', 20)
        const snap = read(() => state({ activePlanByAgent: { scout: id }, plans: { [id]: plan(3, 95) }, fleet: undefined }))
        expect(Object.keys(snap.windows!).sort()).toEqual([`${id}:five_hour`, `${id}:seven_day`, `${prefix}:five_hour`].sort())
        expect(background(snap)).toMatchObject({ action: 'defer', pressure: 95 })
      }
    })

    it('dated by the older of the two', () => {
      session('mod', 50, 1)
      expect(read(scoutOnly(20)).generatedAtMs).toBe(NOW - 3 * MIN)
      session('mod', 50, 9)
      expect(read(scoutOnly(20)).generatedAtMs).toBe(NOW - 9 * MIN)
    })

    it('a stale reading, or one without a time, does not join', () => {
      session('mod', 95, 20)
      expect(background(read(scoutOnly(20)))).toMatchObject({ action: 'defer', pressure: 95 })   // exactly the bound: still counts
      session('mod', 95, 21)
      expect(read(scoutOnly(20))).toEqual(snapshotFromPlansState(scoutOnly(20)(), NOW))
      writeFileSync(file, JSON.stringify({ claude: { source: 'mod', windows: { five_hour: { used_percent: 95, resets_at: resets } } } }))
      expect(read(scoutOnly(20))).toEqual(snapshotFromPlansState(scoutOnly(20)(), NOW))
    })

    it('with a recorded plan for the main agent, or when that cannot be told, the plans in use stand alone', () => {
      session('mod', 95)
      expect(read(scoutOnly(20), false)).toEqual(snapshotFromPlansState(scoutOnly(20)(), NOW))
    })

    it('an estimate never joins', () => {
      session('estimate', 95)
      expect(read(scoutOnly(20))).toEqual(snapshotFromPlansState(scoutOnly(20)(), NOW))
    })

    it('by default the side-car on disk says whether the main agent has a plan', () => {
      const src = readFileSync(new URL('../quota-snapshot.ts', import.meta.url), 'utf-8')
      expect(src).toContain('  mainHasNoPlan: () => boolean = () => surelyNoRecordedPlan(MAIN_AGENT_ID),\n')
    })
  })

  it('rotation: an estimate gives way to the fresh per-plan readings, else it goes through unchanged', () => {
    usage({ source: 'estimate' })
    expect(readQuotaSnapshot(file, NOW, () => state())!.source).toBe(PLANS_STATE_SOURCE)   // plans-state-fallback
    const blind = readQuotaSnapshot(file, NOW, () => state({ plans: {} }))!
    expect(blind.source).toBe('estimate')
    expect(quotaBlindness(blind, NOW)).toBe('untrusted-source')
    expect(readQuotaSnapshot(file, NOW, () => { throw new Error('unreadable') })!.source).toBe('estimate')
    expect(readQuotaSnapshot(join(dir, 'none.json'), NOW, () => state())).toBeNull()   // no collector: unchanged, no snapshot
  })
})
