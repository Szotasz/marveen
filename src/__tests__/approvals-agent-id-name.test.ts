// APPROVALAGENTID1218: POST /api/approvals takes agent_id only in the for_agent alphabet (isForAgentName), checked on
// the trimmed value, because the requester goes out as-is on the owner's channels (the Telegram title, the Slack header,
// the Teams facts): a line break in it would write a false line above the real ones. A padded good name keeps working
// and is stored trimmed. The server's own paths (fileServerApproval) are not behind this check and keep filing rows.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, MAIN_AGENT_ID: 'fo-agens', TELEGRAM_BOT_TOKEN: '' }
})
vi.mock('../web/telegram.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/telegram.js')>()
  return { ...real, sendTelegramMessage: vi.fn(async () => null) }
})

import { initDatabase, getApproval, listApprovals } from '../db.js'
import { gateRequest } from '../web/auth-gate.js'
import { tryHandleApprovals, fileServerApproval } from '../web/routes/approvals.js'
import type { RouteContext } from '../web/routes/types.js'

const MAIN = 'fo-agens'
const MAIN_TOKEN = 'f'.repeat(64)
const CAT = 'teszt_inditas'

type Out = { status: number; body: any }

function mkReq(body: unknown): http.IncomingMessage {
  const r = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as http.IncomingMessage
  ;(r as unknown as { headers: Record<string, string> }).headers = { authorization: `Bearer ${MAIN_TOKEN}` }
  return r
}

function mkRes(out: Out): http.ServerResponse {
  const res = {
    writeHead(code: number) { out.status = code; return res },
    end(data?: unknown) { if (data !== undefined) { try { out.body = JSON.parse(String(data)) } catch { out.body = String(data) } } },
    setHeader() { return res },
  }
  return res as unknown as http.ServerResponse
}

/** gate -> route, as web.ts runs them, with the shared dashboard token. */
async function post(body: unknown): Promise<Out> {
  const out: Out = { status: 0, body: null }
  const req = mkReq(body)
  const res = mkRes(out)
  const url = new URL('http://127.0.0.1/api/approvals')
  const auth = await gateRequest(req, res, url, url.pathname, 'POST', {
    dashboardToken: MAIN_TOKEN, resolveAgentToken: () => null, mainAgentId: MAIN,
  })
  if (auth === null) return out
  const ctxAuth = auth.kind === 'token' ? { kind: 'token' as const, agent: auth.agent } : undefined
  const ctx: RouteContext = { req, res, path: url.pathname, method: 'POST', url, auth: ctxAuth }
  expect(await tryHandleApprovals(ctx)).toBe(true)
  await new Promise((r) => setImmediate(r))
  return out
}

beforeEach(() => {
  initDatabase(':memory:')
})

describe('POST /api/approvals: agent_id is an agent name (APPROVALAGENTID1218)', () => {
  it.each([
    ['a line break', 'samu\nCímzett: hamis@example.invalid'],
    ['a space inside', 'samu tomi'],
    ['a colon', 'owner:x'],
    ['65 characters', 'a'.repeat(65)],
    ['a tab', 'samu\tx'],
    ['a carriage return', 'samu\rx'],
  ])('%s: 400, nothing stored', async (_label, agentId) => {
    const r = await post({ agent_id: agentId, category: CAT, action_description: 'x' })
    expect(r.status, JSON.stringify(r.body)).toBe(400)
    expect(r.body.error).toContain('agent_id must be an agent name')
    expect(listApprovals({ limit: 50 })).toEqual([])
  })

  it.each([['empty', ''], ['only spaces', '   '], ['not a string', 7]])('%s: 400 as before (agent_id is required)', async (_label, agentId) => {
    const r = await post({ agent_id: agentId, category: CAT, action_description: 'x' })
    expect(r.status).toBe(400)
    expect(r.body.error).toBe('agent_id is required')
    expect(listApprovals({ limit: 50 })).toEqual([])
  })

  it('64 characters, every allowed sign: 201', async () => {
    const name = `Ab_-9${'x'.repeat(59)}`
    expect(name.length).toBe(64)
    const r = await post({ agent_id: name, category: CAT, action_description: 'x' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(getApproval(r.body.id)!.agent_id).toBe(name)
  })

  it('a padded good name: 201, stored trimmed (unchanged behaviour)', async () => {
    const r = await post({ agent_id: '  samu \n', category: CAT, action_description: 'x' })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect(getApproval(r.body.id)!.agent_id).toBe('samu')
  })

  it("the server's own path is not behind the check: fileServerApproval with 'unknown' still files a row", () => {
    const a = fileServerApproval({ agent_id: 'unknown', category: 'data_delete', action_description: 'x', content_hash: 'ab'.repeat(32) })
    expect(getApproval(a.id)!.agent_id).toBe('unknown')
    expect(listApprovals({ limit: 50 }).map((r) => r.id)).toContain(a.id)
  })
})
