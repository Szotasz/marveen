import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdirSync, rmSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { agentDir } from '../web/agent-config.js'
import { initDatabase } from '../db.js'
import { MAIN_AGENT_ID } from '../config.js'
import { tryHandleMessages } from '../web/routes/messages.js'
import type { RouteContext } from '../web/routes/types.js'

// The homoglyph warning is warn-only and lives only in the response body, so
// it has to reach the sender on every success path. A message to a STOPPED
// sub-agent took an early return before the check, and its response carried
// the stopped-recipient `warning` but no `homoglyph_warning`, although the row
// was stored with the lookalike letter. These tests run the real route handler.

function fakeCtx(body: unknown): { ctx: RouteContext; res: { statusCode: number; body: string } } {
  const req = new EventEmitter() as unknown as RouteContext['req'] & { destroy(): void }
  ;(req as unknown as { headers: Record<string, string> }).headers = {}
  ;(req as { destroy(): void }).destroy = () => { /* readBody over-limit hook */ }
  const state = { statusCode: 0, body: '' }
  const res = {
    writeHead(code: number) { state.statusCode = code; return res },
    end(data?: unknown) { state.body = String(data ?? '') },
    setHeader() { /* not used by json() */ },
  } as unknown as RouteContext['res']
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  const path = '/api/messages'
  return { ctx: { req, res, path, method: 'POST', url: new URL(`http://localhost${path}`), fedPeer: null }, res: state }
}

async function post(body: unknown): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  const { ctx, res } = fakeCtx(body)
  const handled = await tryHandleMessages(ctx)
  expect(handled).toBe(true)
  return { statusCode: res.statusCode, json: JSON.parse(res.body) }
}

const CYR_E = '\u0435' // Cyrillic small ie, looks like Latin e

beforeAll(() => {
  process.env.NODE_ENV = 'test'
  initDatabase(':memory:')
})

describe('POST /api/messages: the homoglyph warning reaches the sender of a queued message', () => {
  const STOPPED = 'stopped-test-agent-homoglyph'
  beforeAll(() => { mkdirSync(agentDir(STOPPED), { recursive: true }) })
  afterAll(() => { rmSync(agentDir(STOPPED), { recursive: true, force: true }) })

  it('a stopped sub-agent recipient gets both warnings in separate fields', async () => {
    // No tmux in the test env, so a sub-agent reads as stopped.
    const r = await post({ from: MAIN_AGENT_ID, to: STOPPED, content: `mer${CYR_E}s kesz` })
    expect(r.statusCode).toBe(200)
    expect(r.json.targetRunning).toBe(false)
    expect(r.json.warning).toEqual(expect.stringContaining(STOPPED))
    expect(r.json.homoglyph_warning).toEqual(expect.any(String))
  })

  it('a stopped recipient with clean text gets no homoglyph field', async () => {
    const r = await post({ from: MAIN_AGENT_ID, to: STOPPED, content: 'meres kesz' })
    expect(r.json.targetRunning).toBe(false)
    expect(r.json).not.toHaveProperty('homoglyph_warning')
  })

  it('a running recipient keeps today\'s response: homoglyph warning, no stopped warning', async () => {
    const r = await post({ from: MAIN_AGENT_ID, to: MAIN_AGENT_ID, content: `mer${CYR_E}s kesz` })
    expect(r.statusCode).toBe(200)
    expect(r.json.homoglyph_warning).toEqual(expect.any(String))
    expect(r.json).not.toHaveProperty('targetRunning')
    expect(r.json.warning).toBeUndefined()
  })
})
