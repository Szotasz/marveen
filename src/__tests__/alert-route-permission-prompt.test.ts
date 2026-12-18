import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// ALERTINBOX1128, review point 3: the permission-prompt alert says that a human has to decide. It goes to the
// owner's chat whatever ALERT_ROUTE says, for a sub-agent as well as for the main agent: the main agent is told by
// its own inter-agent message, and the route must not take the owner out of the loop.
//
// The real escalation step (escalatePermissionPrompt) sends through the real notify.ts here, against a recorded
// chat send and a recorded inbox sink, so the test measures where the alert LANDS.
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
  PROJECT_ROOT: '/tmp/alert-route-permission-prompt-test',
  STORE_DIR: '/tmp/alert-route-permission-prompt-test/store',
}))

vi.mock('../channel-provider.js', () => ({
  getProvider: () => ({
    formatMessage: (t: string) => t,
    splitMessage: (t: string) => [t],
    sendMessage: mockSend,
  }),
  channelStateDir: () => '/tmp/alert-route-permission-prompt-test',
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../test-run-marker.js', () => ({ markIfTestRun: (t: string) => t }))

vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: (key: string) => settings[key] ?? '',
}))

import { notifyChannel, setAlertInboxSink, type AlertMeta } from '../notify.js'
import { escalatePermissionPrompt, type PermPromptEscalationState, type PermPromptInput } from '../web/permission-prompt-escalation.js'

const inbox: string[] = []
const toMain: string[] = []
const metas: AlertMeta[] = []
const pending: Promise<unknown>[] = []
// What reached a chat: [chatId, text] per send.
const chat = () => (mockSend.mock.calls as unknown as unknown[][]).map((c) => [c[1], c[2]])

const T0 = 1_800_000_000_000
const input = (over: Partial<PermPromptInput>): PermPromptInput => ({
  session: 'agent-sub',
  label: 'sub',
  isMainAgent: false,
  ask: 'Bash: grep on a file',
  signature: 'card-1',
  now: T0,
  ownerText: null,
  fallbackOwnerText: 'FALLBACK: sub waits for a human decision',
  ownerAfterMs: 15 * 60 * 1000,
  ...over,
})
// The production sinks, with the owner alert going through the real notifyChannel.
const sinks = (mainFails = false) => ({
  messageMainAgent: (text: string) => {
    if (mainFails) throw new Error('the main agent cannot be told')
    toMain.push(text)
  },
  alertOwner: (text: string, meta: AlertMeta) => {
    metas.push(meta)
    pending.push(notifyChannel(text, meta))
  },
})

beforeEach(() => {
  mockSend.mockClear()
  inbox.length = 0
  toMain.length = 0
  metas.length = 0
  pending.length = 0
  cfg.chatId = '111'
  cfg.alertChatId = ''
  for (const k of Object.keys(settings)) delete settings[k]
  setAlertInboxSink((text) => { inbox.push(text) })
})

describe('the permission-prompt alert with ALERT_ROUTE=main-agent', () => {
  beforeEach(() => { settings.ALERT_ROUTE = 'main-agent' })

  it('control: the route is on here, an ordinary alert lands in the inbox and not on the chat', async () => {
    await notifyChannel('a worker stopped', { kind: 'worker' })
    expect(chat()).toEqual([])
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toContain('a worker stopped')
  })

  it("a sub-agent's prompt at the owner mark: the owner's chat gets it, the inbox does not", async () => {
    const states = new Map<string, PermPromptEscalationState>()
    // First sighting: the main agent is told by its own message, the owner not yet.
    expect(escalatePermissionPrompt(states, input({}), sinks())).toBe('notify-main')
    expect(toMain).toHaveLength(1)
    expect(metas).toEqual([])
    // The same prompt still stands at the mark: the owner alert.
    expect(escalatePermissionPrompt(states, input({ now: T0 + 15 * 60 * 1000, ownerText: 'OWNER: sub waits for a human decision' }), sinks())).toBe('notify-owner')
    await Promise.all(pending)
    expect(metas).toEqual([{ agent: 'sub', kind: 'permission-prompt', ownerDirect: true }])
    expect(chat()).toEqual([['111', 'OWNER: sub waits for a human decision']])
    expect(inbox).toEqual([])
  })

  it('the fallback when the main agent cannot be told: the owner at once, on the chat', async () => {
    const states = new Map<string, PermPromptEscalationState>()
    expect(escalatePermissionPrompt(states, input({}), sinks(true))).toBe('notify-owner')
    await Promise.all(pending)
    expect(metas).toEqual([{ agent: 'sub', kind: 'permission-prompt', ownerDirect: true }])
    expect(chat()).toEqual([['111', 'FALLBACK: sub waits for a human decision']])
    expect(inbox).toEqual([])
  })

  it("the main agent's own prompt: the owner's chat, as before", async () => {
    const states = new Map<string, PermPromptEscalationState>()
    const own = { session: 'main', label: 'main', isMainAgent: true }
    expect(escalatePermissionPrompt(states, input({ ...own, ownerText: 'OWNER: the main agent waits for a human decision' }), sinks())).toBe('notify-owner')
    await Promise.all(pending)
    expect(toMain).toEqual([])
    expect(metas).toEqual([{ agent: 'main', kind: 'permission-prompt', ownerDirect: true }])
    expect(chat()).toEqual([['111', 'OWNER: the main agent waits for a human decision']])
    expect(inbox).toEqual([])
  })

  it('with ALERT_CHAT_ID set it goes to that chat (the redirect of the chat is not touched), still not to the inbox', async () => {
    cfg.alertChatId = '999'
    const states = new Map<string, PermPromptEscalationState>()
    escalatePermissionPrompt(states, input({ ownerText: 'OWNER: sub waits', signature: 'card-2' }), sinks(true))
    await Promise.all(pending)
    expect(chat()).toEqual([['999', 'OWNER: sub waits']])
    expect(inbox).toEqual([])
  })
})

describe('the permission-prompt alert with ALERT_ROUTE unset', () => {
  it('goes to the chat, as on develop', async () => {
    const states = new Map<string, PermPromptEscalationState>()
    escalatePermissionPrompt(states, input({ ownerText: 'OWNER: sub waits' }), sinks(true))
    await Promise.all(pending)
    expect(chat()).toEqual([['111', 'OWNER: sub waits']])
    expect(inbox).toEqual([])
  })
})

// The monitor hands the meta to sendAlert unchanged, so what the escalation step decides is what is sent.
describe('wiring in channel-monitor.ts (source)', () => {
  const src = readFileSync(join(__dirname, '..', 'web', 'channel-monitor.ts'), 'utf-8')
  it('the permission branch passes the meta through', () => {
    const branch = src.slice(src.indexOf('detectsPermissionDialog(paneNow)'), src.indexOf("'Session parked in a blocking interactive menu -- sending Escape to recover'"))
    expect(branch.match(/sendAlert\(/g) ?? []).toHaveLength(1)
    expect(branch).toContain('send: (text, meta) => sendAlert(text, meta),')
  })
})
