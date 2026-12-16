import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// TELEGRAMCODEX wiring: one composed run, fakes only (no network): fake getUpdates -> bridge -> queued row -> wrapped
// for delivery -> reply through the relay route with an injected send.

const root = mkdtempSync(join(tmpdir(), 'tg-e2e-'))
vi.mock('../config.js', async (orig) => ({ ...(await orig<typeof import('../config.js')>()), get PROJECT_ROOT() { return root } }))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  agentDir: (name: string) => join(root, 'agents', name),
}))

const bridge = await import('../web/telegram-codex-bridge.js')
const { TELEGRAM_CODEX_SENDER_ID, TELEGRAM_CODEX_OWNER_SENDER_ID } = await import('../web/sanitize.js')
const { wrapAgentMessageForDelivery } = await import('../web/agent-message-wrap.js')
const { TELEGRAM_CODEX_INBOUND_PREAMBLE } = await import('../prompt-safety.js')
const { tryHandleTelegramRelay } = await import('../web/routes/telegram-relay.js')
const { initDatabase } = await import('../db.js')
initDatabase(':memory:')

mkdirSync(join(root, 'store'), { recursive: true })
afterAll(() => rmSync(root, { recursive: true, force: true }))

const TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghijklmnop'
const AGENT = 'codex-tg'
const agentFolder = join(root, 'agents', AGENT)
const state = join(agentFolder, '.claude', 'channels', 'telegram')
mkdirSync(state, { recursive: true })
writeFileSync(join(state, '.env'), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`)
writeFileSync(join(state, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['42'] }))

const until = async (f: () => boolean) => { for (let i = 0; i < 500 && !f(); i++) await new Promise(r => setTimeout(r, 5)); expect(f()).toBe(true) }

async function reply(chat: string, deps: Record<string, unknown>) {
  const path = '/api/telegram-relay/reply'
  const req = Readable.from([Buffer.from(JSON.stringify({ agent: AGENT, chat_id: chat, text: 'hi there' }))]) as any
  req.headers = {}
  let status = 0
  const res = { writeHead(s: number) { status = s }, end() {}, setHeader() {} } as any
  expect(await tryHandleTelegramRelay({ req, res, path, method: 'POST', auth: true, url: new URL('http://x' + path) } as any, deps as any)).toBe(true)
  return status
}

describe('Telegram for a Codex agent, composed', () => {
  it('allowed DM -> queued row -> wrapped -> reply 200 with the own token; foreign chat 403; stop resolves', async () => {
    const rows: { from: string; to: string; content: string; note: string }[] = []
    let calls = 0
    const dm = { update_id: 10, message: { message_id: 7, date: 1797200000, chat: { id: 42, type: 'private' }, from: { id: 42, first_name: 'Anna' }, text: 'hello bot' } }
    bridge.startTelegramCodexBridge(AGENT, {
      enqueue: (from, to, content, note) => { rows.push({ from, to, content, note }) },
      alreadyQueued: (from, to, note) => rows.some(r => r.from === from && r.to === to && r.note === note),
      ledgerIn: () => {},
      getUpdates: async () => (calls++ === 0 ? [dm] as any : new Promise(() => {})),
      readToken: () => TOKEN,
      agentDir: () => agentFolder,
      ownerUserId: () => '42',
      sleep: () => new Promise<void>(r => setTimeout(r, 1)),
    })
    await until(() => rows.length === 1)
    expect(rows[0]!.from).toBe(TELEGRAM_CODEX_OWNER_SENDER_ID)
    expect(rows[0]!.to).toBe(AGENT)
    const w = wrapAgentMessageForDelivery('channel-inbound', rows[0]!.from, rows[0]!.from, rows[0]!.content, 1)
    expect(w.prefix.startsWith(TELEGRAM_CODEX_INBOUND_PREAMBLE)).toBe(true)
    expect(w.wrapped).toContain('<channel source="telegram" chat_id="42"')

    const send = vi.fn(async (..._a: unknown[]) => ({ ok: true as const, message_id: 1 }))
    const deps = { send, copyGateVerdict: () => null }
    expect(await reply('42', deps)).toBe(200)
    expect(send.mock.calls).toEqual([[TOKEN, 'sendMessage', { chat_id: '42', text: 'hi there' }]])
    expect(await reply('43', deps)).toBe(403)
    expect(send).toHaveBeenCalledTimes(1)

    await expect(bridge.stopTelegramCodexBridge(AGENT)).resolves.toBeUndefined()
    expect(bridge.telegramCodexBridgeRunning(AGENT)).toBe(false)
  })

  it('an allowed colleague who is not the owner arrives from the non-owner id, as untrusted data', async () => {
    const agent = 'codex-tg-colleague'
    const folder = join(root, 'agents', agent)
    const st = join(folder, '.claude', 'channels', 'telegram')
    mkdirSync(st, { recursive: true })
    writeFileSync(join(st, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['43'] }))
    const rows: { from: string; to: string; content: string; note: string }[] = []
    let calls = 0
    const dm = { update_id: 11, message: { message_id: 8, date: 1797200000, chat: { id: 43, type: 'private' }, from: { id: 43, first_name: 'Bela' }, text: 'hi from a colleague' } }
    bridge.startTelegramCodexBridge(agent, {
      enqueue: (from, to, content, note) => { rows.push({ from, to, content, note }) },
      alreadyQueued: (from, to, note) => rows.some(r => r.from === from && r.to === to && r.note === note),
      ledgerIn: () => {},
      getUpdates: async () => (calls++ === 0 ? [dm] as any : new Promise(() => {})),
      readToken: () => TOKEN,
      agentDir: () => folder,
      ownerUserId: () => '42',
      sleep: () => new Promise<void>(r => setTimeout(r, 1)),
    })
    await until(() => rows.length === 1)
    await bridge.stopTelegramCodexBridge(agent)
    expect(rows[0]!.from).toBe(TELEGRAM_CODEX_SENDER_ID)
    expect(rows[0]!.content).toContain('hi from a colleague')
    expect(rows[0]!.content).not.toContain('<channel')
  })
})
