// GROMZOPERMCHG1217 (marveen#3575): the requester learns where its request goes. A category with its own filing path is
// refused on POST /api/approvals with that path named (agent_create too: a row filed there had no stored spec, so it got
// no Gromzo card and approving it created nothing). Any other category without a Gromzo card is filed as before, with
// two added fields that say so, on an install that has Gromzo.
// SANDBOX: the DB is in memory; the owner's notices, the Gromzo post and the main agent's queue are recorders.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'

const h = vi.hoisted(() => ({ source: 'main_env' as string | null }))

vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), CHANNEL_PROVIDER: 'slack', TELEGRAM_BOT_TOKEN: '', MAIN_AGENT_ID: 'marveen' }))
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: true, sent: true }),
  sendOwnerMessage: async () => ({ sent: true }),
}))
vi.mock('../settings-store.js', async (orig) => ({ ...(await orig<typeof import('../settings-store.js')>()), getEffectiveSettingValue: () => '' }))
vi.mock('../db.js', async (orig) => ({ ...(await orig<typeof import('../db.js')>()), createAgentMessage: () => 0 as never }))
vi.mock('../web/approval-telegram-bot.js', async (orig) => ({
  ...(await orig<typeof import('../web/approval-telegram-bot.js')>()),
  postApprovalToTelegramBot: async () => 'switch_off',
}))

const db = await import('../db.js')
const routes = await import('../web/routes/approvals.js')
const { GROMZO_KINDS } = await import('../web/agent-create-gromzo.js')

const OWNER = { kind: 'session', user: 'owner' }
const SHARED = { kind: 'token', agent: 'samu' }
async function file(body: Record<string, unknown>, auth: Record<string, unknown> = SHARED) {
  const req = Readable.from([Buffer.from(JSON.stringify({ agent_id: 'samu', action_description: 'Kérés', ...body }))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) out.body = JSON.parse(c) } }
  await routes.tryHandleApprovals({ req, res, path: '/api/approvals', method: 'POST', url: new URL('http://127.0.0.1:3420/api/approvals'), auth } as any)
  return out
}
const rows = () => db.listApprovals({})

beforeEach(() => {
  db.initDatabase(':memory:')
  h.source = 'main_env'
  routes.gromzoInstallDeps.gromzoSource = () => h.source
  routes._setPermissionChangeGromzoPosterForTest(async () => 'posted')
  routes.reactionDeps.ownerTarget = async () => 'D0OWNERDM1'
})

describe('a category with its own filing path', () => {
  const PATHS: Record<string, string> = {
    agent_create: 'POST /api/agent-specs',
    schedule_change: 'POST /api/schedule-proposals',
    voice_action: 'POST /api/voice-actions',
    setting_change: 'POST /api/setting-proposals',
    skill_approve: 'POST /api/skills/pending/<id>/request-approval',
    drive_folder_allow: 'POST /api/drive-folder-allow',
    plan_switch: 'POST /api/plan-switch-requests',
    second_review: 'POST /api/review-action',
  }
  for (const [category, path] of Object.entries(PATHS)) {
    it(`${category}: 403 naming ${path}, nothing filed; with spaces around it, with a hash and for the owner session too`, async () => {
      for (const [body, auth] of [[{ category }, SHARED], [{ category: ` ${category} `, content_hash: 'a'.repeat(64) }, SHARED], [{ category }, OWNER]] as const) {
        const r = await file(body, auth)
        expect(r.status).toBe(403)
        expect(r.body).toEqual({ error: `category ${category} is reserved for the server; it is filed by ${path}` })
      }
      expect(rows()).toEqual([])
    })
  }

  it('without Gromzo, agent_create is refused the same way: the row would create nothing there either', async () => {
    h.source = null
    expect((await file({ category: 'agent_create' })).status).toBe(403)
    expect(rows()).toEqual([])
  })
})

