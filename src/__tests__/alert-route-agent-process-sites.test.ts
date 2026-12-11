// ALERTINBOX1128, the two alert sites in agent-process.ts that ALERT_ROUTE=main-agent must not take as they are:
//   1. the feedback-draft hold page: on the MAIN session the card keeps message delivery out of the pane, so an
//      inbox alert would wait behind the very thing it reports. It goes to the owner directly; a sub-agent's follows
//      the route.
//   2. the sub-agent parked-line alert: its preview is a line from an input box (the owner's or a partner's words).
//      With the route on, the alert lands in the main agent's inbox, so the preview is left out, as on ALERT_CHAT_ID.
// The real notify.ts runs here (notifyChannel is only wrapped to record its arguments), with a recorded inbox sink
// and ALERT_ROUTE read from a mocked settings layer: the assertions are on what reaches the inbox.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const { panes, sent, route, calls } = vi.hoisted(() => ({
  panes: { queue: [] as string[], last: '' },
  sent: [] as string[][],
  route: { value: '' },
  calls: [] as Array<{ text: string; meta: { kind?: string; ownerDirect?: boolean } | undefined }>,
}))

vi.mock('node:child_process', async (orig) => {
  const { execFileFromSync } = await import('./helpers/exec-file-from-sync.js')
  const actual = await orig<typeof import('node:child_process')>()
  const nextPane = (args: string[]) => {
    if (!args.includes('-e') && panes.queue.length > 0) panes.last = panes.queue.shift() as string
    return args.includes('-e') ? panes.last : panes.last.replace(/\x1b\[[0-9;]*m/g, '')
  }
  const mocked = {
    ...actual,
    execFileSync: vi.fn((_file: string, args: string[]) => {
      if (Array.isArray(args) && args.includes('capture-pane')) return nextPane(args)
      if (Array.isArray(args) && args.includes('send-keys')) sent.push(args.slice(args.indexOf('-t') + 2))
      return ''
    }),
  }
  return { ...mocked, execFile: execFileFromSync(mocked.execFileSync) }
})

// ALERT_ROUTE comes from here; the Slack targets are pinned empty, so no send of this file can leave the machine.
vi.mock('../settings-store.js', async (orig) => {
  const actual = await orig<typeof import('../settings-store.js')>()
  const pinned: Record<string, () => string> = { ALERT_ROUTE: () => route.value, NOTIFY_SLACK_TARGET: () => '', NOTIFY_SLACK_ALERT_TARGET: () => '' }
  return { ...actual, getEffectiveSettingValue: (key: string) => (pinned[key] ? pinned[key]() : actual.getEffectiveSettingValue(key)) }
})
// The same for the chat: whatever token a checkout may have, a provider send here is recorded, never made.
vi.mock('../channel-provider.js', async (orig) => {
  const actual = await orig<typeof import('../channel-provider.js')>()
  return { ...actual, getProvider: (type: Parameters<typeof actual.getProvider>[0]) => ({ ...actual.getProvider(type), sendMessage: vi.fn(async () => ({ status: 200, messageId: 1 })) }) }
})

// The real module; notifyChannel records what the call site handed over and then runs the real send.
vi.mock('../notify.js', async (orig) => {
  const actual = await orig<typeof import('../notify.js')>()
  return {
    ...actual,
    notifyChannel: vi.fn((text: string, meta?: { kind: string; ownerDirect?: boolean }) => {
      calls.push({ text, meta })
      return actual.notifyChannel(text, meta)
    }),
  }
})

import { dismissFeedbackDraftModalIfPresent, clearStaleParkedInput, FEEDBACK_HOLD_OWNER_AFTER_MS, MAIN_PARKED_OWNER_AFTER } from '../web/agent-process.js'
import { MAIN_CHANNELS_SESSION } from '../web/main-agent.js'
import { setAlertInboxSink, ALERT_INBOX_PREFIX_HU, ALERT_INBOX_PREFIX_EN } from '../notify.js'

const fixture = (name: string) => readFileSync(join(__dirname, `fixtures/pane/feedback-draft-card-${name}.txt`), 'utf8')
const CLIPPED = fixture('clipped-2.1.312')
const CLIPPED_TYPED_318 = fixture('clipped-typed-2.1.318')
const withTyped = (text: string) => CLIPPED.replace(/❯[  ]?(\n?)$/, `❯ ${text}$1`)
const typedAs = (frame: string, text: string) => frame.replace('❯ a reply', `❯ ${text}`)
const SEP = '─'.repeat(80)
const FOOTER = '  ⏵⏵ bypass permissions on (shift+tab to cycle)'
const SECRET = 'Igen, írd meg Baloghnak a választ'
const PARKED = ['', SEP, `❯ ${SECRET}`, SEP, FOOTER].join('\n')

const inbox: string[] = []
const unprefixed = (t: string) => t.replace(ALERT_INBOX_PREFIX_HU, '').replace(ALERT_INBOX_PREFIX_EN, '')
// The sends are fire-and-forget: wait (on real timers) until every recorded call has been routed.
async function routed(expectInbox: number): Promise<void> {
  vi.useRealTimers()
  await vi.waitFor(() => { expect(inbox.length).toBe(expectInbox) }, { timeout: 5000, interval: 10 })
  await new Promise((r) => setTimeout(r, 50))
  expect(inbox.length).toBe(expectInbox)
}

beforeEach(() => {
  panes.queue = []; panes.last = ''; sent.length = 0; calls.length = 0; inbox.length = 0
  route.value = ''
  setAlertInboxSink((text) => { inbox.push(text) })
  vi.useFakeTimers()
})
afterEach(() => { vi.useRealTimers(); setAlertInboxSink(null) })

describe('the feedback-draft hold page', () => {
  const hold = async (session: string, frame: string) => {
    const run = async () => {
      panes.queue = [frame]
      const p = dismissFeedbackDraftModalIfPresent(session)
      await vi.runAllTimersAsync()
      await p
    }
    await run()
    vi.advanceTimersByTime(FEEDBACK_HOLD_OWNER_AFTER_MS)
    await run()
  }

  it('ALERT_ROUTE=main-agent, the MAIN session: the page is ownerDirect and never reaches the main agent\'s inbox', async () => {
    route.value = 'main-agent'
    await hold(MAIN_CHANNELS_SESSION, typedAs(CLIPPED_TYPED_318, '0'))
    expect(calls).toHaveLength(1)
    expect(calls[0].text).toContain(`tmux attach -t ${MAIN_CHANNELS_SESSION}`)
    expect(calls[0].meta).toEqual({ kind: 'main-feedback-hold', ownerDirect: true })
    await routed(0)
  })

  it('ALERT_ROUTE=main-agent, a sub-agent session: the page follows the route into the inbox', async () => {
    route.value = 'main-agent'
    await hold('agent-hold-route-sub', withTyped('a reply the owner is writing'))
    expect(calls).toHaveLength(1)
    expect(calls[0].meta?.ownerDirect).toBeFalsy()
    await routed(1)
    expect(unprefixed(inbox[0])).toBe(calls[0].text)
    expect(inbox[0]).toContain('tmux attach -t agent-hold-route-sub')
  })
})

describe('the parked-line preview', () => {
  // The mocked pane never changes, so the clear never takes: the sub-agent ladder escalates on its 6th failure.
  const park = async (session: string, rounds: number) => {
    panes.last = PARKED
    for (let i = 0; i < rounds; i++) {
      const p = clearStaleParkedInput(session)
      await vi.runAllTimersAsync()
      await p
      vi.advanceTimersByTime(31_000)
    }
  }

  it('ALERT_ROUTE=main-agent: the sub-agent alert is relayed WITHOUT the preview', async () => {
    route.value = 'main-agent'
    await park('agent-parked-route-on', 8)
    await routed(1)
    expect(calls).toHaveLength(1)
    expect(inbox[0]).toContain('agent-parked-route-on')
    expect(inbox[0]).toContain('beragadt egy parkolt sor')
    expect(inbox[0]).not.toContain('Baloghnak')
    expect(inbox[0]).not.toContain('Részlet')
    expect(calls[0].text).not.toContain('Baloghnak')
  })

  it('route off: unchanged, the preview is in the alert, and nothing reaches the inbox', async () => {
    await park('agent-parked-route-off', 8)
    expect(calls).toHaveLength(1)
    expect(calls[0].text).toContain(`Részlet: "${SECRET}"`)
    await routed(0)
  })

  it('route off at the decision, on at the send: an alert that carries the preview is pinned to the owner\'s chat', async () => {
    await park('agent-parked-route-race', 8)
    expect(calls).toHaveLength(1)
    expect(calls[0].text).toContain(SECRET)
    // The text was written for the owner's chat, so the call site sends it ownerDirect...
    expect(calls[0].meta).toEqual({ kind: 'subagent-parked-escalation', ownerDirect: true })
    // ...and a send with that meta does not take the route even when it is on by then.
    route.value = 'main-agent'
    const { notifyChannel } = await vi.importActual<typeof import('../notify.js')>('../notify.js')
    vi.useRealTimers()
    await notifyChannel(calls[0].text, calls[0].meta as { kind: string; ownerDirect?: boolean })
    expect(inbox).toEqual([])
  })

  it('ALERT_ROUTE=main-agent, the MAIN session\'s own page: ownerDirect, so it stays off the inbox and keeps the preview', async () => {
    route.value = 'main-agent'
    await park(MAIN_CHANNELS_SESSION, MAIN_PARKED_OWNER_AFTER + 1)
    expect(calls).toHaveLength(1)
    expect(calls[0].meta).toEqual({ kind: 'main-parked-escalation', ownerDirect: true })
    expect(calls[0].text).toContain(`A parkolt sor eleje: "${SECRET}"`)
    await routed(0)
    expect(sent).toEqual([])
  })
})
