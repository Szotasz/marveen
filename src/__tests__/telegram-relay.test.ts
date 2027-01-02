import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// TELEGRAMCODEX: the outbound half of a Codex agent's Telegram channel (src/web/routes/telegram-relay.ts).

const root = mkdtempSync(join(tmpdir(), 'tg-relay-'))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), get PROJECT_ROOT() { return root } }))

const frozen = { value: false }
vi.mock('../web/fleet-freeze.js', async (orig) => ({
  ...(await orig<typeof import('../web/fleet-freeze.js')>()),
  isFleetFrozen: () => frozen.value,
}))
const running = { value: true }
vi.mock('../web/telegram-codex-bridge.js', async (orig) => ({
  ...(await orig<typeof import('../web/telegram-codex-bridge.js')>()),
  telegramCodexBridgeRunning: () => running.value,
}))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(root, 'agents', name),
}))

const { tryHandleTelegramRelay, defaultTelegramSend } = await import('../web/routes/telegram-relay.js')
const { logger } = await import('../logger.js')
const { getDb, initDatabase } = await import('../db.js')
initDatabase(':memory:')

mkdirSync(join(root, 'store'), { recursive: true })
afterAll(() => rmSync(root, { recursive: true, force: true }))

const TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghijklmnop'
const AGENT = 'tg-agent'

function setupAgent(opts: { access?: unknown; token?: string | null } = {}): void {
  const state = join(root, 'agents', AGENT, '.claude', 'channels', 'telegram')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'access.json'), JSON.stringify(opts.access ?? { dmPolicy: 'allowlist', allowFrom: ['42'] }))
  const token = opts.token === undefined ? TOKEN : opts.token
  if (token === null) rmSync(join(state, '.env'), { force: true })
  else writeFileSync(join(state, '.env'), `TELEGRAM_BOT_TOKEN=${token}\n`)
}

async function post(path: string, body: unknown, method = 'POST', deps: Record<string, unknown> = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as any
  req.headers = {}
  let status = 0
  let out = ''
  const res = { writeHead(s: number) { status = s }, end(b?: string) { out = b ?? '' }, setHeader() {} } as any
  const handled = await tryHandleTelegramRelay({ req, res, path, method, auth: true, url: new URL('http://x' + path) } as any, deps as any)
  expect(handled).toBe(true)
  return { status, raw: out, body: out ? JSON.parse(out) : null }
}

const REPLY = '/api/telegram-relay/reply'
const TYPING = '/api/telegram-relay/typing'
const ok = { ok: true as const, message_id: 555 }
function mk(gate: string | null = null, result: any = ok) {
  const send = vi.fn(async (..._a: unknown[]) => result)
  return { send, gate: vi.fn(() => gate), deps: { send, copyGateVerdict: (() => gate) as (t: string) => string | null } }
}
const good = { agent: AGENT, chat_id: '42', text: 'hello' }

beforeEach(() => {
  frozen.value = false
  running.value = true
  setupAgent()
  getDb().prepare('DELETE FROM conversation_log').run()
})

