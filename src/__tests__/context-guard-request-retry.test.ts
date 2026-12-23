// CGUARDREQRESEND1223: a handoff request that did not reach the session goes out again on the next sweep. Before, nobody
// repeated it, and the session was restarted at the deadline without having been asked. Behaviour tests through the real
// runner and state machine.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ROOT = mkdtempSync(join(homedir(), '.cgretry-test-'))
const FILE = join(ROOT, 'store', 'context-guard-open-requests.json')
const HANDOFF = join(ROOT, 'agents', 'boni', 'HANDOFF.md')
const MIN = 60_000
const T0 = 1_790_000_000_000

const h = vi.hoisted(() => ({
  tokens: 180_000,
  lastTurn: 0,
  send: (async () => 'sent') as () => Promise<string>,
  restarts: [] as number[],
  sent: [] as string[],
  tries: [] as number[],
  tried: [] as string[],
  warn: [] as Array<{ outcome?: string }>,
}))

vi.mock('../config.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), MAIN_AGENT_ID: 'marveen', PROJECT_ROOT: ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: () => {}, warn: (o: { outcome?: string }) => { h.warn.push(o) }, debug: () => {}, error: () => {} } }))
vi.mock('../web/heavy-job-owner.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  sessionPanePids: () => [100],
  agentHeavyJobs: () => [],
}))
vi.mock('../web/context-guard-store.js', async () => {
  const { normalizeContextGuardConfig } = await import('../context-guard.js')
  return { readContextGuardConfig: () => normalizeContextGuardConfig({ enabled: true, saturationRestart: true, limitTokens: 200_000 }) }
})
vi.mock('../web/agent-process.js', () => ({
  withTmuxBatch: (fn: () => unknown) => fn(),
  agentRunState: () => 'running',
  agentSessionName: (n: string) => `agent-${n}`,
  restartAgentProcess: async () => { h.restarts.push(Date.now()); return { ok: true } },
  capturePane: (s: string) =>
    s.startsWith('agent-') ? ['  done.', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n') : null,
  isSessionReadyForPrompt: async () => false,
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
  tmuxInvocationFor: (args: string[]) => ({ file: 'tmux', args }),
}))
vi.mock('../web/system-directive.js', () => ({ sendSystemDirective: async (_n: string, _s: string, text: string) => {
  h.tries.push(Date.now())
  h.tried.push(text)
  const outcome = await h.send()
  if (outcome === 'sent') h.sent.push(text)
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
  readAgentEngineConfig: () => ({ engine: 'claude', codexConfigDir: null }),
  readAgentEngineConfigSafe: () => ({ engine: 'claude', codexConfigDir: null }),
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
  readLastCompactionFromProjectDir: () => null,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => {} }))
vi.mock('../db.js', () => ({
  createAgentMessage: () => ({ id: 1 }),
  countRestartQueueState: () => ({ pending: 0, failed: 0 }),
  getPendingMessages: () => [],
}))

const { INITIAL_GUARD_STATE, normalizeContextGuardConfig, HANDOFF_RETRY_REASON_PREFIX, decideGuard } = await import('../context-guard.js')
type Runner = typeof import('../web/context-guard-runner.js')
let timer: NodeJS.Timeout | undefined
let runner: Runner

const TIMEOUT = normalizeContextGuardConfig({}).handoffTimeoutMinutes * MIN
const phase = () => runner.getHardGuardPhase('boni')
const failures = () => h.warn.filter((w) => w.outcome !== undefined)
const minutes = (n: number) => vi.advanceTimersByTimeAsync(n * MIN)
const kept = (): { deadlineMs: number } | undefined => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf-8')).boni?.state : undefined)
/** Goes on minute by minute until `done`, and says when that was. */
async function until(done: () => boolean, max = 60): Promise<number> {
  for (let i = 0; i < max; i++) {
    if (done()) return Date.now()
    await minutes(1)
  }
  throw new Error('never happened')
}

const busy = async () => 'aborted-busy'
const threw = async () => { throw new Error('tmux') }

beforeEach(async () => {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(join(ROOT, 'store'), { recursive: true })
  mkdirSync(join(ROOT, 'agents', 'boni'), { recursive: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date(T0))
  Object.assign(h, { tokens: 180_000, lastTurn: T0, send: async () => 'sent', restarts: [], sent: [], tries: [], tried: [], warn: [] })
  vi.resetModules()
  runner = await import('../web/context-guard-runner.js')
  timer = runner.startContextGuardRunner()
})
afterEach(() => {
  clearInterval(timer)
  vi.clearAllTimers()
  vi.useRealTimers()
})
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

describe('a handoff request that did not reach the session', () => {
  it.each([['was refused', busy], ['threw', threw]])('it %s: sent again, once, and the agent has its whole window from then', async (_case, send) => {
    h.send = send
    await until(() => h.tries.length >= 2)
    expect(h.sent).toEqual([])
    h.send = async () => 'sent'
    const landed = await until(() => h.sent.length === 1)
    expect(h.sent[0]).toContain('HANDOFF.md')
    expect(h.sent[0]).toContain('90%')
    expect(kept()!.deadlineMs).toBeGreaterThan(landed + TIMEOUT - 2 * MIN)
    const restarted = await until(() => h.restarts.length === 1)
    expect(restarted).toBeGreaterThanOrEqual(landed + TIMEOUT - 2 * MIN)
    expect(h.sent.filter((t) => t.includes('90%'))).toHaveLength(1)
  })

  it.each([['refused', busy], ['throwing', threw]])('it never gets there (%s): said each time, and restarted at the first deadline', async (_case, send) => {
    h.send = send
    await until(() => h.restarts.length === 1)
    const first = h.tries[0]!
    expect(h.restarts[0]).toBeGreaterThanOrEqual(first + TIMEOUT - 2 * MIN)
    expect(h.restarts[0]).toBeLessThan(first + TIMEOUT + 7 * MIN)
    expect(failures().length).toBeGreaterThan(2)
  })

  it('a dashboard restart meanwhile: the request the agent never got is not taken up', async () => {
    h.send = busy
    await until(() => h.tries.length >= 3)
    expect(kept()).toBeUndefined()
  })

  it('ended from outside while the failing send ran: it stays ended', async () => {
    let fail = (_: string) => {}
    h.send = () => new Promise((r) => { fail = r })
    await until(() => h.tries.length >= 1)
    runner.endHandoffRequestOnFreshRestart('boni')
    const after = phase()
    expect(after).not.toBe('await-handoff')
    fail('aborted-busy')
    await minutes(0)
    expect(phase()).toBe(after)
    expect(failures()).toEqual([])
  })

  it('a refresh that failed is asked again in its own words, and the deadline stays', async () => {
    await until(() => h.sent.length === 1)
    const { deadlineMs } = kept()!
    // Written, and ten minutes of work after it.
    writeFileSync(HANDOFF, '# handoff\n')
    utimesSync(HANDOFF, Date.now() / 1000 - 600, Date.now() / 1000 - 600)
    h.lastTurn = Date.now()
    h.send = busy
    await until(() => h.tries.length >= 2, 15)
    h.send = async () => 'sent'
    await until(() => h.sent.length === 2, 10)
    const [first, failed, again] = h.tried
    expect(failed!.slice(0, 60)).not.toBe(first!.slice(0, 60))
    expect(again).toBe(h.sent[1])
    expect(again!.slice(0, 60)).toBe(failed!.slice(0, 60))
    expect(kept()!.deadlineMs).toBe(deadlineMs)
  })

  it('a refresh that lands after a first request that never did goes out once', async () => {
    h.send = busy
    await until(() => h.tries.length >= 2)
    // The agent wrote one on its own, and worked ten minutes after it.
    writeFileSync(HANDOFF, '# handoff\n')
    utimesSync(HANDOFF, Date.now() / 1000 - 600, Date.now() / 1000 - 600)
    h.lastTurn = Date.now()
    h.send = async () => 'sent'
    await until(() => h.sent.length === 1, 15)
    await until(() => h.restarts.length === 1)
    expect(h.sent.filter((t) => t.slice(0, 60) === h.sent[0]!.slice(0, 60))).toHaveLength(1)
  })

  it('a handoff the agent wrote on its own ends the repeats', async () => {
    h.send = busy
    await until(() => h.tries.length >= 2)
    writeFileSync(HANDOFF, '# handoff\n')
    utimesSync(HANDOFF, Date.now() / 1000, Date.now() / 1000)
    h.lastTurn = Date.now()
    const tries = h.tries.length
    await until(() => h.restarts.length === 1, 15)
    expect(h.tries).toHaveLength(tries)
  })
})

describe('the decision for an unsent request', () => {
  const cfg = normalizeContextGuardConfig({ enabled: true })
  const inputs = (over: object) => ({
    nowMs: T0, running: true, pct: 0.9, handoffMtime: null, paneSaturated: false, paneIdle: true, paneBusy: false, sessionReady: false,
    pendingResumeExpiresAtMs: null, ...over,
  }) as unknown as Parameters<typeof decideGuard>[1]
  const state = (over: object) => ({
    ...INITIAL_GUARD_STATE, phase: 'await-handoff' as const, deadlineMs: T0 + 5 * MIN, handoffMtimeAtRequest: null, requestUnsent: true, handoffRequestReason: 'why', ...over,
  })

  it('asked again with a whole window, for the original reason', () => {
    const d = decideGuard(state({}), inputs({}), cfg)
    expect(d.action).toBe('request-handoff')
    expect(d.reason.startsWith(HANDOFF_RETRY_REASON_PREFIX)).toBe(true)
    expect(d.nextState).toMatchObject({ phase: 'await-handoff', requestUnsent: false, handoffRequestReason: 'why', deadlineMs: T0 + TIMEOUT, requestedAtMs: T0 })
  })

  it('a refresh that failed does not move the deadline', () => {
    expect(decideGuard(state({ staleRefreshCount: 1 }), inputs({}), cfg).nextState.deadlineMs).toBe(T0 + 5 * MIN)
  })

  it.each([
    ['the re-send after a usage limit', { handoffParkedByLimit: true }, {}],
    ['the stale refresh', { handoffMtimeAtRequest: 1 }, { handoffMtime: T0 - 20 * MIN, idleMs: 0 }],
  ])('%s takes the place of the unsent request: the next sweep does not ask again', (_name, st, inp) => {
    const d = decideGuard(state(st), inputs(inp), cfg)
    expect(d.action).toBe('request-handoff')
    expect(d.reason.startsWith(HANDOFF_RETRY_REASON_PREFIX)).toBe(false)
    expect(decideGuard(d.nextState, inputs({ ...inp, nowMs: T0 + MIN }), cfg).action).toBe('none')
  })

  it('at the deadline, and at the hard threshold: restarted, not asked again', () => {
    const late = decideGuard(state({ deadlineMs: T0 }), inputs({}), cfg)
    expect(late.action).toBe('restart')
    expect(late.reason).toContain('did not reach the session')
    expect(decideGuard(state({}), inputs({ pct: cfg.hardPct }), cfg).action).toBe('restart')
  })

  it('a request that landed is not asked again', () => {
    expect(decideGuard(state({ requestUnsent: false }), inputs({}), cfg).action).toBe('none')
    expect(decideGuard(state({ requestUnsent: false, deadlineMs: T0 }), inputs({}), cfg).reason).toBe('handoff timeout -- force restart')
  })
})
