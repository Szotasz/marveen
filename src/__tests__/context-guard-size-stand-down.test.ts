// CGUARDSTANDDOWN1221: a size handoff sequence stands down, without a restart,
// when the context has since been measured well below the threshold.
//
// Measured 2026-12-21 (dani, store/dashboard.log and the session transcript):
//   00:24:42 acting request-handoff, "act threshold (96% >= 90%)"
//   01:05:13 pane still busy far past the handoff deadline, background work running
//   01:18:50 compact_boundary, trigger auto, preTokens 356202, postTokens 34247
//   01:55:13 acting restart, "handoff written but STALE (~90m of work after it) --
//            background-work-cap: held 90m ... the restart KILLS it", pct 10
// The measurement was right; the decision taken at 96% was never looked at
// again. The await-handoff phase now re-checks it for size sequences only, on
// two consecutive low readings, and the runner tells the agent once.

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  decideGuard,
  DEFAULT_CONTEXT_GUARD,
  INITIAL_GUARD_STATE,
  ACT_THRESHOLD_REASON_PREFIX,
  HARD_THRESHOLD_REASON_PREFIX,
  SIZE_STAND_DOWN_REASON_PREFIX,
  SIZE_STAND_DOWN_PENDING_REASON_PREFIX,
  STAND_DOWN_MARGIN,
  STAND_DOWN_CONFIRM_SWEEPS,
  STALE_REFRESH_REASON_PREFIX,
  BACKGROUND_WORK_CAP_REASON_MARKER,
  type ContextGuardConfig,
  type GuardDecision,
  type GuardInputs,
  type GuardState,
} from '../context-guard.js'

const MIN = 60_000
const SWEEP = 5 * MIN
const CFG: ContextGuardConfig = { ...DEFAULT_CONTEXT_GUARD, enabled: true }
const NOW = 1_000_000_000
const HANDOFF_AT = NOW + 2 * MIN

function inputs(overrides: Partial<GuardInputs> = {}): GuardInputs {
  return {
    nowMs: NOW,
    pct: null,
    running: true,
    paneIdle: true,
    paneBusy: false,
    paneBackgroundWork: false,
    sessionReady: false,
    handoffMtime: null,
    paneSaturated: false,
    dailyHandoffDue: false,
    periodicHandoffDue: false,
    taskCloseHandoffDue: false,
    contextTokens: null,
    idleMs: null,
    usageLimited: false,
    pendingResumeExpiresAtMs: null,
    ...overrides,
  }
}

/** The act request at 96%, as the idle phase makes it. */
function actRequest(o: Partial<GuardInputs> = {}): GuardDecision {
  const d = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: 0.96, ...o }), CFG)
  expect(d.action).toBe('request-handoff')
  expect(d.reason.startsWith(ACT_THRESHOLD_REASON_PREFIX)).toBe(true)
  return d
}

/** A handoff written after the request, fresh against the transcript clock. */
const written = (nowMs: number, o: Partial<GuardInputs> = {}): GuardInputs =>
  inputs({ nowMs, handoffMtime: HANDOFF_AT, idleMs: nowMs - HANDOFF_AT, ...o })

describe('the band and the confirmation', () => {
  it('stands down below actPct - 0.20, on the second consecutive sweep', () => {
    expect(STAND_DOWN_MARGIN).toBe(0.2)
    expect(STAND_DOWN_CONFIRM_SWEEPS).toBe(2)
    expect(DEFAULT_CONTEXT_GUARD.actPct - STAND_DOWN_MARGIN).toBeCloseTo(0.7)
  })

  it('the act request and the hard tier\'s handoff requests start a size sequence', () => {
    expect(actRequest().nextState.sizeSequence).toBe(true)
    const busyHard = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: 0.99, paneIdle: false, paneBusy: true }), CFG)
    expect(busyHard.action).toBe('request-handoff')
    expect(busyHard.reason.startsWith(HARD_THRESHOLD_REASON_PREFIX)).toBe(true)
    expect(busyHard.nextState.sizeSequence).toBe(true)
    const bgHard = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: 0.99, paneBackgroundWork: true }), CFG)
    expect(bgHard.action).toBe('request-handoff')
    expect(bgHard.reason.startsWith(HARD_THRESHOLD_REASON_PREFIX)).toBe(true)
    expect(bgHard.nextState.sizeSequence).toBe(true)
  })
})

