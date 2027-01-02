// INTERNALAPPROVALS1222: with the owner's INTERNAL_APPROVALS on 'log' an agent deletes its OWN memory without the button;
// the content is in the action log first. Another agent's memory, an unnamed caller and 'ask' still need the approval.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const h = vi.hoisted(() => ({ mode: 'log', logFails: false }))
vi.mock('../settings-store.js', async (orig) => {
  const real = await orig<typeof import('../settings-store.js')>()
  return { ...real, getEffectiveSettingValue: (k: string) => (k === 'INTERNAL_APPROVALS' ? h.mode : real.getEffectiveSettingValue(k)) }
})
vi.mock('../action-log.js', async (orig) => {
  const real = await orig<typeof import('../action-log.js')>()
  return { ...real, recordAction: (...a: Parameters<typeof real.recordAction>) => !h.logFails && real.recordAction(...a) }
})
vi.mock('../notify.js', async (orig) => ({
  ...(await orig<typeof import('../notify.js')>()),
  sendOwnerSlackDm: async () => ({ attempted: false, sent: false }), sendOwnerMessage: async () => ({ sent: true }),
}))

const { initDatabase, saveAgentMemory, getMemoryById, listActionLog, listApprovals } = await import('../db.js')
const { tryHandleMemories } = await import('../web/routes/memories.js')

async function del(id: number, agent: string | undefined) {
  const url = new URL(`http://localhost:3420/api/memories/${id}`)
  const out = { status: 200, body: null as any }
  const res = { writeHead: (c: number) => { out.status = c }, end: (b?: string) => { out.body = b ? JSON.parse(b) : null } }
  await tryHandleMemories({ req: Readable.from([]), res, path: url.pathname, method: 'DELETE', url, auth: { kind: 'token', agent } } as unknown as RouteContext)
  return out
}

describe('INTERNAL_APPROVALS=log and the memory delete', () => {
  let id = 0
  beforeEach(() => {
    initDatabase(':memory:')
    h.mode = 'log'; h.logFails = false
    id = saveAgentMemory('samu', 'Stale note about the old runbook', 'hot').id
  })

  it('the own memory goes, its content is in the action log, no request is filed', async () => {
    expect(await del(id, 'samu')).toEqual({ status: 200, body: { ok: true } })
    expect(getMemoryById(id)).toBeUndefined()
    const row = listActionLog(5)[0]
    expect(row).toMatchObject({ type: 'memory_delete', agent_id: 'samu' })
    expect(JSON.parse(row.keys as unknown as string)).toMatchObject({ memory_id: String(id), content: 'Stale note about the old runbook' })
    expect(listApprovals({ category: 'data_delete' })).toHaveLength(0)
  })

  it('no log row, no delete', async () => {
    h.logFails = true
    expect((await del(id, 'samu')).status).toBe(500)
    expect(getMemoryById(id)).toBeDefined()
  })

  it('another agent, an unnamed caller, and the default setting need the approval', async () => {
    expect((await del(id, 'lili')).status).toBe(409)
    expect((await del(id, undefined)).status).toBe(409)
    h.mode = 'ask'
    expect((await del(id, 'samu')).status).toBe(409)
    expect(getMemoryById(id)).toBeDefined()
    expect(listActionLog(5)).toHaveLength(0)
  })
})
