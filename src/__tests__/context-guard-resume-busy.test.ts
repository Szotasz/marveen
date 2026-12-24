// ISSUE3930RESUMEBUSY: a restarted session that is seen WORKING at the 20-minute ready deadline is not given up on. The
// guard waits on, sweep by sweep, up to the obligation's 30-minute edge. What counts as working is a positive sign: a
// fresh turn line in the transcript of the session in the pane, or a pane that reads busy. Same harness as
// context-guard-delivery-hold.test.ts (the REAL runner and state machine), with real transcript files.

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(homedir(), '.cgbusy-test-'))
const STORE = join(ROOT, 'store')
const CFG = join(ROOT, 'cfg')

vi.mock('../config.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  MAIN_AGENT_ID: 'marveen',
  PROJECT_ROOT: ROOT,
  STORE_DIR: STORE,
}))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))

const T0 = 1_790_000_000_000
const MIN = 60_000
const OWN = '11111111-2222-4333-8444-555555555555'
const OTHER = '99999999-2222-4333-8444-555555555555'

const SEP = '─'.repeat(40)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const IDLE_PANE = ['  done.', '', SEP, '❯ ', SEP, FOOTER].join('\n')
const BUSY_PANE = ['✢ Combobulating… (52s · ↓ 2.6k tokens · thinking some more)', '', SEP, '❯ ', SEP, FOOTER].join('\n')

const h = vi.hoisted(() => ({
  ready: false,
  running: true,
  pane: null as string | null,
  session: null as string | null,
  notices: [] as string[],
  resumeSends: 0,
  restartAt: 0,
}))

vi.mock('../web/context-guard-store.js', async () => {
  const { normalizeContextGuardConfig } = await import('../context-guard.js')
  return { readContextGuardConfig: () => normalizeContextGuardConfig({ idleFlushEnabled: true, idleMinutes: 20 }) }
})
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  agentRunState: () => (h.running ? 'running' : 'stopped'),
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: async () => { h.restartAt = Date.now(); return { ok: true } },
  capturePane: (s: string) => (s.startsWith('agent-') ? h.pane : null),
  isSessionReadyForPrompt: async () => h.ready,
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
}))
vi.mock('../web/pane-session.js', () => ({ paneSessionId: () => h.session }))
vi.mock('../web/system-directive.js', () => ({
  sendSystemDirective: async (_name: string, _session: string, text: string) => {
    if (String(text).includes('Friss kontextussal')) h.resumeSends++
    return 'sent'
  },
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
  readAgentRunAsUser: () => null,
}))
vi.mock('../web/main-transcript-root.js', () => ({ configDirFor: () => CFG }))
vi.mock('../web/active-model.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()), // readLastTurnActivityMs and projectsDirFor are the real ones
  readContextTokensFromProjectDir: () => 600_000, // past idleFlushTokens
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => T0 - 120 * MIN, // quiet for 2 h
  readTranscriptTailFromProjectDir: () => null,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => {} }))
vi.mock('../db.js', () => ({
  createAgentMessage: (_from: string, _to: string, content: string, tag?: string) => {
    if (tag === 'context-guard resume give-up notice') h.notices.push(content)
    return { id: 1 }
  },
  countRestartQueueState: () => ({ pending: 0, failed: 0 }),
  getPendingMessages: () => [],
}))

type Runner = typeof import('../web/context-guard-runner.js')
type Hold = typeof import('../web/delivery-hold.js')
let timers: NodeJS.Timeout[] = []

async function boot(): Promise<{ runner: Runner; hold: Hold }> {
  vi.resetModules()
  const runner = await import('../web/context-guard-runner.js')
  const hold = await import('../web/delivery-hold.js')
  timers.push(runner.startContextGuardRunner())
  return { runner, hold }
}

/** The dashboard process dies: its timers and delivery loops go with it, the store stays. */
function dashboardDies(): void {
  for (const t of timers) clearInterval(t)
  timers = []
  const now = Date.now()
  vi.clearAllTimers()
  vi.setSystemTime(now)
}

const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * MIN)

