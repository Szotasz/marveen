// AGENTCREATEPR3-1119 (Samu 81756, 2): an agent_create request too long for one Slack message is never split; the
// owner's Slack DM is a short pointer to the dashboard, with no post row, so no reply to it approves anything. A short
// request goes out whole. Slack, Telegram and the owner send are fakes; the DB is in memory. The default agent_create
// notifier also posts with the separate Telegram approval bot (APPROVALTGBOT1128).
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { initDatabase, createApproval, getApprovalSlackPost } from '../db.js'

const slackTexts: string[] = []
vi.mock('../notify.js', () => ({
  sendOwnerSlackDm: async (text: string) => { slackTexts.push(text); return { attempted: true, sent: true } },
  sendOwnerMessage: async () => ({ sent: true }),
  notifyChannel: async () => {},
  notifyTelegram: async () => {},
  notifySecurityEvent: async () => {},
}))
vi.mock('../web/telegram.js', () => ({ sendTelegramMessage: async () => 42 }))
vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, MAIN_AGENT_ID: 'fo-agens', CHANNEL_PROVIDER: 'slack', DASHBOARD_PUBLIC_URL: 'https://marveen.example.com/' }
})

const gromzoPosts: Array<[string, string]> = []
vi.mock('../web/agent-create-gromzo.js', () => ({
  postAgentCreateToGromzo: async (a: { id: string }, lang: string) => { gromzoPosts.push([a.id, lang]); return 'posted' },
}))

// APPROVALTGBOT1128: the separate Telegram approval bot's post (the rest of the module is real)
const telegramBotPosts: Array<[string, string]> = []
const emailBotPosts: Array<[string, string, string]> = []
vi.mock('../web/approval-telegram-bot.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/approval-telegram-bot.js')>()
  return {
    ...real,
    postAgentCreateToTelegramBot: async (a: { id: string }, lang: string) => { telegramBotPosts.push([a.id, lang]); return 'posted' },
    // EMAILTGBOT1201: the email_send post goes through the generic entry point
    postApprovalToTelegramBot: async (a: { id: string; category: string }, lang: string) => { emailBotPosts.push([a.id, a.category, lang]); return 'posted' },
  }
})

const { _notifyOwnerForTest, _runAgentCreateNotifierForTest, _setAgentCreateNotifierForTest, approvalsPageUrl, reactionDeps } = await import('../web/routes/approvals.js')
const { OWNER_TEXT } = await import('../web/approval-texts.js')

let n = 0
const agentCreate = (text: string) => createApproval({
  id: `ac-notify-${n++}`, agent_id: 'samu', category: 'agent_create', action_description: text, action_payload: null,
  timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: 'a'.repeat(64),
})
const settle = () => new Promise((r) => setTimeout(r, 20))

beforeEach(() => { initDatabase(':memory:'); slackTexts.length = 0; gromzoPosts.length = 0; telegramBotPosts.length = 0; emailBotPosts.length = 0 })

describe('an agent_create request in the owner\'s Slack DM', () => {
  it('too long for one message: the short dashboard pointer, never the text in parts; no post row', async () => {
    const a = agentCreate('Új ügynök létrehozása, jóváhagyásra:\n' + '- sor\n'.repeat(800))
    _notifyOwnerForTest(a, 'hu')
    await settle()
    expect(slackTexts).toEqual([OWNER_TEXT.hu.agentCreateTooLong(a.id, approvalsPageUrl())])
    expect(slackTexts[0]).toContain('túl hosszú a Slackhez, a dashboardon döntesz')
    expect(getApprovalSlackPost(a.id)).toBeUndefined()
  })
  it('in English too', async () => {
    const a = agentCreate('x'.repeat(4000))
    _notifyOwnerForTest(a, 'en')
    await settle()
    expect(slackTexts).toEqual([OWNER_TEXT.en.agentCreateTooLong(a.id, approvalsPageUrl())])
  })
  it('a short request goes out whole', async () => {
    const a = agentCreate('Új ügynök létrehozása, jóváhagyásra:\n- azonosító: kutato')
    _notifyOwnerForTest(a, 'hu')
    await settle()
    expect(slackTexts).toHaveLength(1)
    expect(slackTexts[0]).toContain('- azonosító: kutato')
    expect(slackTexts[0]).not.toContain('túl hosszú')
  })
})

describe('the default agent_create notifier', () => {
  // GCALGROMZOKIND1219 (Samu 47141): the card went out, so the owner's Slack gets nothing (the owner's rule: an
  // approval goes to the Gromzo app only); the Telegram approval bot is not Slack and still posts.
  it('posts to the Gromzo app AND with the Telegram approval bot (APPROVALTGBOT1128); the card went out: no Slack DM', async () => {
    _setAgentCreateNotifierForTest(null)
    const saved = reactionDeps.ownerTarget
    reactionDeps.ownerTarget = async () => 'D0OWNERDM1'
    try {
      const a = agentCreate('Új ügynök létrehozása, jóváhagyásra:\n- azonosító: kutato')
      _runAgentCreateNotifierForTest(a, 'hu')
      await settle()
      expect(slackTexts).toEqual([])
      expect(gromzoPosts).toEqual([[a.id, 'hu']])
      expect(telegramBotPosts).toEqual([[a.id, 'hu']])
    } finally { reactionDeps.ownerTarget = saved }
  })
  it('a plain server-filed request (not the agent_create notifier) is never posted with the approval bot', async () => {
    const a = agentCreate('Új ügynök létrehozása, jóváhagyásra:\n- azonosító: kutato')
    _notifyOwnerForTest(a, 'hu')
    await settle()
    expect(telegramBotPosts).toEqual([])
  })
})

describe('EMAILTGBOT1201: an email_send request also goes to the Telegram approval bot', () => {
  const req = (category: string) => createApproval({
    id: `es-notify-${n++}`, agent_id: 'marveen', category, action_description: 'level', action_payload: null,
    timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: 'a'.repeat(64),
  })
  it('an email_send request: posted once, in the request language; the normal notice still goes', async () => {
    const a = req('email_send')
    _notifyOwnerForTest(a, 'en')
    await settle()
    expect(emailBotPosts).toEqual([[a.id, 'email_send', 'en']])
    expect(slackTexts).toHaveLength(1)
  })
  it('any other category: not through the email_send path', async () => {
    _notifyOwnerForTest(req('data_delete'), 'hu')
    _notifyOwnerForTest(req('agent_create'), 'hu')
    await settle()
    expect(emailBotPosts).toEqual([])
  })
})
