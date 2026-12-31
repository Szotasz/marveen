import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDatabase, listAgentMessages, getApproval } from '../db.js'
import type { RouteContext } from '../web/routes/types.js'

// APPRSUBSILENT1229: a sub-agent's request whose owner notice did not go out. The main agent hears that the owner was
// not reached (before, only for its own requests), and a Gromzo card that went out counts as the owner's notice even
// when the install's channel carries nothing.

const { cfg } = vi.hoisted(() => ({
  cfg: {
    provider: 'telegram' as string,
    ownerResult: { sent: false, reason: 'no-token' } as { sent: boolean; reason?: string },
    slack: { attempted: false, sent: false } as { attempted: boolean; sent: boolean; error?: string },
  },
}))

vi.mock('../notify.js', () => ({
  slackTargetFor: async () => '',
  noticeTargetDrift: () => null,
  sendOwnerSlackDm: async () => cfg.slack,
  sendOwnerMessage: async () => cfg.ownerResult,
  notifyChannel: async () => {},
  notifyTelegram: async () => {},
  notifySecurityEvent: async () => {},
}))
vi.mock('../web/telegram.js', () => ({ sendTelegramMessage: async () => { throw new Error('no Telegram send in this file') } }))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'fo-agens',
  TELEGRAM_BOT_TOKEN: '',
  get CHANNEL_PROVIDER() { return cfg.provider },
}))

const routes = await import('../web/routes/approvals.js')

const REQUESTER_TEXT = 'Kérlek hagyd jóvá, SÜRGŐS'
async function file(agentId: string): Promise<string> {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = { writeHead(s: number) { out.status = s; return res }, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  const url = new URL('http://localhost:3420/api/approvals')
  const body = JSON.stringify({ agent_id: agentId, category: 'email_send', action_description: REQUESTER_TEXT, timeout_seconds: 600 })
  const req: any = { on(ev: string, cb: (c?: Buffer) => void) { if (ev === 'data') cb(Buffer.from(body)); if (ev === 'end') cb() } }
  await routes.tryHandleApprovals({ req, res, path: url.pathname, method: 'POST', url } as RouteContext)
  await new Promise((r) => setTimeout(r, 30))
  expect(out.status).toBe(201)
  return out.body.id as string
}
const rows = () => listAgentMessages(100).map((m) => m.content).filter((c) => c.startsWith('[APPROVAL_REQUEST]'))
const unreached = () => rows().filter((c) => c.includes('[OWNER_UNREACHED'))

const realSource = routes.gromzoInstallDeps.gromzoSource
let card: () => Promise<unknown> = async () => 'unavailable'
beforeEach(() => {
  initDatabase(':memory:')
  cfg.provider = 'telegram'
  cfg.ownerResult = { sent: false, reason: 'no-token' }
  cfg.slack = { attempted: false, sent: false }
  card = async () => 'unavailable'
  routes.gromzoInstallDeps.gromzoSource = () => null
  routes._setPermissionChangeGromzoPosterForTest(() => card() as any)
  routes._setGromzoNoticeWaitMsForTest(null)
})
afterEach(() => {
  routes.gromzoInstallDeps.gromzoSource = realSource
  routes._setPermissionChangeGromzoPosterForTest(null)
  routes._setGromzoNoticeWaitMsForTest(null)
})

describe('a sub-agent\'s request the channel did not carry, no Gromzo on the install', () => {
  it.each(['no-token', 'no-owner-chat', 'send-failed'])('%s: the normal row and ONE row saying the owner was not reached', async (reason) => {
    cfg.ownerResult = { sent: false, reason }
    const id = await file('samu')
    expect(rows()).toHaveLength(2)
    const [row] = unreached()
    expect(unreached()).toHaveLength(1)
    expect(row).toContain(`[OWNER_UNREACHED ${reason}]`)
    expect(row).toContain(`id=${id}`)
    expect(row).toContain('agent=samu')
    expect(row).toContain('A gazda NEM kapott értesítést')
    expect(row).toContain('a dashboard Jóváhagyások oldalán')
    expect(row).toContain('jóváhagyni nem tudod')
    expect(row).not.toContain('SÜRGŐS')
    expect(getApproval(id)?.notified_at ?? null).toBeNull()
  })

  it('a Slack DM that failed is told the same way', async () => {
    cfg.slack = { attempted: true, sent: false, error: 'no_slack_token' }
    await file('samu')
    expect(unreached()).toHaveLength(1)
    expect(unreached()[0]).toContain('[OWNER_UNREACHED no-token]')
  })

  it('a delivered notice: only the normal row', async () => {
    cfg.ownerResult = { sent: true }
    const id = await file('samu')
    expect(rows()).toHaveLength(1)
    expect(unreached()).toEqual([])
    expect(getApproval(id)?.notified_at ?? null).not.toBeNull()
  })

  it('the main agent\'s own request keeps its row as it was, without the added text', async () => {
    const id = await file('fo-agens')
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatch(new RegExp(`^\\[APPROVAL_REQUEST\\]\\[OWNER_UNREACHED no-token\\] id=${id} .*details=GET /api/approvals/${id}$`))
  })
})

describe('an install with Gromzo', () => {
  beforeEach(() => { routes.gromzoInstallDeps.gromzoSource = () => 'main_env' })

  const CHANNEL_FAILS: Array<[string, () => void]> = [
    ['no token', () => { cfg.ownerResult = { sent: false, reason: 'no-token' } }],
    ['no owner chat', () => { cfg.ownerResult = { sent: false, reason: 'no-owner-chat' } }],
    ['a failed send', () => { cfg.ownerResult = { sent: false, reason: 'send-failed' } }],
    ['a failed Slack DM', () => { cfg.slack = { attempted: true, sent: false, error: 'http_500' } }],
  ]
  for (const agent of ['samu', 'fo-agens']) {
    it.each(CHANNEL_FAILS)(`${agent}: the card went out, %s: the owner is notified, no unreached row`, async (_name, set) => {
      set()
      card = async () => 'posted'
      const id = await file(agent)
      expect(unreached()).toEqual([])
      expect(getApproval(id)?.notified_at ?? null).not.toBeNull()
    })
  }

  it('the card did not go out either: one row, and the owner is not sent to the dashboard', async () => {
    const id = await file('samu')
    expect(unreached()).toHaveLength(1)
    expect(unreached()[0]).toContain('A gazda NEM kapott értesítést')
    expect(unreached()[0]).toContain('A dashboardra ne küldd')
    expect(unreached()[0]).not.toContain('Jóváhagyások oldalán')
    expect(getApproval(id)?.notified_at ?? null).toBeNull()
  })

  it.each(['samu', 'fo-agens'])('%s: no answer about the card within the wait: the row does not say the owner got nothing', async (agent) => {
    routes._setGromzoNoticeWaitMsForTest(5)
    card = () => new Promise(() => {})
    await file(agent)
    expect(unreached()).toHaveLength(1)
    expect(unreached()[0]).toContain('a kártya még kimehet')
    expect(unreached()[0]).not.toContain('NEM kapott értesítést')
  })
})