describe('(a) the measured case: act at 96%, handoff written, background work held, then 10%', () => {
  const start = actRequest({ paneBackgroundWork: true })
  const capMs = CFG.backgroundWorkDeferMaxMinutes * MIN

  function heldUntilCap(pctAtCap: number): { state: GuardState; atCap: GuardDecision; t: number } {
    // Handoff written, the pane idle but running background work: held.
    let t = NOW + SWEEP
    let d = decideGuard(start.nextState, written(t, { pct: 0.96, paneBackgroundWork: true }), CFG)
    expect(d.action).toBe('none')
    expect(d.nextState.backgroundDeferSinceMs).toBe(t)
    // Past the cap, with the context measured at pctAtCap.
    t += capMs
    const atCap = decideGuard(d.nextState, written(t, { pct: pctAtCap, paneBackgroundWork: true }), CFG)
    return { state: d.nextState, atCap, t }
  }

  it('control: at 96% the cap restarts and says it kills the work (unchanged)', () => {
    const { atCap } = heldUntilCap(0.96)
    expect(atCap.action).toBe('restart')
    expect(atCap.reason).toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
  })

  it('at 10%: the first low reading holds the restart, the second stands the sequence down to cooldown', () => {
    const { atCap, t } = heldUntilCap(0.1)
    expect(atCap.action).toBe('none')
    expect(atCap.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)).toBe(true)
    expect(atCap.nextState.phase).toBe('await-handoff')
    expect(atCap.nextState.sizeLowStreak).toBe(1)
    const second = decideGuard(atCap.nextState, written(t + SWEEP, { pct: 0.1, paneBackgroundWork: true }), CFG)
    expect(second.action).toBe('none')
    expect(second.reason.startsWith(SIZE_STAND_DOWN_REASON_PREFIX)).toBe(true)
    expect(second.reason).toContain('10% < 70%')
    expect(second.reason).toContain('act threshold (96% >= 90%)')
    expect(second.nextState.phase).toBe('cooldown')
    expect(second.nextState.cooldownUntilMs).toBe(t + SWEEP + CFG.cooldownMinutes * MIN)
  })
})

describe('(b) no background work, idle pane', () => {
  const start = actRequest()

  it('control: at 96% the written handoff restarts on the first sweep (unchanged)', () => {
    const d = decideGuard(start.nextState, written(NOW + SWEEP, { pct: 0.96 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('handoff written')
  })

  it('at 10%: held one sweep, then stood down', () => {
    const first = decideGuard(start.nextState, written(NOW + SWEEP, { pct: 0.1 }), CFG)
    expect(first.action).toBe('none')
    expect(first.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)).toBe(true)
    const second = decideGuard(first.nextState, written(NOW + 2 * SWEEP, { pct: 0.1 }), CFG)
    expect(second.reason.startsWith(SIZE_STAND_DOWN_REASON_PREFIX)).toBe(true)
    expect(second.nextState.phase).toBe('cooldown')
  })

  it('before the handoff is written and past the timeout: stood down the same way', () => {
    const late = NOW + CFG.handoffTimeoutMinutes * MIN + SWEEP
    const first = decideGuard(start.nextState, inputs({ nowMs: late, pct: 0.1 }), CFG)
    expect(first.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)).toBe(true)
    const second = decideGuard(first.nextState, inputs({ nowMs: late + SWEEP, pct: 0.1 }), CFG)
    expect(second.nextState.phase).toBe('cooldown')
  })

  it('a reading back at or above the band between two low ones starts the count again', () => {
    const first = decideGuard(start.nextState, inputs({ nowMs: NOW + SWEEP, pct: 0.1 }), CFG)
    expect(first.nextState.sizeLowStreak).toBe(1)
    const high = decideGuard(first.nextState, inputs({ nowMs: NOW + 2 * SWEEP, pct: 0.85 }), CFG)
    expect(high.action).toBe('none')
    expect(high.reason).toBe('waiting for handoff')
    expect(high.nextState.sizeLowStreak).toBe(0)
    const low = decideGuard(high.nextState, inputs({ nowMs: NOW + 3 * SWEEP, pct: 0.1 }), CFG)
    expect(low.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)).toBe(true)
    expect(low.nextState.phase).toBe('await-handoff')
  })

  it('the stale-refresh request overwrites the request reason, the size flag stays, and the stand-down still works', () => {
    // Written, then 10 minutes of work after it, deadline not reached: refresh.
    const t = NOW + 3 * MIN + 10 * MIN
    const refresh = decideGuard(start.nextState, inputs({ nowMs: t, pct: 0.96, handoffMtime: HANDOFF_AT + MIN, idleMs: 0 }), CFG)
    expect(refresh.action).toBe('request-handoff')
    expect(refresh.nextState.handoffRequestReason?.startsWith(STALE_REFRESH_REASON_PREFIX)).toBe(true)
    expect(refresh.nextState.sizeSequence).toBe(true)
    const first = decideGuard(refresh.nextState, inputs({ nowMs: t + SWEEP, pct: 0.1 }), CFG)
    const second = decideGuard(first.nextState, inputs({ nowMs: t + 2 * SWEEP, pct: 0.1 }), CFG)
    expect(second.reason.startsWith(SIZE_STAND_DOWN_REASON_PREFIX)).toBe(true)
    expect(second.nextState.phase).toBe('cooldown')
  })

  it('a state from before the flag existed (no sizeSequence) restarts as it always did', () => {
    const old: GuardState = { ...start.nextState }
    delete old.sizeSequence
    const d = decideGuard(old, written(NOW + SWEEP, { pct: 0.1 }), CFG)
    expect(d.action).toBe('restart')
  })
})

