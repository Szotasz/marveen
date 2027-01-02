// HARDIDLE0102: an idle pane past hardPct is asked for a handoff before it is restarted. Before, one turn that crossed
// the whole act band between two sweeps and ended past hardPct was restarted at once, with no handoff written. Through
// the real runner, state machine and pane detection; only the process, the transcript and the send are mocked.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { detectPaneState } from '../pane-state.js'

const ROOT = mkdtempSync(join(homedir(), '.cghardidle-test-'))
const HANDOFF = join(ROOT, 'agents', 'boni', 'HANDOFF.md')
const MIN = 60_000
const T0 = 1_790_000_000_000
const LIMIT = 200_000
const HARD = 0.98 * LIMIT

const SEP = '─'.repeat(60)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const IDLE = ['⏺ Done.', '', '✻ Baked for 11s', '', SEP, '❯ ', SEP, FOOTER].join('\n')
const BUSY = ['⏺ Writing the handoff.', '', '✻ Combobulating… (12s · ↓ 1.2k tokens)', '', SEP, '❯ ', SEP, `${FOOTER} · esc to interrupt`].join('\n')
const API_ERROR = [
  '  ⎿  API Error: 400 messages.55.content.19: `thinking` or `redacted_thinking` blocks in the latest assistant message',
  '      cannot be modified. These blocks must remain as they were in the original response.',
  '', '✻ Sauteed for 1s', '', SEP, '❯ ', SEP, FOOTER,
].join('\n')
const DIALOG = ['⏺ Bash(npm test)', '', SEP, '  Do you want to proceed?', '  ❯ 1. Yes', '    2. No', '', '  Esc to cancel'].join('\n')
const SATURATED = ['⏺ Done.', '', SEP, '❯ ', SEP, `${FOOTER} · 100% context used`].join('\n')

interface Compaction { session: string; atMs: number; postTokens: number | null }
const h = vi.hoisted(() => ({
  pane: '' as string | null,
  tokens: 0,
  outcome: 'sent',
  onRequest: null as (() => void) | null,
  requests: [] as number[],
  restarts: [] as number[],
  compaction: null as Compaction | null,
}))

vi.mock('../config.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), MAIN_AGENT_ID: 'marveen', PROJECT_ROOT: ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} } }))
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
  capturePane: (s: string) => (s.startsWith('agent-') ? h.pane : null),
  isSessionReadyForPrompt: async () => false,
  noteSaturationBannerUntrusted: () => {},
  clearSaturationBannerOverride: () => {},
  tmuxInvocationFor: (args: string[]) => ({ file: 'tmux', args }),
}))
vi.mock('../web/system-directive.js', () => ({
  sendSystemDirective: async (_n: string, _s: string, text: string) => {
    if (text.includes('írj HANDOFF.md-t')) {
      h.requests.push(Date.now())
      if (h.outcome === 'sent') h.onRequest?.()
    }
    return h.outcome
  },
}))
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
  readAgentWorksourceChannel: () => false,
}))
vi.mock('../web/main-transcript-root.js', () => ({ configDirFor: () => undefined }))
vi.mock('../web/active-model.js', () => ({
  readContextTokensFromProjectDir: () => h.tokens,
  readActiveModelFromProjectDir: () => null,
  readTranscriptMtimeFromProjectDir: () => null,
  readTranscriptTailFromProjectDir: () => null,
  readLastTurnActivityMs: () => null,
  readTranscriptSessionFromProjectDir: () => 's1',
  readLastCompactionFromProjectDir: () => h.compaction,
}))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'marveen-channels' }))
vi.mock('../notify.js', () => ({ notifyChannel: async () => true }))
vi.mock('../db.js', () => ({ createAgentMessage: () => ({ id: 1 }), countRestartQueueState: () => ({ pending: 0, failed: 0 }), getPendingMessages: () => [] }))

let timers: NodeJS.Timeout[] = []
async function boot() {
  vi.resetModules()
  const runner = await import('../web/context-guard-runner.js')
  timers.push(runner.startContextGuardRunner())
  return runner
}
/** Moves the clock to this many minutes after the start. Full sweeps: 4.5, 5, 10, 15, ... */
const at = (min: number) => vi.advanceTimersByTimeAsync(T0 + min * MIN - Date.now())
const minutes = (times: number[]) => times.map((t) => (t - T0) / MIN)

function writeHandoff(ageMin = 0): void {
  writeFileSync(HANDOFF, '# handoff\n')
  const s = (Date.now() - ageMin * MIN) / 1000
  utimesSync(HANDOFF, s, s)
}