/** Idle-flush request, handoff, restart. Time stands at the restart, which a sweep made: the next ones come 5, 10, ... minutes after it. */
async function restarted(runner: Runner): Promise<void> {
  await minutes(4.5)
  expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
  writeFileSync(join(ROOT, 'agents', 'boni', 'HANDOFF.md'), '# handoff\n')
  await minutes(0.5)
  expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
  expect(h.restartAt).toBe(Date.now())
}

/** A turn line, written now, in the transcript of this session. */
async function turn(session: string): Promise<void> {
  const { projectsDirFor } = await import('../web/active-model.js')
  const dir = projectsDirFor(join(ROOT, 'agents', 'boni'), CFG)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${session}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now()).toISOString(), message: { content: [] } }) + '\n')
}

beforeEach(() => {
  vi.stubEnv('ROUTER_BATCH_INJECT_AGENTS', 'some-other-agent')
  Object.assign(h, { ready: false, running: true, pane: IDLE_PANE, session: OWN, notices: [], resumeSends: 0, restartAt: 0 })
  for (const d of [STORE, CFG, join(ROOT, 'agents')]) rmSync(d, { recursive: true, force: true })
  mkdirSync(STORE, { recursive: true })
  mkdirSync(join(ROOT, 'agents', 'boni'), { recursive: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date(T0))
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const t of timers) clearInterval(t)
  timers = []
  vi.clearAllTimers()
  vi.useRealTimers()
})
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('a restarted session at the 20-minute ready deadline', () => {
  it('nothing shows work: given up on and reported, as before', async () => {
    const { runner } = await boot()
    await restarted(runner)
    await minutes(19)
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    expect(h.notices).toHaveLength(0)
    await minutes(1)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toContain(' 20 percen belul nem lett kesz')
  })

  it('a session that is not running is given up on, whatever its pane and transcript say', async () => {
    const { runner } = await boot()
    await restarted(runner)
    Object.assign(h, { running: false, pane: BUSY_PANE })
    await minutes(18)
    await turn(OWN)
    await minutes(2)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
  })

  it('an unknown pane and a turn older than one sweep show nothing', async () => {
    const { runner } = await boot()
    await restarted(runner)
    h.pane = null
    await minutes(15)
    await turn(OWN) // exactly 5 minutes old at the deadline
    await minutes(5)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
  })

  it('a fresh file of ANOTHER session in the same folder shows nothing', async () => {
    const { runner } = await boot()
    await restarted(runner)
    await turn(OWN)
    await minutes(18)
    await turn(OTHER)
    await minutes(2)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
  })

  it('nor does it when the pane\'s own session cannot be told', async () => {
    const { runner } = await boot()
    await restarted(runner)
    h.session = null
    await minutes(18)
    await turn(OTHER)
    await minutes(2)
    expect(h.notices).toHaveLength(1)
  })

  for (const [what, work] of [
    ['a busy pane, no transcript', async () => { h.pane = BUSY_PANE }],
    ['a fresh turn, a pane that does not read busy', async () => { await turn(OWN) }],
  ] as const) {
    it(`${what}: the guard waits on, and the resume goes out once when the session is free`, async () => {
      const { runner } = await boot()
      await restarted(runner)
      await minutes(18)
      await work()
      await minutes(4)
      expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
      expect(h.notices).toHaveLength(0)
      // Free between two sweeps: only the delivery loop looks then, at most 30 s apart.
      h.ready = true
      await minutes(0.5)
      expect(h.resumeSends).toBe(1)
      expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
      await minutes(15)
      expect(h.resumeSends).toBe(1)
      expect(h.notices).toHaveLength(0)
    })
  }

  it('it stops working after the deadline: the next sweep gives up, and says how long it waited', async () => {
    const { runner } = await boot()
    await restarted(runner)
    h.pane = BUSY_PANE
    await minutes(21)
    h.pane = IDLE_PANE
    await minutes(3)
    expect(h.notices).toHaveLength(0)
    await minutes(1)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toContain(' 25 percen belul nem lett kesz')
  })
})