describe('(c) an unmeasurable context keeps today\'s restart', () => {
  it('null pct with the handoff written: restart on the first sweep', () => {
    const start = actRequest()
    const d = decideGuard(start.nextState, written(NOW + SWEEP, { pct: null }), CFG)
    expect(d.action).toBe('restart')
  })

  it('a null reading after a low one resets the count and the restart goes ahead', () => {
    const start = actRequest()
    const first = decideGuard(start.nextState, written(NOW + SWEEP, { pct: 0.1 }), CFG)
    expect(first.nextState.sizeLowStreak).toBe(1)
    const d = decideGuard(first.nextState, written(NOW + 2 * SWEEP, { pct: null }), CFG)
    expect(d.action).toBe('restart')
  })
})

describe('(d) tiers whose reason is not the size keep their restart at a low reading', () => {
  const CFG_TIERS: ContextGuardConfig = {
    ...CFG,
    dailyHandoffEnabled: true,
    dailyHandoffTime: '04:00',
    periodicHandoffEnabled: true,
    taskCloseHandoffEnabled: true,
  }
  for (const [label, due] of [
    ['daily', { dailyHandoffDue: true }],
    ['periodic', { periodicHandoffDue: true }],
    ['task-close', { taskCloseHandoffDue: true }],
  ] as const) {
    it(`${label}: no size flag, and the written handoff restarts at 10%`, () => {
      const req = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: 0.1, ...due }), CFG_TIERS)
      expect(req.action).toBe('request-handoff')
      expect(req.nextState.sizeSequence).toBe(false)
      const d = decideGuard(req.nextState, written(NOW + SWEEP, { pct: 0.1 }), CFG_TIERS)
      expect(d.action).toBe('restart')
      expect(d.reason).toBe('handoff written')
    })
  }

  it('idle-flush: no size flag, and the written handoff restarts at a small context', () => {
    const cfg: ContextGuardConfig = { ...CFG, idleFlushEnabled: true }
    const req = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: 0.5, contextTokens: 500_000, idleMs: 30 * MIN }), cfg)
    expect(req.action).toBe('request-handoff')
    expect(req.nextState.sizeSequence).toBe(false)
    const d = decideGuard(req.nextState, written(NOW + SWEEP, { pct: 0.1, contextTokens: 30_000 }), cfg)
    expect(d.action).toBe('restart')
  })
})

describe('(e) near the threshold, inside the band: the restart stays', () => {
  for (const pct of [0.85, 0.71]) {
    it(`${Math.round(pct * 100)}%: the written handoff restarts on the first sweep`, () => {
      const start = actRequest()
      const d = decideGuard(start.nextState, written(NOW + SWEEP, { pct }), CFG)
      expect(d.action).toBe('restart')
      expect(d.reason).toBe('handoff written')
    })
  }

  it('69%, just under the band edge: held for the confirmation', () => {
    const start = actRequest()
    const d = decideGuard(start.nextState, written(NOW + SWEEP, { pct: 0.69 }), CFG)
    expect(d.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)).toBe(true)
  })
})