describe('telegram relay', () => {
  it('405 on other methods', async () => {
    expect((await post(REPLY, good, 'GET', mk().deps)).status).toBe(405)
    expect((await post(TYPING, good, 'PUT', mk().deps)).status).toBe(405)
  })

  it('a: 400 on a bad body', async () => {
    const m = mk()
    const bad = [
      { ...good, extra: 1 }, { ...good, agent: 'Bad Agent' }, { ...good, chat_id: undefined }, { ...good, chat_id: '' },
      { ...good, chat_id: 'your_chat' }, { ...good, chat_id: true }, { ...good, chat_id: 1.5 }, { ...good, text: '' },
      { ...good, text: '   ' }, { ...good, text: 5 }, { agent: AGENT, chat_id: '42' },
    ]
    for (const b of bad) expect((await post(REPLY, b, 'POST', m.deps)).status, JSON.stringify(b)).toBe(400)
    expect((await post(TYPING, { ...good }, 'POST', m.deps)).status).toBe(400) // typing has no text
    expect(m.send).not.toHaveBeenCalled()
  })

  it('a: 4097 chars is 400 (telling to split), 4096 passes', async () => {
    const m = mk()
    const long = await post(REPLY, { ...good, text: 'x'.repeat(4097) }, 'POST', m.deps)
    expect(long.status).toBe(400)
    expect(long.body.error).toMatch(/split/)
    expect((await post(REPLY, { ...good, text: 'x'.repeat(4096) }, 'POST', m.deps)).status).toBe(200)
  })

  it('b: frozen fleet answers 423 even with a bad chat', async () => {
    frozen.value = true
    expect((await post(REPLY, { ...good, chat_id: '999' }, 'POST', mk().deps)).status).toBe(423)
  })

  it('c: stopped bridge answers 409, even with a gate-refused text', async () => {
    running.value = false
    const r = await post(REPLY, good, 'POST', mk('nope').deps)
    expect([r.status, r.body.error]).toEqual([409, 'telegram bridge not running for this agent'])
  })

  it('d: chat not allowed answers 403', async () => {
    expect((await post(REPLY, { ...good, chat_id: '43' }, 'POST', mk('nope').deps)).status).toBe(403)
    setupAgent({ access: { dmPolicy: 'disabled', allowFrom: ['42'] } })
    expect((await post(REPLY, good, 'POST', mk().deps)).status).toBe(403)
    setupAgent({ access: 'garbage' })
    expect((await post(TYPING, { agent: AGENT, chat_id: '42' }, 'POST', mk().deps)).status).toBe(403)
  })

  it('e: gate refusal answers 422 with the reason; typing skips the gate', async () => {
    const m = mk('fix the text')
    const r = await post(REPLY, good, 'POST', m.deps)
    expect([r.status, r.body.error]).toEqual([422, 'fix the text'])
    expect(m.send).not.toHaveBeenCalled()
    expect((await post(TYPING, { agent: AGENT, chat_id: '42' }, 'POST', m.deps)).status).toBe(200)
  })

  it('f: no token answers 409', async () => {
    setupAgent({ token: null })
    const m = mk()
    const r = await post(REPLY, good, 'POST', m.deps)
    expect([r.status, r.body.error]).toEqual([409, 'no telegram token for this agent'])
    expect(m.send).not.toHaveBeenCalled()
  })

  it('success: one send with the own token, one ledger row', async () => {
    const m = mk()
    const r = await post(REPLY, { ...good, chat_id: 42 }, 'POST', m.deps)
    expect([r.status, r.body]).toEqual([200, { ok: true, message_id: 555 }])
    expect(m.send.mock.calls).toEqual([[TOKEN, 'sendMessage', { chat_id: '42', text: 'hello' }]])
    const rows = getDb().prepare('SELECT agent_id, chat_id, direction, message_id, text, source FROM conversation_log').all()
    expect(rows).toEqual([{ agent_id: AGENT, chat_id: '42', direction: 'out', message_id: '555', text: 'hello', source: 'telegram-codex' }])
  })

  it('typing sends one sendChatAction and writes no row', async () => {
    const m = mk()
    const r = await post(TYPING, { agent: AGENT, chat_id: '42' }, 'POST', m.deps)
    expect([r.status, r.body]).toEqual([200, { ok: true }])
    expect(m.send.mock.calls).toEqual([[TOKEN, 'sendChatAction', { chat_id: '42', action: 'typing' }]])
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM conversation_log').get()).toEqual({ n: 0 })
  })

  it('502 on a transport error; the token is in no response and no log line', async () => {
    const lines: string[] = []
    const spies = (['info', 'warn', 'error', 'debug'] as const).map(l =>
      vi.spyOn(logger, l).mockImplementation(((...a: unknown[]) => { lines.push(JSON.stringify(a)) }) as any))
    const send = vi.fn(async () => { throw new Error(`fetch failed for https://api.telegram.org/bot${TOKEN}/sendMessage`) })
    const r = await post(REPLY, good, 'POST', { send, copyGateVerdict: () => null })
    const t = await post(TYPING, { agent: AGENT, chat_id: '42' }, 'POST', { send: async () => ({ ok: false, error: `bad ${TOKEN}` }), copyGateVerdict: () => null })
    spies.forEach(s => s.mockRestore())
    expect([r.status, t.status]).toEqual([502, 502])
    expect(r.raw).toContain('<redacted>')
    expect(r.raw).not.toContain(TOKEN)
    expect(t.raw).not.toContain(TOKEN)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain(TOKEN)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM conversation_log').get()).toEqual({ n: 0 })
  })
})

// The production transport (the route tests above inject their own send).
describe('defaultTelegramSend', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const answer = (body: string, status: number) => vi.fn(async (..._a: unknown[]) => new Response(body, { status }))

  it('posts the JSON payload to the Bot API method and returns the message id', async () => {
    const fetchMock = answer(JSON.stringify({ ok: true, result: { message_id: 9 } }), 200)
    vi.stubGlobal('fetch', fetchMock)
    expect(await defaultTelegramSend(TOKEN, 'sendMessage', { chat_id: '42', text: 'hi' })).toEqual({ ok: true, message_id: 9 })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect([url, init.method, JSON.parse(String(init.body))]).toEqual([`https://api.telegram.org/bot${TOKEN}/sendMessage`, 'POST', { chat_id: '42', text: 'hi' }])
  })

  it('a refusal carries the status, error_code and description; ok:false on HTTP 200 and a non-JSON body are refusals too', async () => {
    const refusing = answer(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), 403)
    vi.stubGlobal('fetch', refusing)
    expect(await defaultTelegramSend(TOKEN, 'sendChatAction', { chat_id: '42', action: 'typing' }))
      .toEqual({ ok: false, error: 'telegram refused: HTTP 403, error_code 403, Forbidden: bot was blocked by the user' })
    expect(refusing.mock.calls[0]?.[0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendChatAction`)
    vi.stubGlobal('fetch', answer(JSON.stringify({ ok: false, error_code: 400 }), 200))
    expect(await defaultTelegramSend(TOKEN, 'sendMessage', { chat_id: '42', text: 'x' })).toEqual({ ok: false, error: 'telegram refused: HTTP 200, error_code 400' })
    vi.stubGlobal('fetch', answer('<html>bad gateway</html>', 502))
    expect(await defaultTelegramSend(TOKEN, 'sendMessage', { chat_id: '42', text: 'x' })).toEqual({ ok: false, error: 'telegram refused: HTTP 502, error_code 502' })
  })
})