describe('the 30-minute edge', () => {
  it('still in a turn: the resume lapses without a notice', async () => {
    const { runner } = await boot()
    await restarted(runner)
    for (let i = 0; i < 29; i++) { await minutes(1); await turn(OWN) }
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    await minutes(1)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    h.ready = true
    await minutes(10)
    expect(h.resumeSends).toBe(0)
    expect(h.notices).toHaveLength(0)
  })

  it('only the pane reads busy: one notice, and it does not claim that the agent is not running', async () => {
    const { runner } = await boot()
    await restarted(runner)
    h.pane = BUSY_PANE
    await turn(OWN)
    await minutes(29)
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    expect(h.notices).toHaveLength(0)
    await minutes(1)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toContain('30 perccel is foglaltnak látszik')
    expect(h.notices[0]).toContain('30 perce nem írt')
    expect(h.notices[0]).not.toContain('nem fut')
  })

  it('messages are held as long as the guard waits, and never past the edge plus one sweep', async () => {
    const { runner, hold } = await boot()
    await restarted(runner)
    const latest = h.restartAt + 35 * MIN
    h.pane = BUSY_PANE
    for (let i = 0; i < 29; i++) {
      await minutes(1)
      const held = hold.deliveryHoldFor('boni', Date.now())
      expect(held, `minute ${i + 1}`).toMatchObject({ phase: 'await-ready' })
      expect(held!.untilMs).toBeLessThanOrEqual(latest)
    }
    // From the stored deadline, not from the time of asking.
    const until = hold.deliveryHoldFor('boni', Date.now())!.untilMs
    expect(hold.deliveryHoldFor('boni', Date.now() + MIN)!.untilMs).toBe(until)
    await minutes(1)
    expect(hold.deliveryHoldFor('boni', Date.now())).toBeNull()
  })
})

describe('the deadline\'s step', () => {
  // The hold on the agent's messages ends one sweep after this deadline, so a step past the edge would hold them longer.
  it.each([
    ['far from the edge: one step', 20, 24],
    ['close to the edge: the edge itself', 28, 30],
  ])('%s', async (_what, atMin, deadlineMin) => {
    const { decideGuard, DEFAULT_CONTEXT_GUARD, INITIAL_GUARD_STATE, RESUME_WORKING_REASON } = await import('../context-guard.js')
    const nowMs = T0 + atMin * MIN
    const d = decideGuard(
      { ...INITIAL_GUARD_STATE, phase: 'await-ready', deadlineMs: nowMs },
      {
        nowMs, pct: null, running: true, paneIdle: false, paneBusy: true, paneBackgroundWork: false, sessionReady: false,
        handoffMtime: null, paneSaturated: false, dailyHandoffDue: false, periodicHandoffDue: false, taskCloseHandoffDue: false,
        contextTokens: null, idleMs: null, usageLimited: false, pendingResumeExpiresAtMs: T0 + 30 * MIN, resumeWork: 'pane',
      },
      DEFAULT_CONTEXT_GUARD,
    )
    expect(d.reason).toBe(RESUME_WORKING_REASON)
    expect(d.nextState.deadlineMs).toBe(T0 + deadlineMin * MIN)
  })
})

describe('a dashboard restarted meanwhile', () => {
  it('waits for the working session up to the same edge, not from the start again', async () => {
    const first = await boot()
    await restarted(first.runner)
    h.pane = BUSY_PANE
    await minutes(22)
    dashboardDies()
    const { runner } = await boot()
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    await minutes(4.5) // its first sweep, 26.5 minutes after the restart
    expect(runner.getHardGuardPhase('boni')).toBe('await-ready')
    await minutes(5.5) // the first one past the edge, 32 minutes after the restart
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toContain('foglaltnak látszik')
  })

  it('a free session gets the resume once', async () => {
    const first = await boot()
    await restarted(first.runner)
    h.pane = BUSY_PANE
    await minutes(22)
    dashboardDies()
    h.ready = true
    await boot()
    await minutes(10)
    expect(h.resumeSends).toBe(1)
    expect(h.notices).toHaveLength(0)
  })

  it('nothing owed: no wait, no prompt, no notice', async () => {
    h.pane = BUSY_PANE
    writeFileSync(join(STORE, 'context-guard-pending-resume.json'), '{}')
    const { runner } = await boot()
    expect(runner.getHardGuardPhase('boni')).not.toBe('await-ready')
    await minutes(35)
    expect(h.resumeSends).toBe(0)
    expect(h.notices).toHaveLength(0)
  })
})