describe('(f) at or above hardPct', () => {
  it('hard threshold in await-handoff restarts, also after a low reading', () => {
    const start = actRequest()
    const first = decideGuard(start.nextState, inputs({ nowMs: NOW + SWEEP, pct: 0.1 }), CFG)
    const d = decideGuard(first.nextState, inputs({ nowMs: NOW + 2 * SWEEP, pct: 0.99 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('hard threshold during await-handoff')
  })

  it('the request an idle pane gets in the idle phase is a size request: a low context after it stands it down', () => {
    const asked = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: 0.99 }), CFG)
    expect(asked.action).toBe('request-handoff')
    expect(asked.nextState.sizeSequence).toBe(true)
    const first = decideGuard(asked.nextState, inputs({ nowMs: NOW + SWEEP, pct: 0.1 }), CFG)
    expect(first.action).toBe('none')
    const down = decideGuard(first.nextState, inputs({ nowMs: NOW + 2 * SWEEP, pct: 0.1 }), CFG)
    expect(down.action).toBe('none')
    expect(down.nextState.phase).toBe('cooldown')
  })

  it('the saturation net is not held by a low reading', () => {
    const start = actRequest()
    const d = decideGuard(start.nextState, inputs({ nowMs: NOW + SWEEP, pct: 0.1, paneSaturated: true }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('pane saturated during await-handoff')
  })
})

describe('the stand-down does not silence the guard', () => {
  it('after the cooldown, a high reading asks for a handoff again', () => {
    const start = actRequest()
    const first = decideGuard(start.nextState, inputs({ nowMs: NOW + SWEEP, pct: 0.1 }), CFG)
    const down = decideGuard(first.nextState, inputs({ nowMs: NOW + 2 * SWEEP, pct: 0.1 }), CFG)
    expect(down.nextState.phase).toBe('cooldown')
    const cooling = decideGuard(down.nextState, inputs({ nowMs: NOW + 3 * SWEEP, pct: 0.95 }), CFG)
    expect(cooling.action).toBe('none')
    const after = down.nextState.cooldownUntilMs
    const elapsed = decideGuard(down.nextState, inputs({ nowMs: after, pct: 0.95 }), CFG)
    expect(elapsed.nextState.phase).toBe('idle')
    const again = decideGuard(elapsed.nextState, inputs({ nowMs: after + SWEEP, pct: 0.95 }), CFG)
    expect(again.action).toBe('request-handoff')
    expect(again.nextState.sizeSequence).toBe(true)
  })
})

describe('a compaction recorded after the request (CGUARDDENOMLOW1221)', () => {
  const asked = () => actRequest({ session: 's1' }).nextState
  const low = (o: Partial<GuardInputs> = {}) =>
    inputs({ nowMs: NOW + 2 * MIN, pct: 0.12, betweenSweeps: true, session: 's1', compaction: { session: 's1', atMs: NOW + 1, pct: 0.12 }, ...o })

  it('withdraws at once, and says why', () => {
    const d = decideGuard(asked(), low(), CFG)
    expect(d.nextState.phase).toBe('cooldown')
    expect(d.reason).toContain('size stand-down: the session compacted itself after the request (12% < 70%)')
  })

  it.each<[string, Partial<GuardInputs>]>([
    ['the same moment as the request', { compaction: { session: 's1', atMs: NOW, pct: 0.12 } }],
    ['another session', { compaction: { session: 's2', atMs: NOW + 1, pct: 0.12 } }],
    ['no readable size', { compaction: { session: 's1', atMs: NOW + 1, pct: null } }],
    ['a size at the band', { compaction: { session: 's1', atMs: NOW + 1, pct: CFG.actPct - STAND_DOWN_MARGIN } }],
    ['no compaction', { compaction: null }],
  ])('%s: waits for the confirmation sweeps', (_case, over) => {
    const d = decideGuard(asked(), low(over), CFG)
    expect(d.reason.startsWith(SIZE_STAND_DOWN_PENDING_REASON_PREFIX)).toBe(true)
    expect(d.nextState.phase).toBe('await-handoff')
  })

  it('a context that grew back over the band since is not withdrawn', () => {
    expect(decideGuard(asked(), low({ pct: 0.92 }), CFG).nextState.phase).toBe('await-handoff')
  })

  it.each(['requestedAtMs', 'requestSession'] as const)('a request without %s (from an older dashboard) waits for the confirmation sweeps', (key) => {
    const { [key]: _gone, ...old } = asked()
    expect(decideGuard(old as GuardState, low(), CFG).nextState.phase).toBe('await-handoff')
  })

  it('not a size request: a compaction does not withdraw it', () => {
    expect(decideGuard({ ...asked(), sizeSequence: false }, low(), CFG).nextState.phase).toBe('await-handoff')
  })

  it('a repeated request is only answered by a compaction after the repeat', () => {
    const later = NOW + 10 * MIN
    const refresh = decideGuard(asked(), inputs({ nowMs: later, pct: 0.92, session: 's1', handoffMtime: HANDOFF_AT, idleMs: 0 }), CFG)
    expect(refresh.reason.startsWith(STALE_REFRESH_REASON_PREFIX)).toBe(true)
    expect(refresh.nextState).toMatchObject({ requestedAtMs: later, requestSession: 's1' })
    const resend = decideGuard({ ...asked(), handoffParkedByLimit: true }, inputs({ nowMs: later, pct: 0.92, session: 's1' }), CFG)
    expect(resend.action).toBe('request-handoff')
    expect(resend.nextState).toMatchObject({ requestedAtMs: later, requestSession: 's1' })
  })
})

// ---------------------------------------------------------------------------
// Through the real runner: one directive, and the delivery hold ends
// ---------------------------------------------------------------------------

const ROOT = mkdtempSync(join(homedir(), '.cgstanddown-test-'))
const STORE = join(ROOT, 'store')
const T0 = 1_790_000_000_000

vi.mock('../config.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  MAIN_AGENT_ID: 'marveen',
  PROJECT_ROOT: ROOT,
}))
vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

