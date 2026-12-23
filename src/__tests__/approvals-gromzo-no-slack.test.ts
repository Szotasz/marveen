// GCALGROMZOKIND1219 (Samu 47141, 104778): on an install that has Gromzo, an owner approval of a Gromzo kind never goes
// to the owner's Slack. Per kind (agent_create, email_send, permission_change, calendar_invite, voice_action and, with
// GSCHEDCHGKIND1223, schedule_change), each
// filed on its own real path: the card went out ("posted") -> no Slack DM and no reaction prompt, the request counts as
// notified; any other outcome (unavailable, refused, not_verifiable, old_mxd, the wait running out) -> no Slack DM, one
// [OWNER_UNREACHED gromzo_<outcome>] row to the main agent. An install without Gromzo keeps today's DM. A request with
// no Gromzo kind (data_delete) and an owner with no Slack target are unchanged. "Has Gromzo" is durable state only:
// the main agent's .env gromzo id or a sub-agent's agent-config flag (both written after the owner approved in the app).
// SANDBOX: the DB is in memory; the Slack DM, the provider send, the Gromzo posts and the main agent's queue are
// recorders; nothing reaches mxd, Slack or Telegram.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'

const h = vi.hoisted(() => ({
  dms: [] as string[],
  provider: [] as string[],
  messages: [] as Array<{ from: string; to: string; text: string }>,
  outcome: 'posted' as unknown,
  slackTarget: 'D0OWNERDM1',
  mainOn: false,
  agents: [] as string[],
  gromzoAgents: new Set<string>(),
  posts: 0,
  channel: 'slack',
  agentsThrow: false,
}))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), get CHANNEL_PROVIDER() { return h.channel }, TELEGRAM_BOT_TOKEN: '', MAIN_AGENT_ID: 'marveen' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async (text: string) => {
    if (!h.slackTarget) return { attempted: false, sent: false }
    h.dms.push(text)
    return { attempted: true, sent: true }
  },
  sendOwnerMessage: async (text: string) => { h.provider.push(text); return { sent: true } },
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))
vi.mock('../db.js', async (orig) => {
  const real = await orig<typeof import('../db.js')>()
  return { ...real, createAgentMessage: (from: string, to: string, text: string) => { h.messages.push({ from, to, text }); return 0 as never } }
})
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  isKnownAgent: () => true,
  listAgentNames: () => { if (h.agentsThrow) throw new Error('unreadable'); return h.agents },
  readAgentGromzo: (name: string) => h.gromzoAgents.has(name),
}))
vi.mock('../web/main-gromzo.js', async (orig) => ({
  ...(await orig<typeof import('../web/main-gromzo.js')>()),
  readMainGromzoToken: () => ({ ok: true, on: h.mainOn, ids: [] }),
}))
const outcome = () => (h.posts++, h.outcome === 'never' ? new Promise(() => {}) : h.outcome === 'reject' ? Promise.reject(new Error('post failed')) : Promise.resolve(h.outcome))
vi.mock('../web/agent-create-gromzo.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-create-gromzo.js')>()),
  postAgentCreateToGromzo: () => outcome(),
  postApprovalToGromzo: () => outcome(),
}))
// One stored task, for the schedule_change proposals.
vi.mock('../web/scheduled-tasks-io.js', async (orig) => ({
  ...(await orig<typeof import('../web/scheduled-tasks-io.js')>()),
  readScheduledTask: (name: string) => (name === 'nightly-check' ? { name, description: 'd', prompt: 'check things', schedule: '0 3 * * *', agent: 'samu', enabled: true, type: 'task', contentHash: 'c'.repeat(64) } : null),
}))
vi.mock('../web/approval-telegram-bot.js', async (orig) => ({
  ...(await orig<typeof import('../web/approval-telegram-bot.js')>()),
  postAgentCreateToTelegramBot: async () => 'switch_off',
  postApprovalToTelegramBot: async () => 'switch_off',
}))

const db = await import('../db.js')
const routes = await import('../web/routes/approvals.js')

const OWNER = { kind: 'session', user: 'owner' }
const SUB = { kind: 'token', agent: 'samu', tokenAgent: 'samu' }
async function call(path: string, body: unknown, auth: Record<string, unknown>) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  await routes.tryHandleApprovals({ req, res, path, method: 'POST', url: new URL(`http://127.0.0.1:3420${path}`), auth } as any)
  return out
}
const settle = () => new Promise((r) => setTimeout(r, 30))

