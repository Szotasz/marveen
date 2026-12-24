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
    for (const outcome of ['not_verifiable', 'unavailable', 'old_mxd', 'refused', 'reserved_kind', 'expired', undefined]) {
      h.ownerTexts.length = 0
      // GDECSTALECORE1218 (Samu): 'expired' times the request out, as the real post does; the notice still goes out
      const id = await fileWith(async (a) => { if (outcome === 'expired') db.resolveApproval(a.id, 'timeout', 'gromzo_post_expired'); return outcome })
      await settle()
      expect(h.ownerTexts, String(outcome)).toEqual([todays(id, 'hu')])
      // GDECSTALECORE1218: one requester keeps at most 3 open; each round's request is closed before the next
      db.decideApproval({ approvalId: id, status: 'rejected', evidence: { channel: 'test', mode: 'x' } })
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
  it('another category filed here (a generic one, a look-alike): not posted; agent_create is refused, and the owner hears nothing of it', async () => {
    for (const category of ['deploy_retry', 'Permission_change', 'Email_send', 'Calendar_invite']) {
      const r = await file({ category })
      expect(r.status, category).toBe(201)
    }
    expect((await file({ category: 'agent_create' })).status).toBe(403)
    await settle()
    expect(h.posts).toEqual([])
    expect(h.ownerTexts).toHaveLength(4)
  })
  // GCALGROMZOKIND1219: a calendar_invite request goes to the Gromzo app too, on permission_change's filter; on this
  // Telegram install the owner's channel notice still goes (a Telegram notice is not Slack: unchanged)
  it('a calendar_invite request: posted to Gromzo once, in the notice\'s language; the owner\'s channel notice still goes', async () => {
    const saved = routes.reactionDeps.lang
    for (const lang of ['en', 'hu'] as const) {
      routes.reactionDeps.lang = () => lang
      h.posts.length = 0
      h.ownerTexts.length = 0
      try {
        const r = await file({ category: 'calendar_invite' })
        expect(r.status).toBe(201)
        await settle()
        expect(h.posts).toEqual([[r.body.id, 'calendar_invite', lang]])
        expect(h.ownerTexts).toEqual([routes.buildOwnerApprovalText(db.getApproval(r.body.id)!, lang, true)])
      } finally { routes.reactionDeps.lang = saved }
    }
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

// GDECSTALECORE1218 (Samu 45733 4-5): a request lives 24 hours, so the same call asked again while it is open is the
// open request, and the open ones are capped per requester (3) and in all (20).
describe('a permission_change request asked again, and the open cap', () => {
  const H = (c: string) => c.repeat(64)
  const pc = (agent: string, hash: string) => call({ agent_id: agent, category: 'permission_change', action_description: 'Megosztás a könyvelővel.', content_hash: hash })
  const expire = (id: string) => db.getDb().prepare('UPDATE approvals SET timeout_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000) - 1, id)
  const reject = (id: string) => db.decideApproval({ approvalId: id, status: 'rejected', evidence: { channel: 'test', mode: 'x' } })
  // a poster that does what the real one does on 'posted': it records the request's Gromzo row
  const recording = (outcome: string) => routes._setPermissionChangeGromzoPosterForTest(async (a, lang) => {
    h.posts.push([a.id, a.category, lang])
    if (outcome === 'posted') db.recordApprovalGromzoPost(a.id, 'd'.repeat(64), a.content_hash ?? '')
    return outcome
  })
  it('the same requester and content_hash while open: the open request (200), no second card, no second notice', async () => {
    recording('posted')
    const first = await pc('samu', H('a'))
    expect(first.status).toBe(201)
    await settle()
    const again = await pc('samu', H('a'))
    expect(again.status).toBe(200)
    expect(again.body.id).toBe(first.body.id)
    await settle()
    expect(h.posts.map((p) => p[0])).toEqual([first.body.id])
    expect(h.ownerTexts).toHaveLength(1)
    expect(db.listApprovals({ category: 'permission_change', limit: 50 })).toHaveLength(1)
  })
  it('a request that never gets its row, re-filed three times with the real poster: one repost and one main-agent alert in the window, one more after it (Dani 6422180728)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { postApprovalToGromzo } = await import('../web/agent-create-gromzo.js')
      const calls: string[] = []
      // a capable mxd, and a request filed without its payload: every post ends not_verifiable with the main-agent alert
      routes._setPermissionChangeGromzoPosterForTest((a, lang) => postApprovalToGromzo(a, lang, {
        call: async (r) => { calls.push(String(r.verb)); return { ok: false, error: 'unknown_id' } },
        alert: (text) => { db.createAgentMessage('system', 'marveen', text) },
      }))
      const alerts = () => (db.getDb().prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = 'system' AND to_agent = 'marveen' AND content LIKE '%NEM jelent meg a Gromzo-appban%'").get() as { n: number }).n
      const first = await pc('samu', H('a'))
      await settle()
      expect(alerts()).toBe(1)
      for (let i = 0; i < 3; i++) {
        expect((await pc('samu', H('a'))).body.id).toBe(first.body.id)
        await settle()
      }
      expect(alerts()).toBe(2)
      expect(calls).toHaveLength(2)
      vi.setSystemTime(Date.now() + routes.REPOST_WINDOW_MS)
      await pc('samu', H('a'))
      await settle()
      expect(alerts()).toBe(3)
      expect(h.ownerTexts).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })
  for (const failed of ['unavailable', 'refused', 'old_mxd']) {
    it(`the first post said ${failed}: asked again, the same request (200) is posted again, the notice not repeated (Samu PRR_kwDOR8_v088AAAABfsgYOA)`, async () => {
      recording(failed)
      const first = await pc('samu', H('a'))
      expect(first.status).toBe(201)
      await settle()
      recording('posted')
      const again = await pc('samu', H('a'))
      expect(again.status).toBe(200)
      expect(again.body.id).toBe(first.body.id)
      await settle()
      expect(h.posts.map((p) => p[0])).toEqual([first.body.id, first.body.id])
      expect(db.getApprovalGromzoPost(first.body.id)).toBeDefined()
      expect(h.ownerTexts).toHaveLength(1)
      // the row is there now: a third ask posts nothing more
      expect((await pc('samu', H('a'))).status).toBe(200)
      await settle()
      expect(h.posts).toHaveLength(2)
      expect(db.listApprovals({ category: 'permission_change', limit: 50 })).toHaveLength(1)
    })
  }
  it('another hash, another requester, or a closed earlier request: a new request', async () => {
    const first = await pc('samu', H('a'))
    expect((await pc('samu', H('b'))).body.id).not.toBe(first.body.id)
    expect((await pc('geri', H('a'))).body.id).not.toBe(first.body.id)
    reject(first.body.id)
    const after = await pc('samu', H('a'))
    expect(after.status).toBe(201)
    expect(after.body.id).not.toBe(first.body.id)
  })
  it('an expired earlier request is not reused', async () => {
    const first = await pc('samu', H('a'))
    expire(first.body.id)
    const after = await pc('samu', H('a'))
    expect(after.status).toBe(201)
    expect(after.body.id).not.toBe(first.body.id)
  })
  it('the 4th open request of one requester: 429, nothing filed; a decided one frees a place', async () => {
    const ids: string[] = []
    for (const c of ['1', '2', '3']) { const r = await pc('samu', H(c)); expect(r.status).toBe(201); ids.push(r.body.id) }
    await settle()
    const posts = h.posts.length
    const fourth = await pc('samu', H('4'))
    expect(fourth.status).toBe(429)
    await settle()
    expect(h.posts.length).toBe(posts)
    expect(db.listApprovals({ category: 'permission_change', limit: 50 })).toHaveLength(3)
    expect((await pc('geri', H('4'))).status).toBe(201)
    reject(ids[0])
    expect((await pc('samu', H('4'))).status).toBe(201)
  })
  it('GDECSTALECORE1218: the 429 says when a place frees up at the latest: the requester\'s own earliest expiry when its cap is full', async () => {
    const now = Math.floor(Date.now() / 1000)
    const at = (id: string, t: number) => db.getDb().prepare('UPDATE approvals SET timeout_at = ? WHERE id = ?').run(t, id)
    const other = await pc('geri', H('9'))
    at(other.body.id, now + 50)  // another requester's, earlier: not the place this requester waits for
    const ids: string[] = []
    for (const c of ['1', '2', '3']) ids.push((await pc('samu', H(c))).body.id)
    at(ids[0], now + 3000); at(ids[1], now + 1000); at(ids[2], now + 2000)
    const fourth = await pc('samu', H('4'))
    expect(fourth.status).toBe(429)
    expect(fourth.body).toEqual({
      error: `Too many of your open permission_change requests; a place frees up when the owner decides one of yours, or at ${new Date((now + 1000) * 1000).toISOString()} at the latest, when the oldest of yours expires.`,
      frees_at: now + 1000,
    })
  })
  it('20 open in all: the 21st is 429, whoever asks', async () => {
    for (let i = 0; i < 20; i++) expect((await pc(`agent${Math.floor(i / 3)}`, 'c'.repeat(62) + String(i).padStart(2, '0'))).status).toBe(201)
    const full = await pc('newagent', H('f'))
    expect(full.status).toBe(429)
    // the cap in all: the earliest expiry among all of them (each was filed with 24 hours)
    const all = db.listApprovals({ category: 'permission_change', limit: 50 }).map((r) => r.timeout_at as number)
    expect(full.body).toEqual({ error: `Too many open permission_change requests; a place frees up when the owner decides one of them, or at ${new Date(Math.min(...all) * 1000).toISOString()} at the latest, when the oldest of them expires.`, frees_at: Math.min(...all) })
    expect(routes.PERMISSION_CHANGE_MAX_OPEN).toBe(20)
    expect(routes.PERMISSION_CHANGE_MAX_OPEN_PER_REQUESTER).toBe(3)
  })
  it('a row born approved in the chat counts for nothing and is never reused', async () => {
    // three open requests of the main agent, one of them for the very same call: the chat-approved row is still its own
    for (const c of ['a', '1', '2']) expect((await pc('marveen', H(c))).status).toBe(201)
    const ids = new Set<string>()
    for (let i = 0; i < 4; i++) {
      const r = await call({ agent_id: 'marveen', category: 'permission_change', action_description: 'x', content_hash: H('a'), owner_approved_message_id: 4242 + i })
      expect(r.status).toBe(201)
      expect(r.body.status).toBe('approved')
      ids.add(r.body.id)
    }
    expect(ids.size).toBe(4)
  })
  it('another category is neither reused nor capped here', async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 4; i++) { const r = await call({ agent_id: 'samu', category: 'skill_patch', action_description: 'x', content_hash: H('a') }); expect(r.status).toBe(201); ids.add(r.body.id) }
    expect(ids.size).toBe(4)
  })
})
