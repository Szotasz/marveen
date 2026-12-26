// The voice-channel fast path of the inbox-nudge watcher. A row FROM the voice
// channel (the owner speaking in a live call) is nudged within one fast interval, without the
// steady-stream guards; every other row keeps the 20 s path. The tmux and DB edges are mocked; the
// watcher's own decision and timer code is the real one. Sender ids are neutral fixtures.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const m = vi.hoisted(() => ({
  pending: [] as Array<{ id: number; from_agent: string; to_agent: string; created_at: number }>,
  ready: true,
  sendResult: 'sent' as 'sent' | 'aborted-busy' | 'skipped-locked',
  sendThrows: false,
  sends: [] as number[],
  sendGate: null as Promise<void> | null,
  voiceId: 'hangvonal' as string | null,
  frozen: false,
  batchMinutes: 0,
  alerts: 0,
}))

vi.mock('../db.js', () => ({ getPendingMessages: () => m.pending }))
// deliveryRank is the real one: the batch window's "any row above normal nudges at once" runs through it.
vi.mock('../delivery-order.js', async (importActual) => ({ ...(await importActual<typeof import('../delivery-order.js')>()), voiceChannelSenderId: () => m.voiceId }))
vi.mock('../web/main-agent.js', () => ({ MAIN_CHANNELS_SESSION: 'fougynok-channels' }))
vi.mock('../web/agent-process.js', () => ({
  sessionExistsOnHost: () => true,
  isSessionReadyForPrompt: async () => m.ready,
  clearFeedbackModalAndRecheck: async () => false,
  sendPromptToSession: async () => {
    m.sends.push(Date.now())
    if (m.sendGate) await m.sendGate
    if (m.sendThrows) throw new Error('tmux gone')
    return m.sendResult
  },
}))
vi.mock('../web/channel-monitor.js', () => ({ sendAlert: () => { m.alerts++ } }))
vi.mock('../web/fleet-freeze.js', () => ({
  whileNotFrozen: (_label: string, fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => (m.frozen ? undefined : fn(...a)),
}))
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => (k === 'INBOX_NUDGE_BATCH_MINUTES' ? m.batchMinutes : 'hu') }))
vi.mock('../web/agent-text-lang.js', () => ({ agentFacingLang: () => 'hu' as const }))

import * as W from '../web/inbox-nudge-watcher.js'
import { MAIN_AGENT_ID } from '../config.js'
import { setDeliveryHoldProbe } from '../web/delivery-hold.js'

const VOICE = 'hangvonal'
const nowSec = () => Math.floor(Date.now() / 1000)
const row = (id: number, from: string, ageSec = 0) => ({ id, from_agent: from, to_agent: 'fougynok', created_at: nowSec() - ageSec })
// Let the async tick bodies (awaits inside the timer callbacks) settle under fake timers.
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

beforeEach(() => {
  W._resetNudgeStateForTest()
  m.pending = []
  m.ready = true
  m.sendResult = 'sent'
  m.sendThrows = false
  m.sends = []
  m.sendGate = null
  m.voiceId = VOICE
  m.frozen = false
  m.batchMinutes = 0
  m.alerts = 0
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  setDeliveryHoldProbe(null)
})

describe('voice channel: nudged at once', () => {
  it('V1 a voice row is nudged within one fast interval of the running watcher (2 s, not 21-25 s)', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    const iv = W.startInboxNudgeWatcher()
    m.pending = [row(7, VOICE)]
    await vi.advanceTimersByTimeAsync(2_000)
    await settle()
    expect(m.sends.length).toBe(1)
    clearInterval(iv)
  })

  it('V2 the voice step alone nudges a 1 s old voice row (no MIN_PENDING_AGE, no debounce)', async () => {
    m.pending = [row(7, VOICE, 1)]
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(1)
  })
})

