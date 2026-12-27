// CGUARDSEQPERSIST1220: an open handoff request survives a dashboard restart. The agent was told to write its handoff
// and stop, so the next dashboard process owes it the restart or the withdrawal. Behaviour tests through the real
// runner and state machine; a "dashboard restart" is vi.resetModules() plus a fresh start with nothing but store/.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(homedir(), '.cgreq-test-'))
const FILE = join(ROOT, 'store', 'context-guard-open-requests.json')
const PENDING = join(ROOT, 'store', 'context-guard-pending-resume.json')
const HANDOFF = join(ROOT, 'agents', 'boni', 'HANDOFF.md')
const MIN = 60_000
const T0 = 1_790_000_000_000

const h = vi.hoisted(() => ({
  panes: [100] as number[] | null,
  tokens: 180_000 as number | null,
  engine: 'claude',
  armed: true,
  lastTurn: 0,
  compaction: null as { session: string; atMs: number; postTokens: number | null } | null,
  send: (async () => 'sent') as () => Promise<string>,
  restarts: 0,
  directives: [] as string[],
  warn: [] as Array<{ why?: string }>,
}))

vi.mock('../config.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), MAIN_AGENT_ID: 'marveen', PROJECT_ROOT: ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: () => {}, warn: (o: { why?: string }) => { h.warn.push(o) }, debug: () => {}, error: () => {} } }))
vi.mock('../web/heavy-job-owner.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  sessionPanePids: () => h.panes,
  agentHeavyJobs: () => [],
}))
vi.mock('../web/context-guard-store.js', async () => {
  const { normalizeContextGuardConfig } = await import('../context-guard.js')
  return { readContextGuardConfig: () => normalizeContextGuardConfig({ enabled: h.armed, saturationRestart: h.armed, limitTokens: 200_000 }) }
})
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  agentRunState: () => 'running',
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: async () => { h.restarts++; return { ok: true } },
  capturePane: (s: string) =>
    s.startsWith('agent-') ? ['  done.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n') : null,
  isSessionReadyForPrompt: async () => false,
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
  tmuxInvocationFor: (args: string[]) => ({ file: 'tmux', args }),
}))
vi.mock('../web/system-directive.js', () => ({ sendSystemDirective: async (_n: string, _s: string, text: string) => {
  const outcome = await h.send()
  if (outcome === 'sent') h.directives.push(text)
  return outcome
} }))
vi.mock('../web/channel-monitor.js', () => ({
  hardRestartMarveenChannels: () => ({ ok: true }), lastMainRespawnAt: () => null, MARVEEN_POST_RESPAWN_GRACE_MS: 0, markAgentRestartPending: () => {},
}))
vi.mock('../web/stuck-tool-call-watcher.js', () => ({ shouldDeferForRecentRespawn: () => false }))
vi.mock('../web/agent-config.js', () => ({
  listAgentNames: () => ['boni'],
  listAllAgentNames: () => ['boni'],
  agentDir: (n: string) => join(ROOT, 'agents', n),
  readAgentModel: () => null,
  readAgentRemoteHost: () => null,
  readAgentEngineConfig: () => ({ engine: h.engine, codexConfigDir: null }),
  readAgentEngineConfigSafe: () => ({ engine: h.engine, codexConfigDir: null }),
  readAgentWorksourceChannel: () => true,
}))
vi.mock('../web/main-transcript-root.js', () => ({ configDirFor: () => undefined }))
vi.mock('../web/active-model.js', () => ({
  readContextTokensFromProjectDir: () => h.tokens,
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => h.lastTurn,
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
  getPendingMessages: () => [],
}))

type Runner = typeof import('../web/context-guard-runner.js')
let timer: NodeJS.Timeout | undefined

async function bootDashboard(): Promise<Runner> {
  clearInterval(timer)
  const now = Date.now()
  vi.clearAllTimers()
  vi.setSystemTime(now)
  vi.resetModules()
  const runner = await import('../web/context-guard-runner.js')
  timer = runner.startContextGuardRunner()
  return runner
}
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * MIN)
const kept = (): Record<string, { panes: number[]; state: { deadlineMs: number } }> => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf-8')) : {})
const withdrawn = () => h.directives.filter((d) => d.includes('Az átadás-kérés visszavonva'))
const requests = () => h.directives.length - withdrawn().length

/** The first dashboard process asks boni for a handoff at 90%. */
async function requested(): Promise<void> {
  const runner = await bootDashboard()
  await minutes(5)
  expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
  expect(requests()).toBe(1)
}

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(join(ROOT, 'store'), { recursive: true })
  mkdirSync(join(ROOT, 'agents', 'boni'), { recursive: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date(T0))
  Object.assign(h, { panes: [100], tokens: 180_000, engine: 'claude', armed: true, lastTurn: T0, compaction: null, send: async () => 'sent', restarts: 0, directives: [], warn: [] })
})
afterEach(() => {
  clearInterval(timer)
  vi.clearAllTimers()
  vi.useRealTimers()
})
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