describe('a category without a Gromzo card', () => {
  // the last one is a name of Object.prototype: free text, never a Gromzo kind. A category key without a card of its own
  // may get the plain card (plain-approval-gromzo.test.ts).
  for (const category of ['external_message', 'update_rebase', 'email_standing_recipient', 'credential_alias', 'toString']) {
    it(`${category}: 201 with every field of the row, and the two added ones`, async () => {
      const r = await file({ category, content_hash: 'b'.repeat(64) })
      expect(r.status).toBe(201)
      const { gromzo_card, gromzo_note, ...row } = r.body
      expect(gromzo_card).toBe('not_supported')
      expect(gromzo_note).toBe(routes.NO_GROMZO_CARD_NOTE)
      const stored = db.getApproval(r.body.id)!
      expect(row).toEqual({ ...stored, notified_at: null })
      expect(stored).toMatchObject({ agent_id: 'samu', category, status: 'pending', content_hash: 'b'.repeat(64) })
    })
  }

  it('the note says the card does not appear, and does not send the owner to the dashboard', () => {
    expect(routes.NO_GROMZO_CARD_NOTE).toContain('NEM jelenik meg')
    expect(routes.NO_GROMZO_CARD_NOTE).not.toMatch(/dashboard/i)
  })

  it('without Gromzo: today\'s answer, no added field', async () => {
    h.source = null
    const r = await file({ category: 'data_delete' })
    expect(r.status).toBe(201)
    expect(Object.keys(r.body)).not.toContain('gromzo_card')
    expect(Object.keys(r.body)).not.toContain('gromzo_note')
  })

  it('a row the owner already approved in the chat: no added field, there is no decision to wait for', async () => {
    const r = await file({ agent_id: 'marveen', category: 'data_delete', owner_approved_message_id: 42 }, OWNER)
    expect([r.status, r.body.status]).toEqual([201, 'approved'])
    expect(Object.keys(r.body)).not.toContain('gromzo_card')
  })
})

describe('data_delete: only the memory delete, filed by its own route, has a card', () => {
  const HASH = 'c'.repeat(64)
  it('with a hash: 403 naming the memory route, nothing filed; with spaces, and approved in the chat too', async () => {
    for (const [body, auth] of [
      [{ category: 'data_delete' }, SHARED], [{ category: ' data_delete ' }, SHARED], [{ category: 'data_delete' }, OWNER],
      [{ category: 'data_delete', agent_id: 'marveen', owner_approved_message_id: 42 }, OWNER],
    ] as const) {
      const r = await file({ ...body, content_hash: HASH }, auth)
      expect(r.status).toBe(403)
      expect(r.body).toEqual({ error: 'category data_delete with a content_hash is reserved for the server; it is filed by DELETE /api/memories/<id>' })
    }
    expect(rows()).toEqual([])
  })

  it('with a hash, without Gromzo: refused the same way', async () => {
    h.source = null
    expect((await file({ category: 'data_delete', content_hash: HASH })).status).toBe(403)
    expect(rows()).toEqual([])
  })

  it('without a hash: 201 with every field of the row, and its own note', async () => {
    const r = await file({ category: 'data_delete' })
    expect(r.status).toBe(201)
    const { gromzo_card, gromzo_note, ...row } = r.body
    expect([gromzo_card, gromzo_note]).toEqual(['not_supported', routes.DATA_DELETE_NO_CARD_NOTE])
    const stored = db.getApproval(r.body.id)!
    expect(row).toEqual({ ...stored, notified_at: null })
    expect(stored).toMatchObject({ agent_id: 'samu', category: 'data_delete', status: 'pending', content_hash: null })
  })

  it('its note says the card does not appear and what to do, and does not send the owner to the dashboard', () => {
    expect(routes.DATA_DELETE_NO_CARD_NOTE).toContain('NEM jelenik meg')
    expect(routes.DATA_DELETE_NO_CARD_NOTE).toContain('a fő ügynök kérdezze meg a gazdát')
    expect(routes.DATA_DELETE_NO_CARD_NOTE).not.toMatch(/dashboard/i)
  })
})

describe('a category with a Gromzo card, filed here', () => {
  for (const category of ['permission_change', 'calendar_invite', 'email_send']) {
    it(`${category}: 201, no added field`, async () => {
      expect(Object.keys(GROMZO_KINDS)).toContain(category)
      const r = await file({ category })
      expect(r.status).toBe(201)
      expect(Object.keys(r.body)).not.toContain('gromzo_card')
      expect(Object.keys(r.body)).not.toContain('gromzo_note')
    })
  }
})