describe('other rows keep the old guards', () => {
  it('V3 a non-voice row is not nudged before the 20 s body runs, then nudged once', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    const iv = W.startInboxNudgeWatcher()
    m.pending = [row(5, 'tarsugynok')]
    await vi.advanceTimersByTimeAsync(19_000)
    await settle()
    expect(m.sends.length).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(m.sends.length).toBe(1)
    clearInterval(iv)
  })

  it('V4 the voice step ignores a non-voice row, and a lane that is off (voice id null)', async () => {
    m.pending = [row(5, 'tarsugynok', 1)]
    await W.runVoiceNudgeTick()
    m.voiceId = null
    m.pending = [row(6, VOICE, 1)]
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(0)
  })
})

describe('no nudge into a busy session', () => {
  it('V5 not prompt-ready -> nothing typed, and the row is retried once the session is ready', async () => {
    m.pending = [row(7, VOICE)]
    m.ready = false
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(0)
    m.ready = true
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(1)
  })

  it('V6 aborted-busy / a throwing send leave the row un-nudged, so the next step retries', async () => {
    m.pending = [row(7, VOICE)]
    m.sendResult = 'aborted-busy'
    await W.runVoiceNudgeTick()
    m.sendResult = 'sent'
    m.sendThrows = true
    await W.runVoiceNudgeTick()
    m.sendThrows = false
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(3)
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(3) // the third one landed: no more
  })
})

describe('no nudge storm', () => {
  it('V7 a burst of voice rows gets ONE nudge; only a newer voice row gets the next', async () => {
    m.pending = [row(3, VOICE), row(4, VOICE), row(5, VOICE)]
    await W.runVoiceNudgeTick()
    await W.runVoiceNudgeTick()
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(1)
    m.pending = [...m.pending, row(6, VOICE)]
    await W.runVoiceNudgeTick()
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(2)
  })

  it('V8 in the running watcher an undrained voice row gets one nudge in the first 60 s (the 20 s body keeps the debounce floor)', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    const iv = W.startInboxNudgeWatcher()
    m.pending = [row(7, VOICE), row(8, 'tarsugynok')]
    await vi.advanceTimersByTimeAsync(58_000)
    await settle()
    expect(m.sends.length).toBe(1)
    clearInterval(iv)
  })

  it('V9 the voice step and the 20 s body never send at the same time', async () => {
    // The 20 s body sends first and is still typing (the send is held open); a voice step in that gap
    // must not type a second nudge. (The other order is covered by the debounce floor, V8.)
    let open!: () => void
    m.sendGate = new Promise<void>((r) => { open = r })
    m.pending = [row(8, 'tarsugynok', 30), row(7, VOICE)]
    const b = W.runInboxNudgeTick()
    await settle()
    const a = W.runVoiceNudgeTick()
    await settle()
    open()
    await Promise.all([a, b])
    expect(m.sends.length).toBe(1)
  })

  it('V10 a frozen fleet runs no voice step', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    m.frozen = true
    const iv = W.startInboxNudgeWatcher()
    m.pending = [row(7, VOICE)]
    await vi.advanceTimersByTimeAsync(6_000)
    await settle()
    expect(m.sends.length).toBe(0)
    clearInterval(iv)
  })

  it('V12 a wall clock that steps back does not push the 20 s body out (the schedule is monotonic)', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 })
    const iv = W.startInboxNudgeWatcher()
    vi.setSystemTime(1_800_000_000_000 - 3_600_000) // the clock steps back an hour right after the start
    m.pending = [row(9, 'tarsugynok', 30)]
    await vi.advanceTimersByTimeAsync(20_000)
    await settle()
    expect(m.sends.length).toBe(1) // the body ran on its 20 s period, not an hour later
    clearInterval(iv)
  })
})

describe('INBOX_NUDGE_BATCH_MINUTES at the tick: the setting reaches the 20 s body', () => {
  const MIN = 60
  it('B1 with 15 minutes, a normal row 10 minutes old is not typed, one 15 minutes old is', async () => {
    m.batchMinutes = 15
    m.pending = [row(5, 'tarsugynok', 10 * MIN)]
    await W.runInboxNudgeTick()
    expect(m.sends.length).toBe(0)
    m.pending = [row(5, 'tarsugynok', 15 * MIN)]
    await W.runInboxNudgeTick()
    expect(m.sends.length).toBe(1)
  })

  it('B2 a row above normal (urgent, system) beside a young normal row nudges at once', async () => {
    m.batchMinutes = 15
    m.pending = [Object.assign(row(6, 'tarsugynok', 30), { urgent: 1 }),row(5, 'tarsugynok', 10 * MIN)]
    await W.runInboxNudgeTick()
    expect(m.sends.length).toBe(1)
  })

  it('B3 with the setting off (0) the same 10 minute old row is typed at once', async () => {
    m.batchMinutes = 0
    m.pending = [row(5, 'tarsugynok', 10 * MIN)]
    await W.runInboxNudgeTick()
    expect(m.sends.length).toBe(1)
  })
})

