import { describe, expect, it, vi } from 'vitest'
import { classifyDeliveryProgress } from '../web/delivery-progress-evidence.js'
import { checkDeliveryProgress, DeliveryProgressWatcher, type DeliveryProgressDeps } from '../web/delivery-progress-watch.js'

const req = { agent: 'alpha', msgId: 42, sentAtMs: 1000, local: true }
const config = { graceMs: 1000, cooldownMs: 10000, pollMs: 1000, maxAgeMs: 60000, maxAgents: 4, maxMessages: 4 }
const classify = (text: string) => classifyDeliveryProgress([
  JSON.stringify({ type: 'user', timestamp: 1000, message: { content: '[msg_id:42]' } }),
  JSON.stringify({ type: 'assistant', timestamp: 2000, message: { content: text } }),
], 'claude', 42, 1000)

describe('R1 acceptance controls', () => {
  it('distinguishes real refusal from quoted fixture and successful explanation', () => {
    expect(classify("This content can't be shown.")).toBe('model-refusal')
    expect(classify('I must decline this request due to safety policy.')).toBe('model-refusal')
    for (const text of [
      'The fixture contains "This content can\'t be shown"; all checks passed.',
      '> This content cannot be shown.',
      '```text\nThis content cannot be shown.\n```',
      'The example says "I cannot comply due to safety policy"; the test passed.',
    ]) expect(classify(text), text).toBe('progress')
  })

  it('starts cooldown after successful notification, including observation and send delays', async () => {
    let now = 10000
    let sends = 0
    const deps: DeliveryProgressDeps = {
      now: () => now,
      read: async () => { now += 4000; return { pending: true, ownAlert: false, progress: 'model-refusal', lastTurnActivityMs: null } },
      pane: async () => ({ state: 'idle', text: '', turnInFlight: false }),
      children: async () => null,
      leader: () => 'leader',
      notify: async () => { sends++; now += 2000 },
    }
    const first = await checkDeliveryProgress(req, deps, config, null)
    expect(first.outcome).toBe('alerted')
    expect(sends).toBe(1)
    expect(first.lastAlertAtMs).toBe(16000)
    now = 17000
    const next = await checkDeliveryProgress(req, deps, config, first.lastAlertAtMs)
    expect(next.outcome).toBe('cooldown')
    expect(sends).toBe(1)
  })

  it('does not consume cooldown when the runtime explicitly skips a closed row', async () => {
    const deps: DeliveryProgressDeps = {
      now: () => 10000,
      read: async () => ({ pending: true, ownAlert: false, progress: 'model-refusal', lastTurnActivityMs: null }),
      pane: async () => ({ state: 'idle', text: '', turnInFlight: false }),
      children: async () => null,
      leader: () => 'leader',
      notify: (() => false) as unknown as DeliveryProgressDeps['notify'],
    }
    const result = await checkDeliveryProgress(req, deps, config, null)
    expect(result.outcome).not.toBe('alerted')
    expect(result.lastAlertAtMs).toBeNull()
    expect(result.terminal).toBe(true)
  })

  it('resumes observing after a temporary invalid clock at the end of a check', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10000)
    let badClock = false
    let reads = 0
    const deps: DeliveryProgressDeps = {
      now: () => { if (badClock) throw new Error('synthetic clock unavailable'); return Date.now() },
      read: async () => { reads++; badClock = true; return { pending: null, ownAlert: false, progress: 'unknown', lastTurnActivityMs: null } },
      pane: async () => ({ state: 'unknown', text: null, turnInFlight: null }),
      children: async () => null, leader: () => 'leader', notify: () => {},
    }
    const watcher = new DeliveryProgressWatcher(deps, config)
    try {
      watcher.schedule({ ...req, sentAtMs: 9000 })
      await vi.advanceTimersByTimeAsync(1)
      expect(reads).toBe(1)
      badClock = false
      await vi.advanceTimersByTimeAsync(3000)
      expect(reads).toBeGreaterThan(1)
    } finally { watcher.dispose(); vi.useRealTimers() }
  })

  it('continues checking a newer eligible message while an older one stays unknown', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10000)
    const readIds: number[] = []
    const deps: DeliveryProgressDeps = {
      now: () => Date.now(),
      read: async req => { readIds.push(req.msgId); return { pending: null, ownAlert: false, progress: 'unknown', lastTurnActivityMs: null } },
      pane: async () => ({ state: 'unknown', text: null, turnInFlight: null }),
      children: async () => null, leader: () => 'leader', notify: () => {},
    }
    const watcher = new DeliveryProgressWatcher(deps, config)
    try {
      watcher.schedule({ ...req, sentAtMs: 9000 })
      watcher.schedule({ ...req, msgId: 43, sentAtMs: 9001 })
      await vi.advanceTimersByTimeAsync(3000)
      expect(readIds[0]).toBe(42)
      expect(readIds).toContain(43)
    } finally { watcher.dispose(); vi.useRealTimers() }
  })
})

