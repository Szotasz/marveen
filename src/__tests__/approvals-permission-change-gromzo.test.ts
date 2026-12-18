// GROMZOPERMCHG1217 (Samu 45420): an agent files a permission_change request on POST /api/approvals (as the sharing
// gate tells it), and that is where it also goes to the owner's Gromzo app: once, in the language of the owner's
// notice, never for another category filed here, never for a row born approved in the chat. The owner's channel notice
// still goes out (the fallback), and (Samu 102413) it names the Gromzo app as the place to decide only when the card
// went out; any other outcome, a slow post or a throwing one: today's text, letter for letter. The agent_create notifier
// follows the same rule. SANDBOX: the DB is in memory, the owner's channel and the Gromzo post are recorders.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'

const h = vi.hoisted(() => ({ ownerTexts: [] as string[], posts: [] as Array<[string, string, string]>, agentCreatePost: (async () => 'posted') as () => Promise<unknown> }))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: '', MAIN_AGENT_ID: 'marveen' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: false }),
  sendOwnerMessage: async (text: string) => { h.ownerTexts.push(text); return { sent: true } },
}))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-create-gromzo.js')>()),
  postAgentCreateToGromzo: () => h.agentCreatePost(),
}))
vi.mock('../web/approval-telegram-bot.js', async (orig) => ({
  ...(await orig<typeof import('../web/approval-telegram-bot.js')>()),
  postAgentCreateToTelegramBot: async () => 'switch_off',
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))

const db = await import('../db.js')
const routes = await import('../web/routes/approvals.js')
const { OWNER_TEXT } = await import('../web/approval-texts.js')

const OWNER = { kind: 'session', user: 'owner' }
async function call(body: unknown, auth: Record<string, unknown> = OWNER) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await routes.tryHandleApprovals({ req, res, path: '/api/approvals', method: 'POST', url: new URL('http://127.0.0.1:3420/api/approvals'), auth } as any)
  return out
}
const settle = () => new Promise((r) => setTimeout(r, 20))
const file = (body: Record<string, unknown>) => call({ agent_id: 'marveen', action_description: 'Megosztás a könyvelővel.', ...body })

beforeEach(() => {
  db.initDatabase(':memory:')
  h.ownerTexts.length = 0
  h.posts.length = 0
  routes._setPermissionChangeGromzoPosterForTest(async (a, lang) => { h.posts.push([a.id, a.category, lang]); return 'posted' })
  routes._setGromzoNoticeWaitMsForTest(null)
  routes._setAgentCreateNotifierForTest(null)
  h.agentCreatePost = async () => 'posted'
})

const todays = (id: string, lang: 'hu' | 'en') => routes.buildOwnerApprovalText(db.getApproval(id)!, lang)
async function fileWith(poster: (a: import('../db.js').Approval) => Promise<unknown>, lang: 'hu' | 'en' = 'hu') {
  routes._setPermissionChangeGromzoPosterForTest((a) => poster(a))
  const saved = routes.reactionDeps.lang
  routes.reactionDeps.lang = () => lang
  try {
    const r = await file({ category: 'permission_change' })
    expect(r.status).toBe(201)
    return r.body.id as string
  } finally { routes.reactionDeps.lang = saved }
}