beforeEach(() => {
  rmSync(join(ROOT, 'store'), { recursive: true, force: true })
  rmSync(HANDOFF, { force: true })
  mkdirSync(join(ROOT, 'store'), { recursive: true })
  mkdirSync(join(ROOT, 'agents', 'boni'), { recursive: true })
  vi.useFakeTimers()
  vi.setSystemTime(new Date(T0))
  Object.assign(h, { pane: IDLE, tokens: 0.5 * LIMIT, outcome: 'sent', onRequest: null, requests: [], restarts: [], compaction: null })
  writeHandoff(600) // the previous session's handoff, ten hours old
})
afterEach(() => {
  for (const t of timers) clearInterval(t)
  timers = []
  vi.clearAllTimers()
  vi.useRealTimers()
})
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('an idle pane that jumped the act band between two sweeps', () => {
  it('the measured case: 86% on one sweep, 98% and idle on the next: asked, not restarted, and restarted once the handoff is written', async () => {
    h.tokens = 0.86 * LIMIT
    const runner = await boot()
    await at(5)
    expect(h.requests).toEqual([])
    h.onRequest = () => { h.pane = BUSY }
    h.tokens = HARD
    await at(10)
    expect(minutes(h.requests)).toEqual([10])
    expect(h.restarts).toEqual([])
    expect(runner.getHardGuardPhase('boni')).toBe('await-handoff')
    await at(11.5)
    writeHandoff()
    h.pane = IDLE
    await at(12)
    expect(minutes(h.restarts)).toEqual([12])
    expect(h.requests).toHaveLength(1)
  })

  it('no handoff comes: the next sweep restarts it, after exactly one request', async () => {
    await boot()
    await at(5)
    h.tokens = HARD
    await at(10)
    expect(minutes(h.requests)).toEqual([10])
    await at(14.9)
    expect(h.restarts).toEqual([])
    await at(15)
    expect(minutes(h.restarts)).toEqual([15])
    expect(h.requests).toHaveLength(1)
  })

  it('a request that did not reach the session does not hold it either: no re-send, the next sweep restarts', async () => {
    h.outcome = 'skipped'
    await boot()
    await at(5)
    h.tokens = HARD
    await at(15)
    expect(minutes(h.restarts)).toEqual([15])
    expect(h.requests).toHaveLength(1)
  })

  it('the agent works on the request for several sweeps: not asked again, not cut, restarted when idle with no handoff', async () => {
    h.onRequest = () => { h.pane = BUSY }
    await boot()
    await at(5)
    h.tokens = HARD
    await at(25)
    expect(h.requests).toHaveLength(1)
    expect(h.restarts).toEqual([])
    h.pane = IDLE
    await at(30)
    expect(minutes(h.restarts)).toEqual([30])
    expect(h.requests).toHaveLength(1)
  })

  it('the session compacts itself after the request: withdrawn, no restart, no second request', async () => {
    h.onRequest = () => { h.pane = BUSY }
    const runner = await boot()
    await at(5)
    h.tokens = HARD
    await at(10)
    h.compaction = { session: 's1', atMs: Date.now() + 20_000, postTokens: 0.05 * LIMIT }
    h.tokens = 0.05 * LIMIT
    h.pane = IDLE
    await at(60)
    expect(h.requests).toHaveLength(1)
    expect(h.restarts).toEqual([])
    expect(runner.getHardGuardPhase('boni')).not.toBe('await-handoff')
  })
})

describe('a pane that may be wedged is restarted at once, unasked, as before', () => {
  it.each([
    ['an API error', API_ERROR, 'error'],
    ['an open dialog', DIALOG, 'unknown'],
    ['an empty capture', '', 'unknown'],
    ['a failed capture', null, null],
  ] as const)('%s', async (_name, pane, state) => {
    if (pane !== null) expect(detectPaneState(pane)).toBe(state)
    await boot()
    await at(5)
    h.tokens = HARD
    h.pane = pane
    await at(10)
    expect(h.requests).toEqual([])
    expect(minutes(h.restarts)).toEqual([10])
  })
})

describe('the saturation net is unchanged', () => {
  it('a pane that shows 100% is never asked: restarted on the second sweep that sees it', async () => {
    expect(detectPaneState(SATURATED)).toBe('idle')
    await boot()
    await at(5)
    h.tokens = HARD
    h.pane = SATURATED
    await at(10)
    expect(h.restarts).toEqual([])
    await at(15)
    expect(minutes(h.restarts)).toEqual([15])
    expect(h.requests).toEqual([])
  })

  it('a pane that saturates after the request is restarted on the next sweep', async () => {
    await boot()
    await at(5)
    h.tokens = HARD
    h.onRequest = () => { h.pane = SATURATED }
    await at(15)
    expect(h.requests).toHaveLength(1)
    expect(minutes(h.restarts)).toEqual([15])
  })
})
