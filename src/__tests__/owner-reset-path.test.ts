// PWRESETPATH1205 (customer case JUDITBRIDGEPW1205): ownerPrivateRoute says, without sending anything, where the
// password reset code would go, or why it has nowhere to. The owner chat comes from the REAL resolver
// (resolveAlertOwnerChat with the installer's placeholder and a given access.json), so the reasons are read from the
// resolver's own words, not from a copy of them. Each case is also sent through sendOwnerPrivate: "no route" must be
// exactly its no_private_channel, so the check and the send cannot drift apart.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings: Record<string, string> = {}
const state: { configured: string; access: string | null } = { configured: '0', access: null }
vi.mock('../settings-store.js', () => ({ getEffectiveSettingValue: (k: string) => settings[k] ?? '' }))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'telegram', CHANNEL_TOKEN: 'test-token' }))
vi.mock('../owner-chat.js', async (orig) => {
  const real = await orig<typeof import('../owner-chat.js')>()
  return {
    ...real,
    resolveAlertDeliveryChat: () => real.resolveAlertOwnerChat(
      () => { if (state.access === null) throw new Error('ENOENT'); return state.access },
      state.configured,
      'telegram',
    ),
  }
})

const { ownerPrivateRoute, sendOwnerPrivate } = await import('../notify.js')
const { resetPathProblem, resetCodeNotSentText, noResetPathText } = await import('../web/reset-path-text.js')

const access = (allowFrom: unknown[], groups: Record<string, unknown> = {}) => JSON.stringify({ dmPolicy: 'allowlist', allowFrom, groups })
const noSlack = () => false
const slackOk = () => true

/** What sendOwnerPrivate does in the same state, with Slack unavailable (as noSlack says) and Telegram answering. */
async function sendOutcome(): Promise<string> {
  const r = await sendOwnerPrivate('code', {
    send: (async () => ({ ok: false, error: 'no_slack_token' })) as never,
    telegram: async () => true,
  })
  return r.sent ? `sent:${r.via}` : r.reason
}

describe('ownerPrivateRoute', () => {
  beforeEach(() => {
    for (const k of Object.keys(settings)) delete settings[k]
    state.configured = '0'
    state.access = null
  })

  it('the customer case: the "0" placeholder and two people paired in a private chat: no route, it refuses to guess', async () => {
    state.access = access(['111111111', '222222222'])
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: false, reason: 'several_private_chats' })
    expect(await sendOutcome()).toBe('no_private_channel')
  })

  it('only a group is paired (no private entry, a group id in allowFrom too): no private chat', async () => {
    state.access = access([], { '-1001234567890': { requireMention: true } })
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: false, reason: 'no_private_chat' })
    state.access = access(['-1001234567890'])
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: false, reason: 'no_private_chat' })
    expect(await sendOutcome()).toBe('no_private_channel')
  })

  it('nobody paired at all (no access.json): no private chat', async () => {
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: false, reason: 'no_private_chat' })
    expect(await sendOutcome()).toBe('no_private_channel')
  })

  it('a group set as the owner chat (a negative id): group_chat, never sent there', async () => {
    state.configured = '-1001234567890'
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: false, reason: 'group_chat' })
    expect(await sendOutcome()).toBe('no_private_channel')
  })

  it('one private chat (or a positive configured id): the route is Telegram, and the send goes there', async () => {
    state.access = access(['111111111'])
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: true, via: 'telegram' })
    expect(await sendOutcome()).toBe('sent:telegram')
    state.access = access(['111111111', '222222222'])
    state.configured = '111111111'
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: true, via: 'telegram' })
    expect(await sendOutcome()).toBe('sent:telegram')
  })

  it('a ready Slack DM is a route even when Telegram has none; Slack first when the owner chose it', async () => {
    state.access = access(['111111111', '222222222'])
    expect(await ownerPrivateRoute({ slackReady: slackOk })).toEqual({ ok: true, via: 'slack' })
    state.access = access(['111111111'])
    expect(await ownerPrivateRoute({ slackReady: slackOk })).toEqual({ ok: true, via: 'telegram' })
    settings.NOTIFY_SLACK_TARGET = 'dm'
    expect(await ownerPrivateRoute({ slackReady: slackOk })).toEqual({ ok: true, via: 'slack' })
  })

  it('Slack chosen but not ready, and the Telegram fallback off: no channel, though a private Telegram chat exists', async () => {
    state.access = access(['111111111'])
    Object.assign(settings, { NOTIFY_SLACK_TARGET: 'dm', NOTIFY_TELEGRAM_FALLBACK: '0' })
    expect(await ownerPrivateRoute({ slackReady: noSlack })).toEqual({ ok: false, reason: 'no_channel' })
    const telegram = vi.fn(async () => true)
    expect(await sendOwnerPrivate('code', { send: (async () => ({ ok: false, error: 'no_slack_token' })) as never, telegram })).toEqual({ sent: false, reason: 'no_private_channel' })
    expect(telegram).not.toHaveBeenCalled()
  })

  it('the Slack check is asked about the target the send would use: the DM by user id, or a D... channel as given', async () => {
    const ready = vi.fn(() => false)
    await ownerPrivateRoute({ slackReady: ready })
    settings.NOTIFY_SLACK_TARGET = '#general'
    settings.SLACK_OWNER_USER_ID = 'U123'
    await ownerPrivateRoute({ slackReady: ready })
    settings.NOTIFY_SLACK_TARGET = 'D0C74N9SAF6'
    await ownerPrivateRoute({ slackReady: ready })
    expect(ready.mock.calls).toEqual([['dm', ''], ['dm', 'U123'], ['D0C74N9SAF6', 'U123']])
  })
})

