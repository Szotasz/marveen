import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkDeliveryProgress,
  DeliveryProgressWatcher,
  type DeliveryPaneSnapshot,
  type DeliveryProgressConfig,
  type DeliveryProgressDeps,
  type DeliveryProgressEvidence,
  type DeliveryProgressRequest,
} from '../web/delivery-progress-watch.js'

const config: DeliveryProgressConfig = {
  graceMs: 1_000,
  cooldownMs: 10_000,
  pollMs: 1_000,
  maxAgeMs: 60_000,
  maxAgents: 4,
  maxMessages: 4,
}

const request = (overrides: Partial<DeliveryProgressRequest> = {}): DeliveryProgressRequest => ({
  agent: 'agent-a',
  msgId: 1,
  sentAtMs: 1_000,
  local: true,
  ...overrides,
})

const evidence = (overrides: Partial<DeliveryProgressEvidence> = {}): DeliveryProgressEvidence => ({
  pending: true,
  ownAlert: false,
  progress: 'waiting',
  lastTurnActivityMs: 500,
  ...overrides,
})

const pane = (overrides: Partial<DeliveryPaneSnapshot> = {}): DeliveryPaneSnapshot => ({
  state: 'idle',
  text: '',
  turnInFlight: false,
  ...overrides,
})

function deps(overrides: Partial<DeliveryProgressDeps> = {}): DeliveryProgressDeps {
  return {
    now: () => Date.now(),
    read: vi.fn(async () => evidence()),
    pane: vi.fn(async () => pane()),
    children: vi.fn(async () => false),
    leader: vi.fn(() => 'leader-a'),
    notify: vi.fn(async () => {}),
    ...overrides,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('checkDeliveryProgress', () => {
  it('treats closed, own-alert and observed progress as terminal without pane IO', async () => {
    vi.setSystemTime(10_000)
    const cases = [
      evidence({ pending: false }),
      evidence({ ownAlert: true }),
      evidence({ progress: 'progress' }),
    ]
    for (const item of cases) {
      const d = deps({ read: vi.fn(async () => item) })
      const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)
      expect(result.terminal).toBe(true)
      expect(d.pane).not.toHaveBeenCalled()
      expect(d.children).not.toHaveBeenCalled()
      expect(d.notify).not.toHaveBeenCalled()
    }
  })

  it('alerts an arrival-only technical stall when every positive gate holds', async () => {
    vi.setSystemTime(10_000)
    const d = deps({
      read: vi.fn(async () => evidence({ lastTurnActivityMs: 4_000 })),
      pane: vi.fn(async () => pane({ text: 'synthetic-pane-marker' })),
    })
    const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)

    expect(result).toEqual({ outcome: 'alerted', terminal: false, lastAlertAtMs: 10_000 })
    expect(d.children).toHaveBeenCalledWith('agent-a')
    expect(d.notify).toHaveBeenCalledTimes(1)
    const [leader, content] = vi.mocked(d.notify).mock.calls[0]
    expect(leader).toBe('leader-a')
    expect(content).toContain('[DELIVERY-PROGRESS]')
    expect(content).toContain('agent=agent-a')
    expect(content).toContain('msgId=1')
    expect(content).toContain('reason=idle-no-activity')
    expect(content).toMatch(/age=\d+/)
    expect(content).not.toContain('synthetic-pane-marker')
  })

  it('alerts model-refusal without child or activity proof', async () => {
    vi.setSystemTime(10_000)
    const d = deps({
      read: vi.fn(async () =>
        evidence({ progress: 'model-refusal', lastTurnActivityMs: 9_999 }),
      ),
      children: vi.fn(async () => null),
    })
    const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)

    expect(result.outcome).toBe('alerted')
    expect(d.children).not.toHaveBeenCalled()
    expect(d.notify).toHaveBeenCalledTimes(1)
    expect(vi.mocked(d.notify).mock.calls[0][1]).toContain('reason=model-refusal')
  })

  it('alerts a recognized refusal banner while anchored in waiting', async () => {
    vi.setSystemTime(10_000)
    const d = deps({
      read: vi.fn(async () => evidence({ lastTurnActivityMs: 9_999 })),
      pane: vi.fn(async () => pane({ text: "This content can't be shown" })),
      children: vi.fn(async () => null),
    })
    const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)

    expect(result.outcome).toBe('alerted')
    expect(d.children).not.toHaveBeenCalled()
    expect(vi.mocked(d.notify).mock.calls[0][1]).toContain('reason=pane-refusal')
  })

  it('does not alert for remote, not-due, unseen, unknown or busy evidence', async () => {
    vi.setSystemTime(10_000)
    const cases: Array<{
      req: DeliveryProgressRequest
      d: DeliveryProgressDeps
    }> = [
      { req: request({ sentAtMs: 5_000, local: false }), d: deps() },
      {
        req: request({ sentAtMs: 9_500 }),
        d: deps({ read: vi.fn(async () => evidence({ lastTurnActivityMs: 9_000 })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ read: vi.fn(async () => evidence({ progress: 'unseen' })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ read: vi.fn(async () => evidence({ progress: 'unknown' })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ read: vi.fn(async () => evidence({ pending: null })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ pane: vi.fn(async () => pane({ state: 'busy' })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ pane: vi.fn(async () => pane({ state: 'dead' })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ pane: vi.fn(async () => pane({ state: 'unknown' })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ pane: vi.fn(async () => pane({ turnInFlight: true })) }),
      },
      {
        req: request({ sentAtMs: 5_000 }),
        d: deps({ pane: vi.fn(async () => pane({ turnInFlight: null })) }),
      },
    ]

    for (const { req, d } of cases) {
      const result = await checkDeliveryProgress(req, d, config, null)
      // Remote requests are rejected outright; all other cases stay retryable.
      expect(result.terminal).toBe(req.local === false)
      expect(d.notify).not.toHaveBeenCalled()
      expect(d.children).not.toHaveBeenCalled()
    }
  })

  it('never treats unknown child or activity evidence as idle', async () => {
    vi.setSystemTime(10_000)
    const unknownChild = deps({
      read: vi.fn(async () => evidence({ lastTurnActivityMs: 4_000 })),
      children: vi.fn(async () => null),
    })
    const unknownActivity = deps({
      read: vi.fn(async () => evidence({ lastTurnActivityMs: null })),
      children: vi.fn(async () => false),
    })
    const childPresent = deps({
      read: vi.fn(async () => evidence({ lastTurnActivityMs: 4_000 })),
      children: vi.fn(async () => true),
    })

    for (const d of [unknownChild, unknownActivity, childPresent]) {
      const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)
      expect(result.outcome).toBe(d === childPresent ? 'waiting' : 'unknown')
      expect(result.terminal).toBe(false)
      expect(d.notify).not.toHaveBeenCalled()
    }
  })

  it('does not consume cooldown when notify fails', async () => {
    vi.setSystemTime(20_000)
    const failing = deps({
      notify: vi.fn(async () => {
        throw new Error('synthetic notify failure')
      }),
    })
    const failed = await checkDeliveryProgress(
      request({ sentAtMs: 5_000 }),
      failing,
      config,
      2_000,
    )
    expect(failed).toEqual({ outcome: 'unknown', terminal: false, lastAlertAtMs: 2_000 })

    const succeeding = deps()
    const retried = await checkDeliveryProgress(
      request({ sentAtMs: 5_000 }),
      succeeding,
      config,
      failed.lastAlertAtMs,
    )
    expect(retried).toEqual({ outcome: 'alerted', terminal: false, lastAlertAtMs: 20_000 })
    expect(succeeding.notify).toHaveBeenCalledTimes(1)
  })

  it('rate limits per recipient using the supplied last alert time', async () => {
    vi.setSystemTime(10_000)
    const d = deps()
    const limited = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, 9_500)
    expect(limited).toEqual({ outcome: 'cooldown', terminal: false, lastAlertAtMs: 9_500 })
    expect(d.notify).not.toHaveBeenCalled()

    const allowed = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, 0)
    expect(allowed.outcome).toBe('alerted')
    expect(d.notify).toHaveBeenCalledTimes(1)
  })

  it('only notifies the injected leader, never self or an owner fallback', async () => {
    vi.setSystemTime(10_000)
    for (const leader of [null, 'agent-a', 'not a safe leader']) {
      const d = deps({ leader: vi.fn(() => leader) })
      const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)
      expect(result.outcome).toBe('no-leader')
      expect(d.notify).not.toHaveBeenCalled()
    }

    const d = deps({ leader: vi.fn(() => 'leader-b') })
    const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)
    expect(result.outcome).toBe('alerted')
    expect(vi.mocked(d.notify).mock.calls[0][0]).toBe('leader-b')
  })

  it('returns nonterminal unknown for malformed requests and dependency exceptions', async () => {
    vi.setSystemTime(10_000)
    const malformed = [
      request({ agent: 'bad agent' }),
      request({ msgId: 0 }),
      request({ msgId: 1.5 }),
      request({ sentAtMs: Number.NaN }),
      request({ sentAtMs: -1 }),
    ]
    for (const req of malformed) {
      const d = deps()
      const result = await checkDeliveryProgress(req, d, config, null)
      expect(result.terminal).toBe(true)
      expect(d.notify).not.toHaveBeenCalled()
    }

    const badConfig = await checkDeliveryProgress(
      request({ sentAtMs: 5_000 }),
      deps(),
      { ...config, graceMs: Number.NaN },
      null,
    )
    expect(badConfig).toEqual({ outcome: 'unknown', terminal: false, lastAlertAtMs: null })

    const throwing = [
      deps({ now: () => { throw new Error('synthetic now failure') } }),
      deps({ read: vi.fn(async () => { throw new Error('synthetic read failure') }) }),
      deps({ pane: vi.fn(async () => { throw new Error('synthetic pane failure') }) }),
      deps({ children: vi.fn(async () => { throw new Error('synthetic child failure') }) }),
      deps({ leader: vi.fn(() => { throw new Error('synthetic leader failure') }) }),
    ]
    for (const d of throwing) {
      const result = await checkDeliveryProgress(request({ sentAtMs: 5_000 }), d, config, null)
      expect(result).toEqual({ outcome: 'unknown', terminal: false, lastAlertAtMs: null })
    }
  })
})