describe('an open handoff request across a dashboard restart', () => {
  it('the measured case: the session compacted itself, and the next process withdraws the request', async () => {
    await requested()
    h.tokens = 90_000
    const next = await bootDashboard()
    expect(next.getHardGuardPhase('boni')).toBe('await-handoff')
    await minutes(10)
    expect(withdrawn()).toHaveLength(1)
    expect(h.restarts).toBe(0)
    expect(kept()).toEqual({})
  })

  it('a compaction recorded while the dashboard was down: withdrawn at the first sweep, and never again', async () => {
    await requested()
    h.tokens = 20_000
    h.compaction = { session: 'live', atMs: Date.now() + 1, postTokens: 20_000 }
    await bootDashboard()
    // One minute is the first look: two of them would withdraw it without the saved request time, too.
    await minutes(1)
    expect(withdrawn()).toHaveLength(1)
    expect(kept()).toEqual({})
    // The same line is still the newest one in the transcript of the next process.
    await bootDashboard()
    await minutes(15)
    expect(withdrawn()).toHaveLength(1)
    // Nor does it answer a later request.
    h.tokens = 180_000
    await minutes(5)
    expect(requests()).toBe(2)
    h.tokens = 20_000
    await minutes(4)
    expect(withdrawn()).toHaveLength(1)
    expect(h.restarts).toBe(0)
  })

  it('a handoff written meanwhile: the next process restarts the session, without a second request', async () => {
    await requested()
    await minutes(1)
    writeFileSync(HANDOFF, '# handoff\n')
    utimesSync(HANDOFF, Date.now() / 1000, Date.now() / 1000)
    await bootDashboard()
    await minutes(5)
    expect(h.restarts).toBe(1)
    expect(requests()).toBe(1)
    expect(kept()).toEqual({})
    expect(existsSync(PENDING)).toBe(true)
  })

  it('several dashboard restarts do not move the deadline', async () => {
    await requested()
    const { deadlineMs } = kept().boni!.state
    for (let i = 0; i < 3; i++) {
      await bootDashboard()
      await minutes(1)
      expect(kept().boni!.state.deadlineMs).toBe(deadlineMs)
    }
  })

  it.each([
    ['the session was replaced', () => { h.panes = [200] }, 'session replaced'],
    ['the agent moved to an unguarded engine', () => { h.engine = 'codex' }, 'engine not guarded'],
    ['the request is old', () => { vi.setSystemTime(kept().boni!.state.deadlineMs + 30 * MIN) }, 'too old'],
  ])('dropped with a warning when %s', async (_case, change, why) => {
    await requested()
    change()
    const next = await bootDashboard()
    expect(next.getHardGuardPhase('boni')).toBe('idle')
    expect(h.warn.map((w) => w.why)).toContain(why)
    expect(kept()).toEqual({})
  })

  it('a session that cannot be read at start is tried once more by the first sweep', async () => {
    await requested()
    h.panes = null
    await bootDashboard()
    expect(kept()).toHaveProperty('boni')
    h.panes = [100]
    h.tokens = 90_000
    await minutes(10)
    expect(withdrawn()).toHaveLength(1)
    expect(h.warn.map((w) => w.why)).not.toContain('session not readable')
  })

  it('still unreadable then: dropped with a warning', async () => {
    await requested()
    h.panes = null
    h.tokens = 90_000
    const next = await bootDashboard()
    await minutes(5)
    expect(next.getHardGuardPhase('boni')).toBe('idle')
    expect(h.warn.map((w) => w.why)).toContain('session not readable')
    expect(kept()).toEqual({})
  })

  it('still taken up just before it is too old, and with a window opened beside the old one', async () => {
    await requested()
    vi.setSystemTime(kept().boni!.state.deadlineMs + 30 * MIN - 1)
    h.panes = [100, 200]
    expect((await bootDashboard()).getHardGuardPhase('boni')).toBe('await-handoff')
  })

  it('the request stays with the session it went to: a later one there does not inherit it', async () => {
    await requested()
    h.panes = [200]
    h.tokens = 90_000
    await minutes(5) // the state changes and is written again
    expect(kept().boni!.state).toMatchObject({ sizeLowStreak: 1 })
    expect(kept().boni!.panes).toEqual([100])
    expect((await bootDashboard()).getHardGuardPhase('boni')).toBe('idle')
  })

  it('a resume owed to the same agent is the later state and wins', async () => {
    await requested()
    writeFileSync(PENDING, JSON.stringify({ boni: { restartedAtMs: Date.now(), handoffStaleMinutes: null, reason: 'x' } }))
    expect((await bootDashboard()).getHardGuardPhase('boni')).toBe('await-ready')
    expect(kept()).toEqual({})
  })

  it('a fresh restart from outside ends the persisted request too', async () => {
    const runner = await bootDashboard()
    await minutes(5)
    expect(kept()).toHaveProperty('boni')
    runner.endHandoffRequestOnFreshRestart('boni')
    expect(kept()).toEqual({})
  })
})

