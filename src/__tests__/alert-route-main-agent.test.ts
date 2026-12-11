import { describe, it, expect, vi, beforeEach } from 'vitest'

// ALERTINBOX1128: ALERT_ROUTE=main-agent takes the operational alerts to the main agent's inbox. These tests run
// the real notify.ts and the real routine-alert.ts against a recorded chat send and a recorded inbox sink, so they
// measure where an alert LANDS, not what the source says:
//   - the relay itself (unset, on, ownerDirect, a throwing sink, no sink, a padded value);
//   - alertIsRedirected(meta): the switch that leaves conversation content out of an alert knows the route;
//   - sendRoutineAlert / sendOwnerActionAlert with ownerDirect: an alert about the main agent's own session stays
//     on the chat with the route on.
const { cfg, settings, mockSend } = vi.hoisted(() => ({
  cfg: { chatId: '111', alertChatId: '' },
  settings: {} as Record<string, string>,
  mockSend: vi.fn(async () => {}),
}))

vi.mock('../config.js', () => ({
  CHANNEL_PROVIDER: 'telegram',
  CHANNEL_TOKEN: 'bot-token',
  get CHANNEL_CHAT_ID() { return cfg.chatId },
  get ALLOWED_CHAT_ID() { return cfg.chatId },
  get ALERT_CHAT_ID() { return cfg.alertChatId },
  MAIN_AGENT_ID: 'marveen',
  PROJECT_ROOT: '/tmp/alert-route-main-agent-test',
  STORE_DIR: '/tmp/alert-route-main-agent-test/store',
  NOTIFY_ROUTINE_ALERTS: true,
}))

vi.mock('../channel-provider.js', () => ({
  getProvider: () => ({
    formatMessage: (t: string) => t,
    splitMessage: (t: string) => [t],
    sendMessage: mockSend,
  }),
  channelStateDir: () => '/tmp/alert-route-main-agent-test',
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../test-run-marker.js', () => ({ markIfTestRun: (t: string) => t }))

// The settings layer notify.ts loads lazily: ALERT_ROUTE is read from here on every send.
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (key: string) => settings[key] ?? '',
}))

import {
  notifyChannel, relayAlertToMainAgent, alertIsRedirected, setAlertInboxSink,
  ALERT_INBOX_PREFIX_HU,
} from '../notify.js'
import { sendRoutineAlert, sendOwnerActionAlert, resetRoutineAlerts, resetOwnerActionAlerts } from '../web/routine-alert.js'

const inbox: string[] = []
// What reached a chat: [chatId, text] per send.
const chat = () => (mockSend.mock.calls as unknown as unknown[][]).map((c) => [c[1], c[2]])
// sendRoutineAlert / sendOwnerActionAlert are fire-and-forget: wait until `n` deliveries (chat + inbox) were made,
// then one more beat, so a delivery too many would show as well.
const settle = async (n: number) => {
  await vi.waitFor(() => { expect(mockSend.mock.calls.length + inbox.length).toBe(n) }, { timeout: 5000, interval: 10 })
  await new Promise((r) => setTimeout(r, 20))
}

beforeEach(() => {
  mockSend.mockClear()
  inbox.length = 0
  cfg.chatId = '111'
  cfg.alertChatId = ''
  for (const k of Object.keys(settings)) delete settings[k]
  setAlertInboxSink((text) => { inbox.push(text) })
  resetRoutineAlerts()
  resetOwnerActionAlerts()
})

describe('the relay (notifyChannel with ALERT_ROUTE)', () => {
  it('unset (the default): the chat, nothing in the inbox', async () => {
    expect(await notifyChannel('alert', { kind: 'k' })).toBe(true)
    expect(chat()).toEqual([['111', 'alert']])
    expect(inbox).toEqual([])
  })

  it('main-agent: the inbox with the prefix, nothing on the chat, and it resolves true', async () => {
    settings.ALERT_ROUTE = 'main-agent'
    expect(await notifyChannel('alert', { kind: 'k' })).toBe(true)
    expect(inbox).toEqual([ALERT_INBOX_PREFIX_HU + 'alert'])
    expect(chat()).toEqual([])
  })

  it('main-agent, ownerDirect: the chat, never the inbox', async () => {
    settings.ALERT_ROUTE = 'main-agent'
    expect(await notifyChannel('the main session is gone', { kind: 'k', ownerDirect: true })).toBe(true)
    expect(chat()).toEqual([['111', 'the main session is gone']])
    expect(inbox).toEqual([])
  })

  it('main-agent, a sink that throws: the chat, and no throw', async () => {
    settings.ALERT_ROUTE = 'main-agent'
    setAlertInboxSink(() => { throw new Error('db locked') })
    expect(await notifyChannel('alert', { kind: 'k' })).toBe(true)
    expect(chat()).toEqual([['111', 'alert']])
  })

  it('main-agent, no sink (a process other than the dashboard): the chat', async () => {
    settings.ALERT_ROUTE = 'main-agent'
    setAlertInboxSink(null)
    expect(await relayAlertToMainAgent('alert', { kind: 'k' })).toBe(false)
    expect(await notifyChannel('alert', { kind: 'k' })).toBe(true)
    expect(chat()).toEqual([['111', 'alert']])
  })

  it('a value in another case is the route too; any other value is not', async () => {
    settings.ALERT_ROUTE = 'Main-Agent'
    expect(await relayAlertToMainAgent('a')).toBe(true)
    settings.ALERT_ROUTE = 'main'
    expect(await relayAlertToMainAgent('b')).toBe(false)
    expect(inbox).toEqual([ALERT_INBOX_PREFIX_HU + 'a'])
  })
})

