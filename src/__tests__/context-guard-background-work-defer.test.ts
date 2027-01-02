// BGWORKDEFER1219 (kanban 3b0bd8f4): no restart while the pane still runs
// background work, on ANY restart path, not only the idle-flush tier.
//
// Measured 2026-12-18 07:39 .. 2026-12-19 08:09: eleven context-guard restarts
// killed long background test runs. Two paths did it:
//   - "handoff written": the pane was idle, but its footer read
//     `⏵⏵ don't ask on · 2 shells · ↓ to manage`;
//   - "hard threshold (97% >= 97%)" / "(100% >= 97%)": idle pane, 1-2 shells.
// The restart kills the session's process tree and the background shells with
// it, so the run and its result were lost.
//
// The fix treats positively observed background work like a busy pane on every
// restart path that can wait (await-handoff: handoff written, hard threshold,
// handoff timeout; idle phase: the hard tier asks for a handoff instead of
// restarting). A wedged agent cannot hold the restart forever: the busy-overdue
// warning fires as for a busy pane, and past backgroundWorkDeferMaxMinutes the
// restart goes ahead and says, in its reason and in the restart notice, that
// it killed the background work. The saturation net is NOT deferred: a
// saturated pane never recovers by waiting.

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  decideGuard,
  normalizeContextGuardConfig,
  contextGuardWeakenings,
  DEFAULT_CONTEXT_GUARD,
  INITIAL_GUARD_STATE,
  BUSY_OVERDUE_REASON_PREFIX,
  BACKGROUND_WORK_CAP_REASON_MARKER,
  type GuardInputs,
  type GuardState,
} from '../context-guard.js'
import { detectBackgroundWork, detectPaneState, hasBackgroundWork } from '../pane-state.js'

const MIN = 60_000

// ---------------------------------------------------------------------------
// Decision level
// ---------------------------------------------------------------------------

const CFG = { ...DEFAULT_CONTEXT_GUARD, enabled: true }
const CAP_MS = CFG.backgroundWorkDeferMaxMinutes * MIN
const NOW = 1_000_000_000
const HARD = 0.99
const HARD_LINE = `${Math.round(HARD * 100)}% >= ${Math.round(CFG.hardPct * 100)}%`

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
const withShells = (o: Partial<GuardInputs> = {}) => inputs({ paneBackgroundWork: true, ...o })

const awaiting: GuardState = {
  phase: 'await-handoff',
  handoffMtimeAtRequest: 100,
  deadlineMs: NOW + 20 * MIN,
  cooldownUntilMs: 0,
  saturatedStreak: 0,
  staleRefreshCount: 0,
  handoffStaleMinutes: null,
}

describe('config: backgroundWorkDeferMaxMinutes', () => {
  it('defaults to 90 minutes', () => {
    expect(DEFAULT_CONTEXT_GUARD.backgroundWorkDeferMaxMinutes).toBe(90)
    expect(normalizeContextGuardConfig({}).backgroundWorkDeferMaxMinutes).toBe(90)
  })

  it('takes 0 (never defer) and any finite non-negative value, capped at a day', () => {
    expect(normalizeContextGuardConfig({ backgroundWorkDeferMaxMinutes: 0 }).backgroundWorkDeferMaxMinutes).toBe(0)
    expect(normalizeContextGuardConfig({ backgroundWorkDeferMaxMinutes: 30 }).backgroundWorkDeferMaxMinutes).toBe(30)
    expect(normalizeContextGuardConfig({ backgroundWorkDeferMaxMinutes: 1e9 }).backgroundWorkDeferMaxMinutes).toBe(24 * 60)
    expect(normalizeContextGuardConfig({ backgroundWorkDeferMaxMinutes: -1 }).backgroundWorkDeferMaxMinutes).toBe(90)
    expect(normalizeContextGuardConfig({ backgroundWorkDeferMaxMinutes: 'x' }).backgroundWorkDeferMaxMinutes).toBe(90)
  })

  it('raising it is a weakening (the guard holds the restart longer)', () => {
    const before = normalizeContextGuardConfig({})
    const after = normalizeContextGuardConfig({ backgroundWorkDeferMaxMinutes: 120 })
    expect(contextGuardWeakenings(before, after)).toContain('backgroundWorkDeferMaxMinutes')
    expect(contextGuardWeakenings(after, before)).not.toContain('backgroundWorkDeferMaxMinutes')
  })
})