describe('DeliveryProgressWatcher', () => {
  it('schedules without observation IO and checks at sentAt + grace', async () => {
    const d = deps({ read: vi.fn(async () => evidence({ lastTurnActivityMs: 500 })) })
    const watcher = new DeliveryProgressWatcher(d, config)

    expect(watcher.schedule(request())).toBe(true)
    expect(d.read).not.toHaveBeenCalled()
    expect(d.pane).not.toHaveBeenCalled()
    expect(d.notify).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_999)
    expect(d.read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(1)
    expect(d.notify).toHaveBeenCalledTimes(1)
    watcher.dispose()
  })

  it('checks an overdue message on the next turn', async () => {
    vi.setSystemTime(5_000)
    const d = deps()
    const watcher = new DeliveryProgressWatcher(d, config)
    expect(watcher.schedule(request({ sentAtMs: 1_000 }))).toBe(true)

    await vi.advanceTimersByTimeAsync(0)
    expect(d.read).toHaveBeenCalledTimes(1)
    watcher.dispose()
  })

  it('dedups msgId per agent and retains the original timestamp', async () => {
    const d = deps()
    const watcher = new DeliveryProgressWatcher(d, config)
    expect(watcher.schedule(request({ msgId: 7, sentAtMs: 1_000 }))).toBe(true)
    expect(watcher.schedule(request({ msgId: 7, sentAtMs: 0 }))).toBe(false)

    await vi.advanceTimersByTimeAsync(1_999)
    expect(d.read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(1)
    expect(vi.mocked(d.read).mock.calls[0][0].sentAtMs).toBe(1_000)
    watcher.dispose()
  })

  it('removes terminal observations and advances to the next oldest request', async () => {
    const d = deps({
      read: vi.fn(async (r: DeliveryProgressRequest) =>
        r.msgId === 1 ? evidence({ pending: false }) : evidence({ pending: false }),
      ),
    })
    const watcher = new DeliveryProgressWatcher(d, config)
    expect(watcher.schedule(request({ msgId: 1, sentAtMs: 1_000 }))).toBe(true)
    expect(watcher.schedule(request({ msgId: 2, sentAtMs: 1_500 }))).toBe(true)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(vi.mocked(d.read).mock.calls.map(call => call[0].msgId)).toEqual([1])
    await vi.advanceTimersByTimeAsync(499)
    expect(d.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(vi.mocked(d.read).mock.calls.map(call => call[0].msgId)).toEqual([1, 2])
    expect(d.notify).not.toHaveBeenCalled()
    watcher.dispose()
  })

  it('does not re-arm an observed oldest request when a newer message arrives', async () => {
    const d = deps({ pane: vi.fn(async () => pane({ state: 'busy' })) })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ msgId: 1, sentAtMs: 1_000 }))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(d.read).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(500)
    expect(watcher.schedule(request({ msgId: 2, sentAtMs: 1_500 }))).toBe(true)
    await vi.advanceTimersByTimeAsync(499)
    expect(d.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(2)
    watcher.dispose()
  })

  it('checks a newly queued older request at its own due time', async () => {
    vi.setSystemTime(5_000)
    const d = deps({ pane: vi.fn(async () => pane({ state: 'busy' })) })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ msgId: 1, sentAtMs: 1_000 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(d.read).toHaveBeenCalledTimes(1)

    expect(watcher.schedule(request({ msgId: 2, sentAtMs: 500 }))).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(d.read).toHaveBeenCalledTimes(2)
    expect(vi.mocked(d.read).mock.calls[1][0].msgId).toBe(2)
    watcher.dispose()
  })

  it('returns to a previously checked request at poll cadence after an older terminal one', async () => {
    const d = deps({
      read: vi.fn(async (r: DeliveryProgressRequest) =>
        r.msgId === 2 ? evidence({ pending: false }) : evidence({ lastTurnActivityMs: 500 }),
      ),
      pane: vi.fn(async () => pane({ state: 'busy' })),
    })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ msgId: 1, sentAtMs: 1_000 }))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(d.read).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(500)
    watcher.schedule(request({ msgId: 2, sentAtMs: 500 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(d.read).toHaveBeenCalledTimes(2)
    expect(vi.mocked(d.read).mock.calls[1][0].msgId).toBe(2)

    // The older terminal check must not move the existing retry earlier or later.
    await vi.advanceTimersByTimeAsync(499)
    expect(d.read).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(3)
    expect(vi.mocked(d.read).mock.calls[2][0].msgId).toBe(1)
    watcher.dispose()
  })

  it('retries a busy pane and alerts once it becomes idle', async () => {
    const d = deps({
      pane: vi
        .fn()
        .mockResolvedValueOnce(pane({ state: 'busy' }))
        .mockResolvedValue(pane({ state: 'idle' })),
    })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ sentAtMs: 1_000 }))

    await vi.advanceTimersByTimeAsync(2_000)
    expect(d.pane).toHaveBeenCalledTimes(1)
    expect(d.notify).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(d.pane).toHaveBeenCalledTimes(2)
    expect(d.notify).toHaveBeenCalledTimes(1)
    watcher.dispose()
  })

  it('keeps per-agent cooldown after an alert and retries failed notify', async () => {
    const notify = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic notify failure'))
      .mockResolvedValue(undefined)
    const d = deps({ notify })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ sentAtMs: 1_000 }))

    await vi.advanceTimersByTimeAsync(2_000)
    expect(notify).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(notify).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(notify).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(notify).toHaveBeenCalledTimes(3)
    watcher.dispose()
  })

  it('does not check a queued request early after an older one expires', async () => {
    const d = deps({ pane: vi.fn(async () => pane({ state: 'busy' })) })
    const watcher = new DeliveryProgressWatcher(d, {
      ...config,
      graceMs: 1_000,
      maxAgeMs: 5_000,
      pollMs: 1_000,
    })
    watcher.schedule(request({ msgId: 1, sentAtMs: 0 }))
    watcher.schedule(request({ msgId: 2, sentAtMs: 4_500 }))

    await vi.advanceTimersByTimeAsync(4_000)
    expect(d.read).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(d.read).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(499)
    expect(d.read).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(5)
    expect(vi.mocked(d.read).mock.calls[4][0].msgId).toBe(2)
    watcher.dispose()
  })

  it('honors a checked request retry time when an older entry expires', async () => {
    const d = deps({ pane: vi.fn(async () => pane({ state: 'busy' })) })
    const watcher = new DeliveryProgressWatcher(d, {
      ...config,
      graceMs: 1_000,
      maxAgeMs: 5_000,
      pollMs: 1_000,
    })
    watcher.schedule(request({ msgId: 1, sentAtMs: 4_000 }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(d.read).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(500)
    watcher.schedule(request({ msgId: 2, sentAtMs: 500 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(d.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(499)
    expect(d.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(2)
    expect(vi.mocked(d.read).mock.calls[1][0].msgId).toBe(1)
    watcher.dispose()
  })

  it('never retries busy observations faster than one second', async () => {
    const d = deps({ pane: vi.fn(async () => pane({ state: 'busy' })) })
    const watcher = new DeliveryProgressWatcher(d, { ...config, pollMs: 10 })
    watcher.schedule(request({ sentAtMs: 1_000 }))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(d.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(d.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(d.read).toHaveBeenCalledTimes(2)
    watcher.dispose()
  })

  it('expires waiting messages at maxAgeMs without observing them', async () => {
    const d = deps({ pane: vi.fn(async () => pane({ state: 'busy' })) })
    const watcher = new DeliveryProgressWatcher(d, { ...config, maxAgeMs: 5_000 })
    watcher.schedule(request({ sentAtMs: 1_000 }))

    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(d.read).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(d.read).toHaveBeenCalledTimes(4)
    expect(d.notify).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(d.read).toHaveBeenCalledTimes(4)
    watcher.dispose()
  })

  it('serializes checks per agent and observes only the oldest request per tick', async () => {
    let resolveFirst!: (value: DeliveryProgressEvidence) => void
    const read = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DeliveryProgressEvidence>(resolve => {
            resolveFirst = resolve
          }),
      )
      .mockImplementation(async () => evidence({ pending: false }))
    const d = deps({ read })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ msgId: 1, sentAtMs: 1_000 }))
    watcher.schedule(request({ msgId: 2, sentAtMs: 1_000 }))

    await vi.advanceTimersByTimeAsync(2_000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0].msgId).toBe(1)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(read).toHaveBeenCalledTimes(1)

    resolveFirst(evidence({ pending: false }))
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(2)
    expect(read.mock.calls[1][0].msgId).toBe(2)
    watcher.dispose()
  })

  it('bounds agents and per-agent queues, including upper clamps', () => {
    const small = new DeliveryProgressWatcher(deps(), { ...config, maxAgents: 2, maxMessages: 2 })
    expect(small.schedule(request({ agent: 'agent-a', msgId: 1 }))).toBe(true)
    expect(small.schedule(request({ agent: 'agent-a', msgId: 2 }))).toBe(true)
    expect(small.schedule(request({ agent: 'agent-a', msgId: 3 }))).toBe(false)
    expect(small.schedule(request({ agent: 'agent-b', msgId: 1 }))).toBe(true)
    expect(small.schedule(request({ agent: 'agent-c', msgId: 1 }))).toBe(false)
    small.dispose()

    const clampedAgents = new DeliveryProgressWatcher(deps(), { ...config, maxAgents: 999 })
    for (let i = 0; i < 128; i++) {
      expect(clampedAgents.schedule(request({ agent: `a${i}`, msgId: 1 }))).toBe(true)
    }
    expect(clampedAgents.schedule(request({ agent: 'overflow', msgId: 1 }))).toBe(false)
    clampedAgents.dispose()

    const clampedMessages = new DeliveryProgressWatcher(deps(), { ...config, maxMessages: 999 })
    for (let i = 1; i <= 32; i++) {
      expect(clampedMessages.schedule(request({ msgId: i }))).toBe(true)
    }
    expect(clampedMessages.schedule(request({ msgId: 33 }))).toBe(false)
    clampedMessages.dispose()

    const zeroMessages = new DeliveryProgressWatcher(deps(), { ...config, maxMessages: 0 })
    expect(zeroMessages.schedule(request())).toBe(false)
    zeroMessages.dispose()
  })

  it('dispose clears timers and prevents observations, notification and rescheduling', async () => {
    let resolveRead!: (value: DeliveryProgressEvidence) => void
    const read = vi.fn(
      () =>
        new Promise<DeliveryProgressEvidence>(resolve => {
          resolveRead = resolve
        }),
    )
    const d = deps({ read })
    const watcher = new DeliveryProgressWatcher(d, config)
    watcher.schedule(request({ sentAtMs: 1_000 }))

    await vi.advanceTimersByTimeAsync(2_000)
    expect(read).toHaveBeenCalledTimes(1)
    watcher.dispose()
    expect(watcher.schedule(request({ msgId: 2 }))).toBe(false)

    resolveRead(evidence())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(d.pane).not.toHaveBeenCalled()
    expect(d.notify).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('never alerts with invalid timing config', async () => {
    const d = deps()
    const watcher = new DeliveryProgressWatcher(d, { ...config, graceMs: Number.NaN })
    watcher.schedule(request({ sentAtMs: 1_000 }))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(d.notify).not.toHaveBeenCalled()
    watcher.dispose()
  })

  it('contains callback exceptions and never throws from schedule', async () => {
    const d = deps({
      read: vi.fn(async () => {
        throw new Error('synthetic read failure')
      }),
    })
    const watcher = new DeliveryProgressWatcher(d, config)
    expect(() => watcher.schedule(request({ sentAtMs: 1_000 }))).not.toThrow()
    await expect(vi.advanceTimersByTimeAsync(2_000)).resolves.not.toThrow()
    expect(d.notify).not.toHaveBeenCalled()
    watcher.dispose()

    const bad = new DeliveryProgressWatcher(deps(), config)
    expect(bad.schedule(request({ agent: 'bad agent' }))).toBe(false)
    expect(bad.schedule(request({ local: false }))).toBe(false)
    expect(bad.schedule(request({ msgId: -1 }))).toBe(false)
    bad.dispose()
  })
})