let n = 0
/** Files one request of the kind on its own path; returns its id. */
const FILERS: Record<string, () => Promise<string>> = {
  agent_create: async () => {
    const a = db.createApproval({
      id: `ac-${n++}`, agent_id: 'samu', category: 'agent_create', action_description: 'Új ügynök: kutato', action_payload: null,
      timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: 'a'.repeat(64),
    })
    routes._runAgentCreateNotifierForTest(a, 'hu')
    return a.id
  },
  email_send: () => viaApprovals('email_send'),
  permission_change: () => viaApprovals('permission_change'),
  calendar_invite: () => viaApprovals('calendar_invite'),
  voice_action: async () => {
    const r = await call('/api/voice-actions', { text: `Holnap tízkor hívd vissza a könyvelőt. ${n++}`, requested_by: 'samu' }, SUB)
    expect(r.status).toBe(201)
    return r.body.approvalId as string
  },
  schedule_change: async () => {
    const r = await call('/api/schedule-proposals', { task: 'nightly-check', changes: { schedule: `${n++ % 60} 4 * * *` } }, SUB)
    expect(r.status).toBe(201)
    return r.body.approvalId as string
  },
}
async function viaApprovals(category: string): Promise<string> {
  const r = await call('/api/approvals', { agent_id: 'samu', category, action_description: `Kérés ${n++}` }, OWNER)
  expect(r.status, category).toBe(201)
  return r.body.id as string
}
const missed = () => h.messages.filter((m) => m.from === 'system' && m.to === 'marveen' && m.text.includes('[OWNER_UNREACHED gromzo_')).map((m) => m.text)
const notifiedAt = (id: string) => db.getApproval(id)?.notified_at ?? null

beforeEach(() => {
  db.initDatabase(':memory:')
  h.dms.length = 0
  h.provider.length = 0
  h.messages.length = 0
  h.outcome = 'posted'
  h.slackTarget = 'D0OWNERDM1'
  h.mainOn = true
  h.agents = ['samu']
  h.gromzoAgents = new Set()
  h.posts = 0
  h.channel = 'slack'
  h.agentsThrow = false
  routes._setAgentCreateNotifierForTest(null)
  routes._setPermissionChangeGromzoPosterForTest(() => outcome())
  routes._setGromzoNoticeWaitMsForTest(null)
  routes.reactionDeps.ownerTarget = async () => h.slackTarget
})

for (const kind of Object.keys(FILERS)) {
  describe(`${kind} on a Slack install`, () => {
    it('with Gromzo, the card went out: no Slack DM, no provider send, no main-agent row; notified', async () => {
      const id = await FILERS[kind]()
      await settle()
      expect(h.dms).toEqual([])
      expect(h.provider).toEqual([])
      expect(missed()).toEqual([])
      expect(notifiedAt(id)).not.toBeNull()
    })
    for (const o of ['unavailable', 'refused', 'not_verifiable', 'old_mxd']) {
      it(`with Gromzo, the card did not go out (${o}): no Slack DM; one row to the main agent, naming the request; not notified`, async () => {
        h.outcome = o
        const id = await FILERS[kind]()
        await settle()
        expect(h.dms).toEqual([])
        expect(h.provider).toEqual([])
        const rows = missed()
        expect(rows).toHaveLength(1)
        expect(rows[0]).toContain(`[APPROVAL_REQUEST][OWNER_UNREACHED gromzo_${o}]`)
        expect(rows[0]).toContain(`id=${id}`)
        expect(rows[0]).toContain(`category=${kind}`)
        expect(rows[0]).toContain('adja be újra a kérést')
        expect(rows[0]).toContain('nem ment ki')
        expect(rows[0]).not.toContain('Jóváhagyások oldalán')
        expect(rows[0]).toContain('gromzo_by=main_env')
        expect(rows[0]).not.toContain('Döntések fülén')
        expect(rows[0]).toContain('Egy saját Gromzo-döntéskártya nem hagyja jóvá a kérést.')
        expect(notifiedAt(id)).toBeNull()
      })
    }
    it('with Gromzo, the post never answers: past the wait, no Slack DM, the main agent gets gromzo_timeout', async () => {
      routes._setGromzoNoticeWaitMsForTest(10)
      h.outcome = 'never'
      await FILERS[kind]()
      await settle()
      expect(h.dms).toEqual([])
      expect(missed()).toHaveLength(1)
      expect(missed()[0]).toContain('[OWNER_UNREACHED gromzo_timeout]')
      expect(missed()[0]).toContain('a kártya még kimehet')
      expect(missed()[0]).not.toContain('nem ment ki')
      expect(missed()[0]).toContain('Egy saját Gromzo-döntéskártya nem hagyja jóvá a kérést.')
    })
    it('without Gromzo (no agent switched on), unavailable: today\'s Slack DM, letter for letter; no main-agent row', async () => {
      h.mainOn = false
      h.outcome = 'unavailable'
      const id = await FILERS[kind]()
      await settle()
      expect(h.dms).toEqual([routes.buildOwnerApprovalText(db.getApproval(id)!, 'hu')])
      expect(missed()).toEqual([])
    })
    it('without an agent switched on, but the card went out: no Slack DM (the post itself shows the install has Gromzo)', async () => {
      h.mainOn = false
      const id = await FILERS[kind]()
      await settle()
      expect(h.dms).toEqual([])
      expect(missed()).toEqual([])
      expect(notifiedAt(id)).not.toBeNull()
    })
    it('without a Slack target: the provider path as before, and no main-agent row', async () => {
      h.slackTarget = ''
      h.outcome = 'unavailable'
      await FILERS[kind]()
      await settle()
      expect(h.dms).toEqual([])
      expect(h.provider).toHaveLength(1)
      expect(missed()).toEqual([])
    })
  })
}