describe('alertIsRedirected(meta): does this alert leave the owner\'s chat?', () => {
  it('nothing set: no', async () => {
    expect(await alertIsRedirected()).toBe(false)
    expect(await alertIsRedirected({ kind: 'k' })).toBe(false)
  })

  it('ALERT_CHAT_ID: yes, for an ownerDirect alert too (it goes to that chat)', async () => {
    cfg.alertChatId = '222'
    expect(await alertIsRedirected({ kind: 'k' })).toBe(true)
    expect(await alertIsRedirected({ kind: 'k', ownerDirect: true })).toBe(true)
  })

  it('ALERT_ROUTE=main-agent: yes for an alert that takes the route', async () => {
    settings.ALERT_ROUTE = 'main-agent'
    expect(await alertIsRedirected()).toBe(true)
    expect(await alertIsRedirected({ kind: 'k' })).toBe(true)
  })

  it('ALERT_ROUTE=main-agent: no for an ownerDirect alert (it stays on the owner\'s chat), and no without a sink', async () => {
    settings.ALERT_ROUTE = 'main-agent'
    expect(await alertIsRedirected({ kind: 'k', ownerDirect: true })).toBe(false)
    setAlertInboxSink(null)
    expect(await alertIsRedirected({ kind: 'k' })).toBe(false)
  })

  it('it answers what the send then does: redirected <=> the text does not reach the owner\'s chat', async () => {
    for (const route of ['', 'main-agent']) {
      for (const alertChat of ['', '222']) {
        for (const ownerDirect of [false, true]) {
          mockSend.mockClear()
          inbox.length = 0
          settings.ALERT_ROUTE = route
          cfg.alertChatId = alertChat
          const meta = { kind: 'k', ownerDirect }
          const redirected = await alertIsRedirected(meta)
          await notifyChannel('text', meta)
          const reachedOwnerChat = chat().some(([to]) => to === '111')
          expect({ route, alertChat, ownerDirect, redirected }).toEqual({ route, alertChat, ownerDirect, redirected: !reachedOwnerChat })
        }
      }
    }
  })
})

describe('routine and owner-action alerts about the main agent\'s own session (ownerDirect)', () => {
  beforeEach(() => { settings.ALERT_ROUTE = 'main-agent' })

  it('sendRoutineAlert without ownerDirect follows the route: the inbox', async () => {
    expect(sendRoutineAlert('menu-escape:some-agent', 'sub-agent recovered', { now: 1_000 })).toBe(true)
    await settle(1)
    expect(inbox).toEqual([ALERT_INBOX_PREFIX_HU + 'sub-agent recovered'])
    expect(chat()).toEqual([])
  })

  it('sendRoutineAlert with ownerDirect: the chat, never the inbox of the agent it is about', async () => {
    expect(sendRoutineAlert('main-session-recreate', 'the main session is being restarted', { now: 1_000, ownerDirect: true })).toBe(true)
    await settle(1)
    expect(chat()).toEqual([['111', 'the main session is being restarted']])
    expect(inbox).toEqual([])
  })

  it('sendOwnerActionAlert: the same two paths', async () => {
    sendOwnerActionAlert('channel-intake:some-agent:token-invalid', 'a sub-agent intake is dead', { now: 1_000 })
    sendOwnerActionAlert('channel-intake:marveen:token-invalid', 'the main intake is dead', { now: 1_000, ownerDirect: true })
    await settle(2)
    expect(inbox).toEqual([ALERT_INBOX_PREFIX_HU + 'a sub-agent intake is dead'])
    expect(chat()).toEqual([['111', 'the main intake is dead']])
  })

  it('the route off: both go to the chat, as before', async () => {
    settings.ALERT_ROUTE = ''
    sendRoutineAlert('a', 'one', { now: 1_000 })
    sendRoutineAlert('b', 'two', { now: 1_000, ownerDirect: true })
    await settle(2)
    expect(chat().map(([, text]) => text).sort()).toEqual(['one', 'two'])
    expect(inbox).toEqual([])
  })
})