describe('the words (hu and en)', () => {
  const reasons = ['several_private_chats', 'no_private_chat', 'group_chat', 'no_channel'] as const

  it('each reason has its own sentence in both languages, and every text names the fix and the machine-side way back', () => {
    for (const lang of ['hu', 'en'] as const) {
      const texts = reasons.map((r) => resetPathProblem(r, lang))
      expect(new Set(texts).size).toBe(reasons.length)
      for (const t of texts) {
        expect(t).toContain('OWNER_ALERT_CHAT_ID')
        expect(t).toContain('npm run dashboard-user -- reset-password')
        expect(t).not.toMatch(/[—–]/)
      }
    }
    expect(resetPathProblem('several_private_chats', 'hu')).toContain('több ember')
    expect(resetPathProblem('several_private_chats', 'en')).toContain('More than one person')
    expect(resetPathProblem('group_chat', 'hu')).toContain('csoport')
    expect(resetPathProblem('group_chat', 'en')).toContain('group')
    expect(resetPathProblem('no_private_chat', 'hu')).toContain('nincs privát chat')
    expect(resetPathProblem('no_private_chat', 'en')).toContain('No private chat')
  })

  it('the 409 and the 428 say what happened before the reason', () => {
    expect(resetCodeNotSentText('group_chat', 'hu')).toMatch(/^A visszaállító kód nem küldhető el\. /)
    expect(resetCodeNotSentText('group_chat', 'en')).toMatch(/^The reset code cannot be sent\. /)
    expect(noResetPathText('no_channel', 'hu')).toMatch(/^Mentsd el ezt a jelszót egy jelszókezelőbe/)
    expect(noResetPathText('no_channel', 'en')).toMatch(/^Save this password in a password manager/)
  })

  it('only the 428 says to save the password: the other two are read by somebody who may have forgotten it already', () => {
    for (const reason of reasons) {
      expect(resetPathProblem(reason, 'hu') + resetCodeNotSentText(reason, 'hu')).not.toContain('jelszókezelő')
      expect(resetPathProblem(reason, 'en') + resetCodeNotSentText(reason, 'en')).not.toContain('password manager')
    }
  })
})

describe('slackSendReady (the Slack half of the check, without a send)', () => {
  it('needs both a target it can resolve and the main bot token', async () => {
    const { slackSendReady } = await import('../slack-notify.js')
    const files = (env: string | null, accessJson: string | null) => (p: string) =>
      p.endsWith('/.env') ? env : p.endsWith('/access.json') ? accessJson : null
    const token = 'SLACK_BOT_TOKEN=xoxb-test\n'
    const oneUser = JSON.stringify({ allowFrom: ['U0OWNER01'] })
    const twoUsers = JSON.stringify({ allowFrom: ['U0OWNER01', 'U0OTHER02'] })
    expect(slackSendReady('dm', undefined, { readFile: files(token, oneUser) })).toBe(true)
    expect(slackSendReady('dm', undefined, { readFile: files(token, twoUsers) })).toBe(false)
    expect(slackSendReady('dm', 'U0OWNER01', { readFile: files(token, twoUsers) })).toBe(true)
    expect(slackSendReady('dm', 'U0OWNER01', { readFile: files(null, oneUser) })).toBe(false)
    expect(slackSendReady('dm', 'U0OWNER01', { readFile: files('SLACK_BOT_TOKEN=not-a-bot-token\n', oneUser) })).toBe(false)
    expect(slackSendReady('D0C74N9SAF6', undefined, { readFile: files(token, null) })).toBe(true)
  })
})