describe('"has Gromzo" is the agents\' Gromzo switches, never the post\'s outcome', () => {
  it('a sub-agent switched on counts; the main agent\'s id in the agent list does not', async () => {
    h.mainOn = false
    h.agents = ['marveen', 'samu']
    h.gromzoAgents = new Set(['marveen'])
    expect(routes.gromzoInstallDeps.gromzoSource()).toBeNull()
    h.gromzoAgents = new Set(['samu'])
    expect(routes.gromzoInstallDeps.gromzoSource()).toBe('agent:samu')
  })
  it('a sub-agent folder name outside the agent alphabet is not echoed into the row (Dani 104920)', () => {
    h.mainOn = false
    h.agents = ['marveen', 'bad name;x']
    h.gromzoAgents = new Set(['bad name;x'])
    expect(routes.gromzoInstallDeps.gromzoSource()).toBe('agent:<not an agent name>')
  })
  it('the Gromzo provider counts on its own', () => {
    h.mainOn = false
    h.agents = []
    h.channel = 'gromzo'
    expect(routes.gromzoInstallDeps.gromzoSource()).toBe('provider')
    h.channel = 'slack'
    expect(routes.gromzoInstallDeps.gromzoSource()).toBeNull()
  })
  it('an unreadable state counts as no Gromzo: a not-posted request keeps today\'s Slack DM, no main-agent row', async () => {
    h.mainOn = false
    h.agentsThrow = true
    expect(routes.gromzoInstallDeps.gromzoSource()).toBeNull()
    h.outcome = 'unavailable'
    await FILERS.calendar_invite()
    await settle()
    expect(h.dms).toHaveLength(1)
    expect(missed()).toEqual([])
  })
  it('voice_action: a post that rejects takes the not-posted branch (main-agent row, no Slack DM, not notified)', async () => {
    h.outcome = 'reject'
    const id = await FILERS.voice_action()
    await settle()
    expect(h.dms).toEqual([])
    expect(missed()).toHaveLength(1)
    expect(missed()[0]).toContain('[OWNER_UNREACHED gromzo_error]')
    expect(notifiedAt(id)).toBeNull()
  })
  it('voice_action: fileVoiceAction itself turns a rejecting post into the outcome error (the layer under the route)', async () => {
    const { fileVoiceAction } = await import('../web/voice-action-approval.js')
    const r = fileVoiceAction('samu', { text: `Holnap tízkor hívd vissza a könyvelőt. ${n++}`, requested_by: 'samu' }, 'hu', () => Promise.reject(new Error('post failed')))
    expect(r.status).toBe(201)
    await expect(r.gromzoPost).resolves.toBe('error')
  })
  it('the main agent\'s .env switch counts on its own', () => {
    h.agents = []
    h.mainOn = true
    expect(routes.gromzoInstallDeps.gromzoSource()).toBe('main_env')
    h.mainOn = false
    expect(routes.gromzoInstallDeps.gromzoSource()).toBeNull()
  })
  it('a sub-agent switched on, a not-posted email_send: the main agent gets it, no Slack DM', async () => {
    h.mainOn = false
    h.gromzoAgents = new Set(['samu'])
    h.outcome = 'unavailable'
    await FILERS.email_send()
    await settle()
    expect(h.dms).toEqual([])
    expect(missed()).toHaveLength(1)
    expect(missed()[0]).toContain('gromzo_by=agent:samu')
  })
})

// Iris 47198: the main agent's row tells the requester to file again once Gromzo is back. Measured here: a request
// filed again on the filing path posts its own card (permission_change and agent_create re-filing the same call get
// the open row reposted instead, approvals-permission-change-gromzo.test.ts).
describe('filed again after a miss, with Gromzo back: the new request gets its card', () => {
  for (const kind of ['calendar_invite', 'email_send', 'permission_change', 'voice_action', 'schedule_change']) {
    it(kind, async () => {
      h.outcome = 'unavailable'
      await FILERS[kind]()
      await settle()
      expect(missed()).toHaveLength(1)
      const before = h.posts
      h.outcome = 'posted'
      const again = await FILERS[kind]()
      await settle()
      expect(h.posts).toBe(before + 1)
      expect(notifiedAt(again)).not.toBeNull()
      expect(missed()).toHaveLength(1)
      expect(h.dms).toEqual([])
    })
  }
})

describe('a kind without a Gromzo card (data_delete, second_review): unchanged', () => {
  it('a server-filed request on an install with Gromzo: today\'s Slack DM, no main-agent row', async () => {
    const a = db.createApproval({
      id: `dd-${n++}`, agent_id: 'samu', category: 'data_delete', action_description: 'Egy sor törlése', action_payload: null,
      timeout_at: Math.floor(Date.now() / 1000) + 3600, content_hash: 'b'.repeat(64),
    })
    routes._notifyOwnerForTest(a, 'hu')
    await settle()
    expect(h.dms).toEqual([routes.buildOwnerApprovalText(a, 'hu')])
    expect(missed()).toEqual([])
  })
})