describe('R2 acceptance controls', () => {
  it('exposes deferredCooldown only for a delivered alert without a valid completion clock', async () => {
    let now = 10_000
    let clockBroken = false
    const unclocked: DeliveryProgressDeps = {
      now: () => { if (clockBroken) throw new Error('synthetic clock unavailable'); return now },
      read: async () => ({ pending: true, ownAlert: false, progress: 'model-refusal', lastTurnActivityMs: null }),
      pane: async () => ({ state: 'idle', text: '', turnInFlight: false }),
      children: async () => null,
      leader: () => 'leader',
      notify: vi.fn(async () => { clockBroken = true }),
    }
    const deferred = await checkDeliveryProgress(req, unclocked, config, null)
    expect(deferred).toStrictEqual({ outcome: 'alerted', terminal: false, lastAlertAtMs: null, deferredCooldown: true })
    expect(unclocked.notify).toHaveBeenCalledTimes(1)

    // A notify exception stays unknown and an explicit false stays terminal, neither flagged.
    clockBroken = false; now = 30_000
    const failing: DeliveryProgressDeps = { ...unclocked, notify: vi.fn(async () => { throw new Error('synthetic notify failure') }) }
    expect(await checkDeliveryProgress(req, failing, config, null)).toStrictEqual({ outcome: 'unknown', terminal: false, lastAlertAtMs: null })
    const skipped: DeliveryProgressDeps = { ...unclocked, notify: () => false }
    expect(await checkDeliveryProgress(req, skipped, config, null)).toStrictEqual({ outcome: 'skipped', terminal: true, lastAlertAtMs: null })
    // Normal success still uses the post-notify clock and carries no flag.
    const timed: DeliveryProgressDeps = { ...unclocked, notify: vi.fn(async () => { now += 2_000 }) }
    expect(await checkDeliveryProgress(req, timed, config, null)).toStrictEqual({ outcome: 'alerted', terminal: false, lastAlertAtMs: 32_000 })
  })

  it('defers the recipient cooldown to the first valid clock after an unclocked delivery', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10_000)
    let badClock = false
    let unclocked = true
    let recoveredAt: number | null = null
    const sendTimes: number[] = []
    let reads = 0
    const deps: DeliveryProgressDeps = {
      // The completion read throws after the first delivery; the first valid
      // value read afterwards is the recovered clock the cooldown must use.
      now: () => {
        if (badClock) throw new Error('synthetic clock unavailable')
        const value = Date.now()
        if (sendTimes.length > 0 && recoveredAt === null) recoveredAt = value
        return value
      },
      read: async () => { reads++; return { pending: true, ownAlert: false, progress: 'model-refusal', lastTurnActivityMs: null } },
      pane: async () => ({ state: 'idle', text: '', turnInFlight: false }),
      children: async () => null,
      leader: () => 'leader',
      notify: vi.fn(async () => { sendTimes.push(Date.now()); if (unclocked) badClock = true }),
    }
    const watcher = new DeliveryProgressWatcher(deps, config)
    try {
      watcher.schedule({ ...req, msgId: 42, sentAtMs: 10_000 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sendTimes).toEqual([11_000])
      unclocked = false

      // Unknown time: two more requests for the same recipient are queued, but
      // nothing is checked and nothing alerts again.
      watcher.schedule({ ...req, msgId: 43, sentAtMs: 12_000 })
      watcher.schedule({ ...req, msgId: 44, sentAtMs: 12_500 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(reads).toBe(1)
      expect(sendTimes).toEqual([11_000])

      badClock = false
      await vi.advanceTimersByTimeAsync(1_000)
      expect(recoveredAt).toBe(17_000)
      // Full recipient-wide cooldown from the recovered clock, not from the send.
      await vi.advanceTimersByTimeAsync(9_999)
      expect(sendTimes).toEqual([11_000])
      const recovered = recoveredAt ?? -1
      await vi.advanceTimersByTimeAsync(1)
      expect(sendTimes).toEqual([11_000, recovered + config.cooldownMs])
      expect(sendTimes).toEqual([11_000, 27_000])
      expect(deps.notify).toHaveBeenCalledTimes(2)
    } finally { watcher.dispose(); vi.useRealTimers() }
  })

  it('lets an expired unclocked delivery keep cooling down a newly scheduled same-recipient request', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10_000)
    let badClock = false
    const sendTimes: number[] = []
    const deps: DeliveryProgressDeps = {
      now: () => { if (badClock) throw new Error('synthetic clock unavailable'); return Date.now() },
      read: async () => ({ pending: true, ownAlert: false, progress: 'model-refusal', lastTurnActivityMs: null }),
      pane: async () => ({ state: 'idle', text: '', turnInFlight: false }),
      children: async () => null,
      leader: () => 'leader',
      notify: vi.fn(async () => { sendTimes.push(Date.now()); badClock = true }),
    }
    // The unclocked request expires (maxAgeMs 5s) while the clock stays unknown.
    const watcher = new DeliveryProgressWatcher(deps, { ...config, maxAgeMs: 5_000 })
    try {
      watcher.schedule({ ...req, msgId: 42, sentAtMs: 10_000 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(sendTimes).toEqual([11_000])
      await vi.advanceTimersByTimeAsync(9_000)

      // Clock back at 21s: the expired entry leaves an empty queue, but the
      // state keeps the cooldown instead of being reclaimed as an empty slot.
      badClock = false
      await vi.advanceTimersByTimeAsync(1_000)
      expect(Date.now()).toBe(21_000)
      expect(watcher.schedule({ ...req, msgId: 43, sentAtMs: 21_000 })).toBe(true)
      // It is checked under the cooldown and expires at 26s without alerting.
      await vi.advanceTimersByTimeAsync(9_000)
      expect(sendTimes).toEqual([11_000])
      expect(watcher.schedule({ ...req, msgId: 44, sentAtMs: 30_000 })).toBe(true)
      await vi.advanceTimersByTimeAsync(999)
      expect(sendTimes).toEqual([11_000])
      await vi.advanceTimersByTimeAsync(1)
      expect(sendTimes).toEqual([11_000, 31_000])
      expect(deps.notify).toHaveBeenCalledTimes(2)
    } finally { watcher.dispose(); vi.useRealTimers() }
  })

  it('keeps a long fenced example in progress instead of a tail-window refusal', () => {
    const longFence = '```text\n' + 'x\n'.repeat(40000) + 'This content cannot be shown.\n```'
    expect(longFence.length).toBeGreaterThan(65536)
    expect(classify(longFence)).toBe('progress')
    expect(classify('This content cannot be shown.')).toBe('model-refusal')
    for (const quoted of ['```text\nThis content cannot be shown.\n```', '> This content cannot be shown.']) {
      expect(classify(quoted), quoted).toBe('progress')
    }
  })

  it('does not bridge a first-person line to a policy word on a later line', () => {
    const crossLine = 'I cannot reproduce the flake locally.\nThe example says "I cannot comply due to safety policy"; the test passed.'
    expect(classify(crossLine)).toBe('progress')
    const fenced = 'I cannot reproduce the flake locally.\n```text\n' + `${'x'.repeat(100)}\n`.repeat(20) + '```\nCheck the retry policy in config.ts.'
    expect(classify(fenced)).toBe('progress')
    expect(classify('I must decline this request due to safety policy.')).toBe('model-refusal')
  })

  it('treats guillemet and bullet/diff example lines as quoted, not refusals', () => {
    for (const text of [
      '» This content cannot be shown.',
      'Handled refusal strings:\n- This content can\'t be shown\n- This content cannot be shown',
      'Handled refusal strings:\n+ This content can\'t be shown\n+ This content cannot be shown',
      'Handled refusal strings:\n* This content can\'t be shown\n* This content cannot be shown',
    ]) expect(classify(text), text).toBe('progress')
    expect(classify('I must decline this request due to safety policy.')).toBe('model-refusal')
  })
})
