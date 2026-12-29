// PR2b: readClaudePlansState(), the reader for store/claude-plans-state.json.
// PR2c: writeClaudePlansState() + the pure recordObservation()/applyRotation()
// transitions, finalizing the schema per design decision #1 (2026-09-12):
// activePlanId -> activePlanByAgent, keyed by agent id.
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const tmpRoot = mkdtempSync(join(tmpdir(), 'marveen-claude-plans-state-test-'))

vi.mock('../config.js', () => ({ PROJECT_ROOT: tmpRoot }))

const {
  readClaudePlansState,
  writeClaudePlansState,
  recordObservation,
  applyRotation,
  recordPlanObservation,
  recordFleetRotation,
  patchGroups,
  CLAUDE_PLANS_STATE_PATH,
} = await import('../web/claude-plans-state.js')

describe('readClaudePlansState', () => {
  it('returns an empty state when the file does not exist', () => {
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  it('returns an empty state on unparseable JSON', () => {
    mkdirSync(join(tmpRoot, 'store'), { recursive: true })
    writeFileSync(CLAUDE_PLANS_STATE_PATH, 'not json')
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  it('returns an empty state when the JSON is not an object (array, null, primitive)', () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, '[]')
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
    writeFileSync(CLAUDE_PLANS_STATE_PATH, 'null')
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
    writeFileSync(CLAUDE_PLANS_STATE_PATH, '"pro"')
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  it('reads a well-formed snapshot back verbatim', () => {
    const snapshot = {
      activePlanByAgent: { marveen: 'pro', devy: 'team' },
      plans: {
        pro: { observedAt: 1_700_000_000_000, source: 'authoritative', windows: { five_hour: { usedPercent: 42, resetsAt: 1_700_010_000 } } },
        team: { observedAt: 1_699_000_000_000, source: 'authoritative_cached', windows: {} },
      },
    }
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify(snapshot))
    expect(readClaudePlansState()).toEqual(snapshot)
  })

  it('defaults a missing/bad-typed activePlanByAgent or plans key rather than throwing', () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: 42, plans: 'nope' }))
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })

    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({}))
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  it('drops activePlanByAgent when any value is not a string', () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: { marveen: 42 }, plans: {} }))
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
  })

  // PLANROTATEDEADLOCK1115 P5: every writer goes through this reader first (the old task's script too), so a field it
  // drops is lost on the next write: the rotation guard and the once-only notice would be forgotten.
  it('keeps the backend record\'s lastRotationAt and retiredTaskNoticeAt; a non-number is dropped', () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: {}, plans: {}, backend: { lastRotationAt: 1_800_000_000_000, retiredTaskNoticeAt: 1_800_000_060_000 } }))
    expect(readClaudePlansState().backend).toEqual({ lastRotationAt: 1_800_000_000_000, retiredTaskNoticeAt: 1_800_000_060_000 })
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: {}, plans: {}, backend: { lastRotationAt: 'soon', retiredTaskNoticeAt: null } }))
    expect(readClaudePlansState().backend).toBeUndefined()
  })
})

describe('writeClaudePlansState', () => {
  it('creates store/ and writes the file atomically (readable back)', () => {
    const state = { activePlanByAgent: { marveen: 'pro' }, plans: {} }
    writeClaudePlansState(state)
    expect(JSON.parse(readFileSync(CLAUDE_PLANS_STATE_PATH, 'utf8'))).toEqual(state)
    expect(readClaudePlansState()).toEqual(state)
  })

  it('leaves no .tmp file behind after a successful write', () => {
    writeClaudePlansState({ activePlanByAgent: {}, plans: {} })
    const leftovers = readdirSync(join(tmpRoot, 'store')).filter((f: string) => f.includes('.tmp'))
    expect(leftovers).toEqual([])
  })
})

describe('recordObservation', () => {
  it('sets the agent active on the plan and records its window snapshot', () => {
    const before = { activePlanByAgent: {}, plans: {} }
    const observed = { observedAt: 123, source: 'authoritative', windows: { five_hour: { usedPercent: 10, resetsAt: 456 } } }
    const after = recordObservation(before, 'marveen', 'pro', observed)
    expect(after).toEqual({ activePlanByAgent: { marveen: 'pro' }, plans: { pro: observed } })
  })

  it('does not mutate the input state (pure)', () => {
    const before = { activePlanByAgent: { marveen: 'pro' }, plans: { pro: { observedAt: 1, source: 'x', windows: {} } } }
    const snapshot = JSON.parse(JSON.stringify(before))
    recordObservation(before, 'marveen', 'pro', { observedAt: 2, source: 'y', windows: {} })
    expect(before).toEqual(snapshot)
  })

  it('leaves other agents and other plans untouched', () => {
    const before = {
      activePlanByAgent: { marveen: 'pro', devy: 'team' },
      plans: { team: { observedAt: 1, source: 'authoritative', windows: {} } },
    }
    const after = recordObservation(before, 'marveen', 'pro', { observedAt: 2, source: 'authoritative', windows: {} })
    expect(after.activePlanByAgent.devy).toBe('team')
    expect(after.plans.team).toEqual(before.plans.team)
  })
})

