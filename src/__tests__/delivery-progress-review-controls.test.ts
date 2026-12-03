import { describe, expect, it } from 'vitest'
import { classifyDeliveryProgress } from '../web/delivery-progress-evidence.js'
import { checkDeliveryProgress, type DeliveryProgressDeps } from '../web/delivery-progress-watch.js'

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
})