describe('await-handoff, handoff written, idle pane', () => {
  it('without background work: restarts as before', () => {
    const d = decideGuard(awaiting, inputs({ handoffMtime: 200 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('handoff written')
  })

  it('with background shells: no restart, the sequence keeps waiting', () => {
    const d = decideGuard(awaiting, withShells({ handoffMtime: 200 }), CFG)
    expect(d.action).toBe('none')
    expect(d.reason).toContain('background work')
    expect(d.nextState.phase).toBe('await-handoff')
    expect(d.nextState.deadlineMs).toBe(awaiting.deadlineMs)
    expect(d.nextState.backgroundDeferSinceMs).toBe(NOW)
  })

  it('the deferral episode start is kept from sweep to sweep', () => {
    const s = { ...awaiting, backgroundDeferSinceMs: NOW - 10 * MIN }
    const d = decideGuard(s, withShells({ handoffMtime: 200 }), CFG)
    expect(d.action).toBe('none')
    expect(d.nextState.backgroundDeferSinceMs).toBe(NOW - 10 * MIN)
  })

  it('once the background work ends, the next sweep restarts with the plain reason', () => {
    const s = { ...awaiting, backgroundDeferSinceMs: NOW - 10 * MIN }
    const d = decideGuard(s, inputs({ handoffMtime: 200 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('handoff written')
  })

  it('past the cap: restarts, and the reason says the background work is killed', () => {
    const s = { ...awaiting, backgroundDeferSinceMs: NOW - CAP_MS }
    const d = decideGuard(s, withShells({ handoffMtime: 200 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason.startsWith('handoff written')).toBe(true)
    expect(d.reason).toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
    expect(d.reason).toContain(`${CFG.backgroundWorkDeferMaxMinutes}m`)
    expect(d.reason).toMatch(/kill/i)
  })

  it('one millisecond before the cap: still deferred', () => {
    const s = { ...awaiting, backgroundDeferSinceMs: NOW - CAP_MS + 1 }
    expect(decideGuard(s, withShells({ handoffMtime: 200 }), CFG).action).toBe('none')
  })

  it('cap 0 means never defer: restarts as before', () => {
    const d = decideGuard(awaiting, withShells({ handoffMtime: 200 }), { ...CFG, backgroundWorkDeferMaxMinutes: 0 })
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('handoff written')
  })

  it('a stale handoff is still asked to be refreshed first (a request, not a restart)', () => {
    const d = decideGuard(awaiting, withShells({ handoffMtime: NOW - 30 * MIN, idleMs: 0 }), CFG)
    expect(d.action).toBe('request-handoff')
  })
})

describe('await-handoff, hard threshold and handoff timeout, idle pane', () => {
  it('hard threshold without background work: restarts as before', () => {
    const d = decideGuard(awaiting, inputs({ pct: HARD, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('hard threshold during await-handoff')
  })

  it('hard threshold with background shells: deferred', () => {
    const d = decideGuard(awaiting, withShells({ pct: HARD, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('none')
    expect(d.reason).toContain('background work')
    expect(d.nextState.backgroundDeferSinceMs).toBe(NOW)
  })

  it('hard threshold with background shells past the cap: restarts with the kill notice', () => {
    const s = { ...awaiting, backgroundDeferSinceMs: NOW - CAP_MS - 1 }
    const d = decideGuard(s, withShells({ pct: HARD, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason.startsWith('hard threshold during await-handoff')).toBe(true)
    expect(d.reason).toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
  })

  it('handoff timeout without background work: force restart as before', () => {
    const d = decideGuard(awaiting, inputs({ nowMs: awaiting.deadlineMs, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('handoff timeout -- force restart')
  })

  it('handoff timeout with background shells: deferred', () => {
    const d = decideGuard(awaiting, withShells({ nowMs: awaiting.deadlineMs, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('none')
    expect(d.reason).toContain('background work')
  })

  it('a deferral far past the deadline warns once through the busy-overdue mechanism', () => {
    const at = awaiting.deadlineMs + CFG.handoffTimeoutMinutes * MIN
    const s = { ...awaiting, backgroundDeferSinceMs: at - 30 * MIN }
    const d = decideGuard(s, withShells({ nowMs: at, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('none')
    expect(d.reason.startsWith(BUSY_OVERDUE_REASON_PREFIX)).toBe(true)
    expect(d.nextState.busyOverdueWarned).toBe(true)
    expect(d.nextState.backgroundDeferSinceMs).toBe(s.backgroundDeferSinceMs)
    const again = decideGuard(d.nextState, withShells({ nowMs: at + 5 * MIN, handoffMtime: 100 }), CFG)
    expect(again.action).toBe('none')
    expect(again.reason.startsWith(BUSY_OVERDUE_REASON_PREFIX)).toBe(false)
  })

  it('an unknown pane (background flag set, pane not idle) does NOT defer: a wedged pane keeps its way out', () => {
    const d = decideGuard(awaiting, inputs({ nowMs: awaiting.deadlineMs, paneIdle: false, paneBackgroundWork: true, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('restart')
  })

  it('the saturation net is not deferred by background work', () => {
    const d = decideGuard(awaiting, withShells({ paneSaturated: true, handoffMtime: 100 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toBe('pane saturated during await-handoff')
  })
})

describe('idle phase, hard threshold, idle pane', () => {
  it('without background work: requests a handoff, and no deferral clock starts', () => {
    const d = decideGuard(INITIAL_GUARD_STATE, inputs({ pct: HARD }), CFG)
    expect(d.action).toBe('request-handoff')
    expect(d.reason).toBe(`hard threshold (${HARD_LINE}) on an idle pane -- requesting handoff before the restart`)
    expect(d.nextState.backgroundDeferSinceMs).toBeUndefined()
  })

  it('with background shells: requests a handoff instead, and starts the deferral clock', () => {
    const d = decideGuard(INITIAL_GUARD_STATE, withShells({ pct: HARD, handoffMtime: 50 }), CFG)
    expect(d.action).toBe('request-handoff')
    expect(d.reason).toContain(`hard threshold (${HARD_LINE})`)
    expect(d.reason).toContain('background work')
    expect(d.nextState.phase).toBe('await-handoff')
    expect(d.nextState.handoffMtimeAtRequest).toBe(50)
    expect(d.nextState.backgroundDeferSinceMs).toBe(NOW)
  })

  it('cap 0: the idle pane is asked once, and the background work holds nothing: the next sweep restarts', () => {
    const cfg = { ...CFG, backgroundWorkDeferMaxMinutes: 0 }
    const d = decideGuard(INITIAL_GUARD_STATE, withShells({ pct: HARD }), cfg)
    expect(d.action).toBe('request-handoff')
    expect(d.reason).not.toContain('background work')
    expect(d.nextState.backgroundDeferSinceMs).toBeUndefined()
    expect(decideGuard(d.nextState, withShells({ nowMs: NOW + 5 * MIN, pct: HARD }), cfg).action).toBe('restart')
  })

  it('the whole sequence: request, deferrals, restart at the cap', () => {
    let state = INITIAL_GUARD_STATE
    let now = NOW
    let d = decideGuard(state, withShells({ nowMs: now, pct: HARD, handoffMtime: 50 }), CFG)
    expect(d.action).toBe('request-handoff')
    state = d.nextState
    // The agent writes its handoff, the shells keep running.
    for (now += 5 * MIN; now < NOW + CAP_MS; now += 5 * MIN) {
      d = decideGuard(state, withShells({ nowMs: now, pct: HARD, handoffMtime: 60 }), CFG)
      expect(d.action).toBe('none')
      state = d.nextState
    }
    d = decideGuard(state, withShells({ nowMs: now, pct: HARD, handoffMtime: 60 }), CFG)
    expect(d.action).toBe('restart')
    expect(d.reason).toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
    expect(d.nextState.backgroundDeferSinceMs).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Parser: the footer forms the measured restarts showed
// ---------------------------------------------------------------------------

const SEP = '─'.repeat(60)
// Shape of the two measured pre-restart pane snapshots (2026-12-19, text
// replaced): a turn-done stamp that names the shells, the input box, the footer.
function pane(footer: string, extra: string[] = []): string {
  return ['⏺ The run is going.', '', ...extra, '✻ Baked for 11s · done 5:51 AM · 2 shells still running', '', SEP, '❯ ', SEP, footer].join('\n')
}

describe('pane-state: background work on the live footer', () => {
  it('`· 2 shells · ↓ to manage` (handoff-written restart, measured)', () => {
    const p = pane("  ⏵⏵ don't ask on · 2 shells · ↓ to manage")
    expect(detectPaneState(p)).toBe('idle')
    expect(detectBackgroundWork(p)).toEqual({ shells: 2, monitors: 0, agents: 0 })
    expect(hasBackgroundWork(p)).toBe(true)
  })

  it('`· 1 shell · ↓ to manage` under a `Task "..." still running in background` line (measured)', () => {
    const p = pane("  ⏵⏵ don't ask on · 1 shell · ↓ to manage", ['⏺ Task "Full test run" still running in', '  background', ''])
    expect(detectPaneState(p)).toBe('idle')
    expect(detectBackgroundWork(p)?.shells).toBe(1)
    expect(hasBackgroundWork(p)).toBe(true)
  })

  it('bare shell tail and monitors (`· 1 shell, 1 monitor`, `· 2 monitors`)', () => {
    expect(detectBackgroundWork(pane('  ⏵⏵ bypass permissions on · 1 shell, 1 monitor'))).toEqual({ shells: 1, monitors: 1, agents: 0 })
    expect(detectBackgroundWork(pane('  ⏵⏵ bypass permissions on · 2 monitors'))).toEqual({ shells: 0, monitors: 2, agents: 0 })
  })

  it('the "still running" stamp and Task line in the scrollback alone do NOT count: only the live footer does', () => {
    // The stamp is drawn once at turn end and stays in the scrollback after the
    // shells finish; reading it would hold restarts for work that is gone.
    const p = pane('  ⏵⏵ bypass permissions on (shift+tab to cycle)', ['⏺ Task "Full test run" still running in background', ''])
    expect(detectPaneState(p)).toBe('idle')
    expect(hasBackgroundWork(p)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Through the real runner: the restart notice names the killed work
// ---------------------------------------------------------------------------

const ROOT = mkdtempSync(join(homedir(), '.cgbgdefer-test-'))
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
const SHELL_PANE = ['  waiting on the run.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), "  ⏵⏵ don't ask on · 2 shells · ↓ to manage"].join('\n')

const h = vi.hoisted(() => ({
  messages: [] as string[],
  pane: '' as string,
  restarts: 0,
}))

vi.mock('../web/context-guard-store.js', async () => {
  const { normalizeContextGuardConfig } = await import('../context-guard.js')
  return {
    readContextGuardConfig: () => normalizeContextGuardConfig({ enabled: true, limitTokens: 200_000, backgroundWorkDeferMaxMinutes: 30 }),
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
vi.mock('../web/system-directive.js', () => ({ sendSystemDirective: async () => 'sent' }))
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
  readContextTokensFromProjectDir: () => 199_000, // 99.5% of the pinned 200k
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => T0 - 120 * MIN,
  readTranscriptTailFromProjectDir: () => null,
  readLastTurnActivityMs: () => null,
  readTranscriptSessionFromProjectDir: () => null,
  readLastCompactionFromProjectDir: () => null,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => {} }))
vi.mock('../db.js', () => ({
  createAgentMessage: (_from: string, _to: string, content: string, tag?: string) => {
    if (tag === 'context-guard restart notice') h.messages.push(content)
    return { id: 1 }
  },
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
    h.messages = []
    h.pane = IDLE_PANE
    h.restarts = 0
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

  it('hard threshold, idle pane, no background work: asked on the first sweep, restarted on the next, no kill line', async () => {
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    expect(h.restarts).toBe(0)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    await vi.advanceTimersByTimeAsync(0.5 * MIN)
    expect(h.restarts).toBe(1)
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0]).not.toContain('HATTERMUNK')
  })

  it('hard threshold with shells: handoff request, no restart while the shells run, then the capped restart names the killed work', async () => {
    h.pane = SHELL_PANE
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    writeFileSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), '# handoff\n')
    // 25 more minutes: handoff written, hard threshold, shells still running.
    await vi.advanceTimersByTimeAsync(25 * MIN)
    expect(h.restarts).toBe(0)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    // Past the 30-minute cap: the restart goes ahead and says what it killed.
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(h.restarts).toBe(1)
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0]).toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
    expect(h.messages[0]).toContain('HATTERMUNK')
    expect(h.messages[0]).toContain('2 shell')
  })

  it('shells end before the cap: the restart follows with no kill line', async () => {
    h.pane = SHELL_PANE
    const runner = await boot()
    await vi.advanceTimersByTimeAsync(4.5 * MIN)
    writeFileSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), '# handoff\n')
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(h.restarts).toBe(0)
    h.pane = IDLE_PANE
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(h.restarts).toBe(1)
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    expect(h.messages[0]).not.toContain('HATTERMUNK')
    expect(h.messages[0]).not.toContain(BACKGROUND_WORK_CAP_REASON_MARKER)
  })
})