describe('applyRotation', () => {
  it('points the agent at the target plan, leaving plans untouched', () => {
    const before = { activePlanByAgent: { marveen: 'pro' }, plans: { pro: { observedAt: 1, source: 'x', windows: {} } } }
    const after = applyRotation(before, 'marveen', 'team')
    expect(after.activePlanByAgent).toEqual({ marveen: 'team' })
    expect(after.plans).toEqual(before.plans)
  })

  it('adds a fresh entry for an agent with no prior active plan (the bootstrap case)', () => {
    const before = { activePlanByAgent: {}, plans: {} }
    const after = applyRotation(before, 'marveen', 'pro')
    expect(after.activePlanByAgent).toEqual({ marveen: 'pro' })
  })

  it('does not mutate the input state (pure)', () => {
    const before = { activePlanByAgent: { marveen: 'pro' }, plans: {} }
    const snapshot = JSON.parse(JSON.stringify(before))
    applyRotation(before, 'marveen', 'team')
    expect(before).toEqual(snapshot)
  })
})

describe('fleet record (CLAUDE_ROTATION_FLEET)', () => {
  const fleet = {
    fleetPlanId: 'team', rotatedAt: 1, outcome: 'rotated' as const,
    restarted: ['a'], failed: [], notRunning: [], line: 'FLEET_ROTATE plan=team',
  }
  const obs = { observedAt: 2, source: 'probe', windows: {} }

  it('round-trips through write/read', () => {
    writeClaudePlansState(recordFleetRotation({ activePlanByAgent: {}, plans: {} }, fleet))
    expect(readClaudePlansState().fleet).toEqual(fleet)
  })

  it('a skipped leg with no known fleet plan is read back too, so its line is still reported', () => {
    const skipped = { ...fleet, outcome: 'skipped' as const, line: 'FLEET_SKIPPED plan=team' }
    writeClaudePlansState(recordFleetRotation({ activePlanByAgent: {}, plans: {} }, skipped))
    expect(readClaudePlansState().fleet).toEqual({ ...skipped, fleetPlanId: null })
  })

  it('survives every other transition (observation, rotation)', () => {
    const s0 = recordFleetRotation({ activePlanByAgent: {}, plans: {} }, fleet)
    expect(recordPlanObservation(s0, 'x', obs).fleet).toEqual(fleet)
    expect(recordObservation(s0, 'main', 'x', obs).fleet).toEqual(fleet)
    expect(applyRotation(s0, 'main', 'x').fleet).toEqual(fleet)
  })

  it('a malformed fleet key is dropped, not fatal', () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ activePlanByAgent: {}, plans: {}, fleet: 'nope' }))
    expect(readClaudePlansState()).toEqual({ activePlanByAgent: {}, plans: {} })
  })
})

describe('group switches (QUOTAROTGROUP1223)', () => {
  const move = {
    from: 'a', target: 'b', startedAt: 1, expiresAt: 2, phase: 'bulk' as const, deferrals: 1, fails: 1,
    members: { iris: 'moved' as const, zara: 'waiting' as const, dani: 'failed' as const, geri: 'dropped' as const }, moving: 'zara',
  }
  const groups = { moves: [move], failedTargets: { c: 3 }, failedMembers: { dani: 5 }, movedAt: { iris: 4 }, notices: { a: ['full||'] } }
  const base = { activePlanByAgent: {}, plans: {} }

  it('every part comes back from the disk as it was written', () => {
    writeClaudePlansState(patchGroups(base, groups))
    expect(readClaudePlansState()).toEqual({ ...base, groups })
  })

  it('survives every other transition', () => {
    const s = patchGroups(base, groups)
    expect(applyRotation(s, 'main', 'x').groups).toEqual(groups)
    expect(recordPlanObservation(s, 'x', { observedAt: 2, source: 'probe', windows: {} }).groups).toEqual(groups)
  })

  it('a patch replaces only its own part; an emptied part goes, and the last one takes the key with it', () => {
    let s = patchGroups(patchGroups(base, groups), { moves: [], failedTargets: { d: 9 } })
    expect(s.groups).toEqual({ failedTargets: { d: 9 }, failedMembers: { dani: 5 }, movedAt: { iris: 4 }, notices: { a: ['full||'] } })
    s = patchGroups(s, { failedTargets: {}, failedMembers: {}, movedAt: undefined, notices: {} })
    expect('groups' in s).toBe(false)
  })

  it.each([
    ['a member state it does not know', { ...move, members: { iris: 'gone' } }],
    ['no phase', { ...move, phase: undefined }],
    ['no time to end', { ...move, expiresAt: 'soon' }],
    ['no members', { ...move, members: null }],
  ])('a damaged move is left out, the rest stays: %s', (_l, damaged) => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ ...base, groups: { ...groups, moves: [damaged, move] } }))
    expect(readClaudePlansState().groups).toEqual(groups)
  })

  it('damaged values in the other parts are left out one by one', () => {
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ ...base, groups: { moves: 7, failedTargets: { b: 'x', c: 3 }, failedMembers: { x: 'y', z: 6 }, movedAt: [], notices: { a: 'x', b: ['y'] } } }))
    expect(readClaudePlansState().groups).toEqual({ failedTargets: { c: 3 }, failedMembers: { z: 6 }, notices: { b: ['y'] } })
    writeFileSync(CLAUDE_PLANS_STATE_PATH, JSON.stringify({ ...base, groups: 'nope' }))
    expect(readClaudePlansState()).toEqual(base)
  })
})