const IDLE_PANE = ['  done.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n')
const SHELL_PANE = ['  waiting on the run.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), "  ⏵⏵ don't ask on · 1 shell · ↓ to manage"].join('\n')

const h = vi.hoisted(() => ({
  directives: [] as string[],
  pane: '' as string,
  tokens: 0,
  restarts: 0,
  compaction: null as { session: string; atMs: number; postTokens: number | null } | null,
}))

vi.mock('../web/context-guard-store.js', async () => {
  const { normalizeContextGuardConfig } = await import('../context-guard.js')
  return {
    readContextGuardConfig: () => normalizeContextGuardConfig({ enabled: true, limitTokens: 200_000 }),
  }
})
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  agentRunState: () => 'running',
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: async () => { h.restarts++; return { ok: true } },
  capturePane: (s: string) => (s.startsWith('agent-') ? h.pane : null),
  isSessionReadyForPrompt: async () => false,
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
}))
vi.mock('../web/system-directive.js', () => ({
  sendSystemDirective: async (_to: string, _session: string, text: string) => { h.directives.push(text); return 'sent' },
}))
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMarveenChannels: () => ({ ok: true }),
  lastMainRespawnAt: () => null,
  MARVEEN_POST_RESPAWN_GRACE_MS: 0,
  markAgentRestartPending: () => {},
}))
vi.mock('../web/stuck-tool-call-watcher.js', () => ({ shouldDeferForRecentRespawn: () => false }))
vi.mock('../web/agent-config.js', () => ({
  listAgentNames: () => ['boni'],
  listAllAgentNames: () => ['boni'],
  agentDir: (n: string) => join(ROOT, 'agents', n),
  readAgentModel: () => null,
  readAgentRemoteHost: () => null,
  readAgentEngineConfig: () => ({ engine: 'claude', codexConfigDir: null }),
  readAgentEngineConfigSafe: () => ({ engine: 'claude', codexConfigDir: null }),
  readAgentWorksourceChannel: () => true,
}))
vi.mock('../web/main-transcript-root.js', () => ({ configDirFor: () => undefined }))
vi.mock('../web/active-model.js', () => ({
  readContextTokensFromProjectDir: () => h.tokens,
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => T0 - 120 * MIN,
  readTranscriptTailFromProjectDir: () => null,
  readLastTurnActivityMs: () => null,
  readTranscriptSessionFromProjectDir: () => 'live',
  readLastCompactionFromProjectDir: () => h.compaction,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => {} }))
vi.mock('../db.js', () => ({
  createAgentMessage: () => ({ id: 1 }),
  countRestartQueueState: () => ({ pending: 0, failed: 0 }),
}))

type Runner = typeof import('../web/context-guard-runner.js')
let timers: NodeJS.Timeout[] = []

async function boot(): Promise<Runner> {
  vi.resetModules()
  const runner = await import('../web/context-guard-runner.js')
  timers.push(runner.startContextGuardRunner())
  return runner
}