// Dani 52188: the file follows the state only once the directive landed.
describe('the dashboard stops, or the send fails, before the directive reached the agent', () => {
  const never = () => new Promise<string>(() => {})

  it('stopped while the request is being sent: the next process asks, and does not restart unasked', async () => {
    h.send = never
    const runner = await bootDashboard()
    await minutes(5)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    expect(kept()).toEqual({})
    h.send = async () => 'sent'
    await bootDashboard()
    await minutes(5)
    expect(requests()).toBe(1)
    expect(h.restarts).toBe(0)
    expect(kept()).toHaveProperty('boni')
  })

  it.each([
    ['was refused', async () => 'busy'],
    ['threw', async () => { throw new Error('tmux') }],
  ])('the request %s: later sweeps do not keep it either', async (_case, send) => {
    h.send = send
    const runner = await bootDashboard()
    await minutes(10)
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    expect(kept()).toEqual({})
  })

  it('stopped while the withdrawal is being sent: the next process withdraws it', async () => {
    await requested()
    h.tokens = 90_000
    h.send = never
    await minutes(10)
    expect(kept()).toHaveProperty('boni')
    h.send = async () => 'sent'
    await bootDashboard()
    await minutes(10)
    expect(withdrawn()).toHaveLength(1)
    expect(h.restarts).toBe(0)
    expect(kept()).toEqual({})
  })

  it('a withdrawal that failed is not sent again: the request is gone at once', async () => {
    const runner = await bootDashboard()
    await minutes(5)
    h.tokens = 90_000
    h.send = async () => 'busy'
    for (let i = 0; i < 15 && runner.getHardGuardPhase('boni') === 'await-handoff'; i++) await minutes(1)
    expect(runner.getHardGuardPhase('boni')).toBe('cooldown')
    expect(kept()).toEqual({})
  })

  it('a request ended from outside while it is being sent is not kept when the send lands', async () => {
    let land = (_: string) => {}
    h.send = () => new Promise((r) => { land = r })
    const runner = await bootDashboard()
    await minutes(5)
    runner.endHandoffRequestOnFreshRestart('boni')
    land('sent')
    await minutes(0)
    expect(requests()).toBe(1)
    expect(kept()).toEqual({})
  })
})

it('a second request in the sequence is on its way: the file keeps the first one, and a restart from outside ends it at once', async () => {
  const runner = await bootDashboard()
  await minutes(5)
  const first = kept()
  const asked = Date.now()
  h.tokens = 170_000
  await minutes(8)
  writeFileSync(HANDOFF, '# handoff\n')
  utimesSync(HANDOFF, asked / 1000 + 1, asked / 1000 + 1)
  h.lastTurn = asked + 7 * MIN // worked on after the handoff: the guard asks for a refresh
  let sends = 0
  h.send = () => { sends++; return new Promise(() => {}) }
  await minutes(1)
  expect(sends).toBe(1)
  expect(kept()).toEqual(first)
  runner.endHandoffRequestOnFreshRestart('boni')
  expect(kept()).toEqual({})
})

it('a guard switched off ends the persisted request', async () => {
  await requested()
  h.armed = false
  await minutes(5)
  expect(kept()).toEqual({})
})

describe('parseOpenRequests', () => {
  const good = { phase: 'await-handoff', handoffMtimeAtRequest: null, deadlineMs: T0, handoffRequestReason: 'r', sizeSequence: true }
  it('keeps a well-formed entry and drops one with a field of the wrong type', async () => {
    const { parseOpenRequests } = await import('../web/context-guard-request-store.js')
    expect(parseOpenRequests({ a: { panes: [1], state: good } }).a!.state).toMatchObject(good)
    const bad = [null, 7, {}, { panes: [], state: good }, { panes: ['1'], state: good }, { state: good },
      ...[{ phase: 'await-ready' }, { deadlineMs: '1' }, { handoffMtimeAtRequest: 'x' }, { handoffRequestReason: 5 }, { sizeSequence: 'yes' }, { staleRefreshCount: null }]
        .map((over) => ({ panes: [1], state: { ...good, ...over } }))]
    for (const entry of bad) expect(parseOpenRequests({ a: entry }), JSON.stringify(entry)).toEqual({})
    for (const raw of [null, [], 'x']) expect(parseOpenRequests(raw)).toEqual({})
  })

  it('a corrupt file is said and read as empty', async () => {
    writeFileSync(FILE, '{')
    expect((await bootDashboard()).getHardGuardPhase('boni')).toBe('idle')
    expect(h.warn.length).toBeGreaterThan(0)
  })
})