describe('a delivery hold on the main agent (#3930)', () => {
  const MIN = 60_000
  const T0 = 1_800_000_000_000
  /** The main agent is held until `untilMs`; any other agent for ever, so an ask for the wrong one shows. */
  const holdUntil = (untilMs: number) => setDeliveryHoldProbe((agent, now) => (
    agent !== MAIN_AGENT_ID || now < untilMs ? { phase: 'await-ready', untilMs } : null))
  const tickAt = async (ms: number) => { vi.setSystemTime(ms); await W.runInboxNudgeTick() }

  it('H1 nothing is typed while it lasts, and the first tick after it types once', async () => {
    vi.useFakeTimers({ now: T0 })
    m.pending = [row(5, 'tarsugynok', 60)]
    holdUntil(T0 + 25 * MIN)
    for (let t = 0; t < 25; t++) await tickAt(T0 + t * MIN)
    await tickAt(T0 + 25 * MIN - 1)
    expect(m.sends).toEqual([])
    await tickAt(T0 + 25 * MIN)
    expect(m.sends).toEqual([T0 + 25 * MIN])
    expect(m.alerts).toBe(0)
  })

  it('H2 no "drain did not claim" alert while it lasts', async () => {
    vi.useFakeTimers({ now: T0 })
    m.pending = [row(5, 'tarsugynok', 60)]
    for (let n = 0; n < W.MAX_STALE_NUDGES; n++) await tickAt(T0 + n * W.STALE_NUDGE_COOLDOWN_MS)
    expect(m.sends.length).toBe(W.MAX_STALE_NUDGES)
    holdUntil(T0 + 40 * MIN)
    await tickAt(T0 + 30 * MIN)
    expect(m.alerts).toBe(0)
    await tickAt(T0 + 40 * MIN)
    expect(m.alerts).toBe(1)
  })

  it('H3 an authenticated STOP or urgent row is not held, wherever it stands in the list', async () => {
    holdUntil(Infinity)
    const plain = row(5, 'tarsugynok', 60)
    const stop = Object.assign(row(6, 'system', 30), { content: '[STOP] most', stop_authorized: 1 })
    for (const passing of [stop, Object.assign(row(7, 'tarsugynok', 30), { urgent: 1 })]) {
      W._resetNudgeStateForTest()
      m.sends = []
      m.pending = [plain, passing]
      await W.runInboxNudgeTick()
      expect(m.sends.length).toBe(1)
    }
    W._resetNudgeStateForTest()
    m.sends = []
    m.pending = [Object.assign(row(8, 'tarsugynok', 60), { content: '[STOP] most' })]
    await W.runInboxNudgeTick()
    expect(m.sends).toEqual([])
  })

  it('H4 a live call is not held', async () => {
    holdUntil(Infinity)
    m.pending = [row(7, VOICE, 1)]
    await W.runVoiceNudgeTick()
    expect(m.sends.length).toBe(1)
  })
})

describe('decideVoiceNudge (pure)', () => {
  it('V11 the newest voice row above the last nudged id; null otherwise', () => {
    const rows = [{ id: 9, from_agent: VOICE }, { id: 4, from_agent: VOICE }, { id: 12, from_agent: 'tarsugynok' }]
    expect(W.decideVoiceNudge(rows, VOICE, 0)).toBe(9)
    expect(W.decideVoiceNudge(rows, VOICE, 9)).toBeNull()
    expect(W.decideVoiceNudge(rows, null, 0)).toBeNull()
    expect(W.decideVoiceNudge([], VOICE, 0)).toBeNull()
  })
})