describe('through the real runner', () => {
  beforeEach(() => {
    rmSync(STORE, { recursive: true, force: true })
    mkdirSync(STORE, { recursive: true })
    mkdirSync(join(ROOT, 'agents', 'boni'), { recursive: true })
    rmSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), { force: true })
    vi.useFakeTimers()
    vi.setSystemTime(new Date(T0))
    h.directives = []
    h.pane = IDLE_PANE
    h.tokens = 186_000 // 93% of the pinned 200k: act, below hard
    h.restarts = 0
    h.compaction = null
  })

  afterEach(() => {
    for (const t of timers) clearInterval(t)
    timers = []
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  afterAll(() => {
    rmSync(ROOT, { recursive: true, force: true })
  })

  it('a compaction during the background hold: one stand-down directive, no restart, the delivery hold ends', async () => {
    h.pane = SHELL_PANE
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    expect(h.directives).toHaveLength(1) // the handoff request
    expect(runner.contextGuardDeliveryHold('boni', Date.now())).not.toBeNull()
    writeFileSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), '# handoff\n')
    // Held for the background work: 'none' sweeps send nothing.
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(h.directives).toHaveLength(1)
    // The session compacts itself to 10%.
    h.tokens = 20_000
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff') // first low reading: held
    expect(h.directives).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.restarts).toBe(0)
    expect(h.directives).toHaveLength(2)
    expect(h.directives[1]).toContain('Az átadás-kérés visszavonva')
    expect(h.directives[1]).toContain('~10%')
    // The request asked for the waiting shells to be stopped; without a restart nothing else tells it to start them again.
    expect(h.directives[1]).toContain('Amit a kérésre leállítottál (figyelő, várakozó shell), indítsd újra')
    expect(runner.contextGuardDeliveryHold('boni', Date.now())).toBeNull()
    // Cooling down: still nothing more.
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(h.directives).toHaveLength(2)
    expect(h.restarts).toBe(0)
  })

  // CGUARDDENOMLOW1221: the recorded compaction is the confirmation.
  const requested = async (): Promise<Runner> => {
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    return runner
  }
  const compacted = (over: Partial<NonNullable<typeof h.compaction>> = {}) => {
    h.tokens = 20_000
    h.compaction = { session: 'live', atMs: Date.now(), postTokens: 20_000, ...over }
  }

  it.each([['not written yet', false], ['already written', true]])('a compaction the session recorded after the request, handoff %s: withdrawn at the next minute, once', async (_case, writtenAlready) => {
    const runner = await requested()
    await vi.advanceTimersByTimeAsync(40_000) // past the 5th-minute sweep
    if (writtenAlready) writeFileSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), '# handoff\n')
    compacted()
    await vi.advanceTimersByTimeAsync(MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.directives).toHaveLength(2)
    expect(h.directives[1]).toContain('Az átadás-kérés visszavonva')
    expect(runner.contextGuardDeliveryHold('boni', Date.now())).toBeNull()
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect([h.directives.length, h.restarts]).toEqual([2, 0])
  })

  it.each([
    ['another session', { session: 'other' }],
    ['a time before the request', { atMs: T0 }],
    ['no readable size', { postTokens: null }],
    ['a size at the band', { postTokens: 140_000 }],
  ])('a compaction with %s keeps the two sweeps', async (_case, over) => {
    const runner = await requested()
    await vi.advanceTimersByTimeAsync(40_000) // past the 5th-minute sweep
    compacted(over)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    expect(h.directives).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.directives).toHaveLength(2)
  })

  it('no open request: a recorded compaction is not even read', async () => {
    h.tokens = 20_000
    let reads = 0
    Object.defineProperty(h, 'compaction', { configurable: true, get: () => { reads++; return null }, set: () => {} })
    try {
      await boot()
      await vi.advanceTimersByTimeAsync(15 * MIN)
      expect(reads).toBe(0)
    } finally {
      Object.defineProperty(h, 'compaction', { configurable: true, writable: true, enumerable: true, value: null })
    }
  })

  it('no compaction: the written handoff restarts as before, and no stand-down directive goes out', async () => {
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    writeFileSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), '# handoff\n')
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(h.restarts).toBe(1)
    expect(h.directives).toHaveLength(1)
    expect(h.directives.some((d) => d.includes('visszavonva'))).toBe(false)
  })

  it('a fresh restart from outside ends the open handoff request: the hold is gone and no second restart follows', async () => {
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    expect(runner.contextGuardDeliveryHold('boni', Date.now())).not.toBeNull()
    runner.endHandoffRequestOnFreshRestart('boni')
    h.tokens = 20_000 // the new session
    expect(runner.contextGuardDeliveryHold('boni', Date.now())).toBeNull()
    await vi.advanceTimersByTimeAsync(40 * MIN)
    expect([h.restarts, h.directives.length, runner.getHardGuardPhase('boni')]).toEqual([0, 1, 'idle'])
  })
})
