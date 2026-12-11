import { describe, it, expect, vi, beforeEach } from 'vitest'

// ALERT_CHAT_ID: operational alerts (watchdog respawns, stuck sessions) go to
// the person who runs the system, not the owner. Measured 2026-09-23: a stale
// keep-alive loop sent the owner 16 respawn alerts in one morning that only the
// operator could act on. Owner-facing content must NOT follow the override.
const { cfg, mockSend } = vi.hoisted(() => ({
  cfg: { chatId: '111', alertChatId: '' },
  mockSend: vi.fn(async () => {}),
}))

vi.mock('../config.js', () => ({
  CHANNEL_PROVIDER: 'telegram',
  CHANNEL_TOKEN: 'bot-token',
  get CHANNEL_CHAT_ID() { return cfg.chatId },
  get ALLOWED_CHAT_ID() { return cfg.chatId },
  get ALERT_CHAT_ID() { return cfg.alertChatId },
  MAIN_AGENT_ID: 'marveen',
  PROJECT_ROOT: '/tmp/notify-alert-routing-test',
}))

vi.mock('../channel-provider.js', () => ({
  getProvider: () => ({
    formatMessage: (t: string) => t,
    splitMessage: (t: string) => [t],
    sendMessage: mockSend,
  }),
  channelStateDir: () => '/tmp/notify-alert-routing-test',
}))

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

vi.mock('../test-run-marker.js', () => ({ markIfTestRun: (t: string) => t }))

import { notifyChannel, notifyOwner, notifySecurityEvent, alertIsRedirected } from '../notify.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const sentTo = () => (mockSend.mock.calls as unknown as unknown[][]).map((c) => c[1])

beforeEach(() => {
  mockSend.mockClear()
  cfg.chatId = '111'
  cfg.alertChatId = ''
})

describe('ALERT_CHAT_ID routing', () => {
  it('sends operational alerts to the owner chat when unset', async () => {
    await notifyChannel('alert')
    expect(sentTo()).toEqual(['111'])
  })

  it('sends operational alerts to ALERT_CHAT_ID when set', async () => {
    cfg.alertChatId = '222'
    await notifyChannel('alert')
    expect(sentTo()).toEqual(['222'])
  })

  it('keeps owner-facing content on the owner chat', async () => {
    cfg.alertChatId = '222'
    await notifyOwner('digest')
    await notifySecurityEvent('reset')
    expect(sentTo()).toEqual(['111', '111'])
  })
})

describe('ALERT_CHAT_ID edge cases (review follow-up)', () => {
  it('the "0" placeholder is treated as unset: the alert goes to the owner, never to chat 0', async () => {
    cfg.alertChatId = '0'
    await notifyChannel('alert')
    expect(sentTo()).toEqual(['111'])
    expect(await alertIsRedirected()).toBe(false)
  })

  // ALERTINBOX1128: alertIsRedirected is async now (it also reads ALERT_ROUTE, see alert-route-main-agent.test.ts).
  it('alertIsRedirected is true only for a real alert chat', async () => {
    cfg.alertChatId = ''
    expect(await alertIsRedirected()).toBe(false)
    cfg.alertChatId = '222'
    expect(await alertIsRedirected()).toBe(true)
  })

  it('the heartbeat summary is owner content: it is sent with notifyOwner, not notifyChannel', () => {
    const src = readFileSync(join(__dirname, '..', 'heartbeat.ts'), 'utf-8')
    expect(src).toMatch(/await notifyOwner\(text\)/)
    expect(src).not.toMatch(/notifyChannel\(/)
  })

  it('parked-line alerts drop the conversation preview when the alert is redirected', () => {
    const src = readFileSync(join(__dirname, '..', 'web', 'agent-process.ts'), 'utf-8')
    // The sub-agent alert asks with the meta it is sent with, and drops the preview on a redirect.
    expect(src).toContain('const redirected = await alertIsRedirected(meta)')
    const uses = src.match(/\(redirected \? '' : ` Részlet: "\$\{preview\}"`\)/g) || []
    expect(uses.length).toBe(1)
    // The answer is always awaited: a bare call would be a Promise, which is truthy.
    expect(src.match(/alertIsRedirected\(/g) || []).toHaveLength((src.match(/await alertIsRedirected\(/g) || []).length)
    // The MAIN_PARKED owner page is built by mainParkedOwnerAlert: its call site
    // passes the redirect flag, and the builder drops the preview on it.
    expect(src).toMatch(/mainParkedOwnerAlert\([^\n]*await alertIsRedirected\(meta\)/)
    expect(src).toMatch(/\(redirected \? '' : ` A parkolt sor eleje/)
  })
})

