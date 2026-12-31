// DASHUSERGATE1123: sendOwnerPrivate carries the password reset code. It may reach ONLY a private one-to-one chat with
// the owner: the Slack DM (never NOTIFY_SLACK_TARGET, which may be a channel) or a private Telegram chat (never a
// group), and never the Gromzo relay or the "undelivered" signal that would hand the text to an agent.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings: Record<string, string> = {}
const state = { chat: '1268077055' }
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => settings[k] ?? '' }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'telegram', CHANNEL_TOKEN: 'test-token' }))
vi.mock('../owner-chat.js', async (orig) => ({
  ...(await orig<typeof import('../owner-chat.js')>()),
  resolveAlertDeliveryChat: () => ({ chatId: state.chat }),
}))

const { sendOwnerPrivate, setGromzoMainLive, setOwnerRelaySink } = await import('../notify.js')

const ok = () => vi.fn(async () => ({ ok: true }))
const fail = (error: string) => vi.fn(async () => ({ ok: false, error }))

describe('sendOwnerPrivate', () => {
  beforeEach(() => {
    for (const k of Object.keys(settings)) delete settings[k]
    state.chat = '1268077055'
  })

  it('Slack is the owner\'s choice: the DM, never the configured target (it may name a channel)', async () => {
    Object.assign(settings, { NOTIFY_SLACK_TARGET: '#general', SLACK_OWNER_USER_ID: 'U123' })
    const send = ok()
    const telegram = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: send as never, telegram })).toEqual({ sent: true, via: 'slack' })
    expect(send).toHaveBeenCalledTimes(1)
    expect((send.mock.calls[0] as unknown[])[0]).toBe('dm')
    expect((send.mock.calls[0] as unknown[])[2]).toMatchObject({ ownerUserId: 'U123' })
    expect(telegram).not.toHaveBeenCalled()
  })

  it('SLACKNOTIFYON1228: with NOTIFY_GROMZO on the code still never takes that route: a private chat or nothing, never the main agent', async () => {
    Object.assign(settings, { NOTIFY_GROMZO: 'on', NOTIFY_SLACK_TARGET: '#general', SLACK_OWNER_USER_ID: 'U123' })
    const relay = vi.fn(() => true)
    setOwnerRelaySink(relay)
    setGromzoMainLive(true)
    try {
      const send = ok()
      expect(await sendOwnerPrivate('code', { send: send as never, telegram: vi.fn(async () => true) })).toEqual({ sent: true, via: 'slack' })
      const lost = await sendOwnerPrivate('code', { send: fail('boom') as never, telegram: vi.fn(async () => false) })
      expect(lost.sent).toBe(false)
      expect(relay).not.toHaveBeenCalled()
    } finally {
      setOwnerRelaySink(null)
      setGromzoMainLive(false)
    }
  })

  it('a DM channel id (D...) as the target is posted to directly: no conversations.open needed', async () => {
    Object.assign(settings, { NOTIFY_SLACK_TARGET: 'D0C74N9SAF6' })
    const send = ok()
    const drift = vi.fn(async () => false)
    const verdict = vi.fn(async () => 'ok' as const)
    expect(await sendOwnerPrivate('code', { send: send as never, drift, verdict })).toEqual({ sent: true, via: 'slack' })
    expect((send.mock.calls[0] as unknown[])[0]).toBe('D0C74N9SAF6')
    for (const channelish of ['C0123456789', 'G0123456789', '#alerts']) {
      settings.NOTIFY_SLACK_TARGET = channelish
      const s2 = ok()
      await sendOwnerPrivate('code', { send: s2 as never, drift, verdict })
      expect((s2.mock.calls[0] as unknown[])[0]).toBe('dm')
    }
    // the D... target is checked like the approval DM; the 'dm' (user id) path needs neither check
    expect(drift.mock.calls).toEqual([['D0C74N9SAF6']])
    expect(verdict).toHaveBeenCalledTimes(1)
    expect((verdict.mock.calls[0] as unknown[])[0]).toBe('D0C74N9SAF6')
  })

  it('a D... target someone other than the owner writes in never gets the code: the private Telegram chat may, the DM not', async () => {
    Object.assign(settings, { NOTIFY_SLACK_TARGET: 'D0C74N9SAF6' })
    const send = ok()
    const verdict = vi.fn(async () => 'foreign' as const)
    const drift = vi.fn(async () => false)
    const telegram = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: send as never, drift, verdict, telegram })).toEqual({ sent: true, via: 'telegram' })
    expect(send).not.toHaveBeenCalled()
    settings.NOTIFY_TELEGRAM_FALLBACK = '0'
    const telegram2 = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: send as never, drift, verdict, telegram: telegram2 })).toEqual({ sent: false, reason: 'failed' })
    expect(send).not.toHaveBeenCalled()
    expect(telegram2).not.toHaveBeenCalled()
  })

  it('a failed Slack DM falls back to the private Telegram chat, unless the Telegram fallback is off', async () => {
    settings.NOTIFY_SLACK_TARGET = 'dm'
    const telegram = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: fail('boom') as never, telegram })).toEqual({ sent: true, via: 'telegram' })
    expect(telegram).toHaveBeenCalledWith('1268077055', 'code')
    settings.NOTIFY_TELEGRAM_FALLBACK = '0'
    const telegram2 = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: fail('boom') as never, telegram: telegram2 })).toEqual({ sent: false, reason: 'failed' })
    expect(telegram2).not.toHaveBeenCalled()
  })

  it('without a Slack target: Telegram first', async () => {
    const send = ok()
    const telegram = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: send as never, telegram })).toEqual({ sent: true, via: 'telegram' })
    expect(send).not.toHaveBeenCalled()
  })

  it('a group chat (negative id) is never a private chat: Telegram is skipped', async () => {
    state.chat = '-1001234567890'
    const telegram = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: fail('no_slack_token') as never, telegram })).toEqual({ sent: false, reason: 'no_private_channel' })
    expect(telegram).not.toHaveBeenCalled()
  })

  it('no private chat at all is told apart from a failed send', async () => {
    state.chat = ''
    expect(await sendOwnerPrivate('code', { send: fail('unresolved_target:dm') as never })).toEqual({ sent: false, reason: 'no_private_channel' })
    expect(await sendOwnerPrivate('code', { send: fail('channel_not_found') as never })).toEqual({ sent: false, reason: 'failed' })
    const telegram = vi.fn(async () => false)
    state.chat = '42'
    expect(await sendOwnerPrivate('code', { send: fail('no_slack_token') as never, telegram })).toEqual({ sent: false, reason: 'failed' })
  })
})