describe('the owner\'s notice says where to decide (Samu 102413)', () => {
  it('the card went out: "decide on the Gromzo app", the dashboard as the fallback line below; both languages', async () => {
    for (const lang of ['hu', 'en'] as const) {
      h.ownerTexts.length = 0
      const id = await fileWith(async () => 'posted', lang)
      await settle()
      const t = OWNER_TEXT[lang]
      const lines = h.ownerTexts[0].split('\n')
      expect(lines.slice(-2)).toEqual([t.decideOnGromzo, t.orOnDashboard(routes.approvalsPageUrl(), id)])
      expect(h.ownerTexts[0]).not.toContain(t.decideOnDashboard(id))
      expect(h.ownerTexts).toEqual([routes.buildOwnerApprovalText(db.getApproval(id)!, lang, true)])
    }
  })
  it('any other outcome: today\'s text, letter for letter', async () => {
    for (const outcome of ['not_verifiable', 'unavailable', 'old_mxd', 'refused', 'reserved_kind', undefined]) {
      h.ownerTexts.length = 0
      const id = await fileWith(async () => outcome)
      await settle()
      expect(h.ownerTexts, String(outcome)).toEqual([todays(id, 'hu')])
    }
  })
  it('a post that throws at once, or rejects: today\'s text, and the notice is not lost', async () => {
    for (const poster of [() => { throw new Error('boom') }, async () => { throw new Error('later') }]) {
      h.ownerTexts.length = 0
      const id = await fileWith(poster as () => Promise<unknown>)
      await settle()
      expect(h.ownerTexts).toEqual([todays(id, 'hu')])
    }
  })
  // PERMCHGTESTFLAKE1218: the two cap tests run on a fake clock. On the real one the "nothing before the cap" check had
  // about 10 ms of slack, and a pause that long between the cap timer and the test's own timer failed it under load.
  it('a post that never answers: the notice waits only up to the cap, then goes with today\'s text', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      routes._setGromzoNoticeWaitMsForTest(30)
      const id = await fileWith(() => new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(29)
      expect(h.ownerTexts).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(h.ownerTexts).toEqual([todays(id, 'hu')])
    } finally { vi.useRealTimers() }
  })
  it('a slow post that says "posted" after the cap: today\'s text (the notice did not wait for it)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      routes._setGromzoNoticeWaitMsForTest(10)
      const id = await fileWith(() => new Promise((r) => setTimeout(() => r('posted'), 40)))
      await vi.advanceTimersByTimeAsync(60)
      expect(h.ownerTexts).toEqual([todays(id, 'hu')])
    } finally { vi.useRealTimers() }
  })
  it('the default cap is 10 s', () => {
    expect(routes.GROMZO_NOTICE_WAIT_MS).toBe(10_000)
  })
  it('the agent_create notifier follows the same rule: posted names the app, anything else is today\'s text', async () => {
    for (const [outcome, gromzo] of [['posted', true], ['unavailable', false]] as const) {
      h.ownerTexts.length = 0
      h.agentCreatePost = async () => outcome
      const a = db.createApproval({ id: `ac-${outcome}`, agent_id: 'samu', category: 'agent_create', action_description: 'Új ügynök: kutato', action_payload: null, timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: 'a'.repeat(64) })
      routes._runAgentCreateNotifierForTest(a, 'hu')
      await settle()
      expect(h.ownerTexts).toEqual([routes.buildOwnerApprovalText(a, 'hu', gromzo)])
    }
  })
})

describe('POST /api/approvals and the Gromzo app', () => {
  it('a permission_change request: posted to Gromzo once, in the notice\'s language; the owner\'s channel notice still goes', async () => {
    const saved = routes.reactionDeps.lang
    for (const lang of ['en', 'hu'] as const) {
      routes.reactionDeps.lang = () => lang
      h.posts.length = 0
      h.ownerTexts.length = 0
      try {
        const r = await file({ category: 'permission_change' })
        expect(r.status).toBe(201)
        await settle()
        expect(h.posts).toEqual([[r.body.id, 'permission_change', lang]])
        expect(h.ownerTexts).toHaveLength(1)
      } finally { routes.reactionDeps.lang = saved }
    }
  })
  it('another category filed here (agent_create, calendar_invite, a generic one, a look-alike): not posted', async () => {
    for (const category of ['agent_create', 'calendar_invite', 'deploy_retry', 'Permission_change', 'Email_send']) {
      const r = await file({ category })
      expect(r.status, category).toBe(201)
    }
    await settle()
    expect(h.posts).toEqual([])
    expect(h.ownerTexts).toHaveLength(5)
  })
  // MCPSENDGRANT3581 (issue #3581): an email_send request goes to the Gromzo app too; the post is its own filter
  it('an email_send request: posted to Gromzo once, in the notice\'s language; the owner\'s channel notice still goes', async () => {
    const saved = routes.reactionDeps.lang
    for (const lang of ['en', 'hu'] as const) {
      routes.reactionDeps.lang = () => lang
      h.posts.length = 0
      h.ownerTexts.length = 0
      try {
        const r = await file({ category: 'email_send' })
        expect(r.status).toBe(201)
        await settle()
        expect(h.posts).toEqual([[r.body.id, 'email_send', lang]])
        expect(h.ownerTexts).toHaveLength(1)
      } finally { routes.reactionDeps.lang = saved }
    }
  })
  it('an email_send row born approved in the chat: not asked again', async () => {
    const r = await file({ category: 'email_send', owner_approved_message_id: 4242 })
    expect(r.status).toBe(201)
    await settle()
    expect(h.posts).toEqual([])
  })
  it('a permission_change row born approved in the chat (the main agent names the owner\'s message): not asked again', async () => {
    const r = await file({ category: 'permission_change', owner_approved_message_id: 4242 })
    expect(r.status).toBe(201)
    expect(r.body.status).toBe('approved')
    await settle()
    expect(h.posts).toEqual([])
  })
  it('a refused request (no description): nothing filed, nothing posted', async () => {
    const r = await call({ agent_id: 'marveen', category: 'permission_change' })
    expect(r.status).toBe(400)
    await settle()
    expect(h.posts).toEqual([])
  })
})
