// TELEGRAMCODEX: the channel setup of a Codex agent, through POST /api/agents/:name/channels/:provider and through
// setupAgentChannel itself (the agent-create approval calls it directly). A Codex agent may own only its own Telegram
// bot, set up with an explicit allowFrom, never as an extra channel; it gets no Claude channel plugin. A Claude agent
// is unchanged. Same harness as agent-channel-setup-characterization.test.ts: temp channel dirs, recorders for the
// token check, the busy probe, the welcome message and the process lifecycle.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import type http from 'node:http'
import { Readable } from 'node:stream'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const h = vi.hoisted(() => ({
  root: '',
  calls: [] as Array<[string, ...unknown[]]>,
  codex: new Set<string>(),
}))
h.root = mkdtempSync(join(tmpdir(), 'codex-tg-setup-'))
afterAll(() => { rmSync(h.root, { recursive: true, force: true }) })
const rec = (fn: string, ret?: unknown) => (...a: unknown[]) => { h.calls.push([fn, ...a]); return ret }

vi.mock('../channel-provider.js', async (orig) => ({
  ...(await orig<typeof import('../channel-provider.js')>()),
  channelStateDir: (p: string, dir?: string) => (dir ? join(dir, '.claude', 'channels', p) : join(h.root, '__main__', p)),
  getProvider: () => ({ validateToken: async (t: string) => { h.calls.push(['validateToken', t]); return { ok: true, botName: 'TesztBot' } } }),
  checkTelegramTokenBusy: async (t: string) => { h.calls.push(['checkTelegramTokenBusy', t]); return { busy: false } },
}))
vi.mock('../web/telegram.js', async (orig) => ({
  ...(await orig<typeof import('../web/telegram.js')>()),
  sendWelcomeMessage: (...a: unknown[]) => { h.calls.push(['sendWelcomeMessage', ...a]); return Promise.resolve() },
}))
vi.mock('../web/agent-config.js', async (orig) => {
  const real = await orig<typeof import('../web/agent-config.js')>()
  return {
    ...real,
    agentDir: (n: string) => join(h.root, n),
    listAgentNames: () => [],
    writeAgentChannelProvider: rec('writeAgentChannelProvider'),
    writeAgentExtraChannels: rec('writeAgentExtraChannels'),
    readAgentEngineConfigSafe: (n: string) => (h.codex.has(n) ? { ...real.readAgentEngineConfigSafe(n), engine: 'codex' } : real.readAgentEngineConfigSafe(n)),
  }
})
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  isAgentRunning: () => false,
  stopAgentProcess: async (n: string) => { h.calls.push(['stopAgentProcess', n]); return { ok: true } },
  startAgentProcess: async (n: string) => { h.calls.push(['startAgentProcess', n]); return { ok: true } },
  delay: async () => {},
}))
vi.mock('../web/telegram-codex-bridge.js', async (orig) => ({
  ...(await orig<typeof import('../web/telegram-codex-bridge.js')>()),
  // Records whether the channel token was still on disk when the bridge was stopped.
  stopTelegramCodexBridge: async (n: string) => {
    h.calls.push(['stopTelegramCodexBridge', n, existsSync(join(h.root, n, '.claude', 'channels', 'telegram', '.env'))])
  },
}))

const { tryHandleAgents, setupAgentChannel } = await import('../web/routes/agents.js')
const { PROJECT_ROOT } = await import('../config.js')

const TOKEN = ['7000002', ':AAF', 'fakefakefakefakefakefakefake2'].join('')
const REFUSED = 'Codex agents cannot own channel bindings'
const NEEDS_ALLOW = "a Codex agent's Telegram channel needs allowFrom (the user ids that may write to it)"
let n = 0
function agent(codex: boolean): string {
  const name = `cxtg${n++}`
  mkdirSync(join(h.root, name), { recursive: true })
  if (codex) h.codex.add(name)
  return name
}
const settingsPath = (name: string) => join(h.root, name, '.claude', 'settings.json')
const accessPath = (name: string) => join(h.root, name, '.claude', 'channels', 'telegram', 'access.json')

async function post(name: string, provider: string, data: Record<string, unknown>, auth: unknown = { kind: 'session' }) {
  const req = Readable.from([Buffer.from(JSON.stringify(data))]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  const path = `/api/agents/${name}/channels/${provider}`
  await tryHandleAgents({ req, res, path, method: 'POST', url: new URL(`http://127.0.0.1:3420${path}`), auth } as any, join(PROJECT_ROOT, 'web'))
  return out
}
async function del(name: string, provider: string) {
  const req = Readable.from([]) as unknown as http.IncomingMessage
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res: any = { writeHead(s: number) { out.status = s; return res }, setHeader() {}, end(c?: string) { if (c) { try { out.body = JSON.parse(c) } catch { out.body = c } } } }
  const path = `/api/agents/${name}/channels/${provider}`
  await tryHandleAgents({ req, res, path, method: 'DELETE', url: new URL(`http://127.0.0.1:3420${path}`), auth: { kind: 'session' } } as any, join(PROJECT_ROOT, 'web'))
  return out
}
const envPath = (name: string) => join(h.root, name, '.claude', 'channels', 'telegram', '.env')
const names = () => h.calls.map((c) => c[0])

beforeEach(() => { h.calls.length = 0 })

describe('channel setup of a Codex agent', () => {
  it('telegram with allowFrom: 200, allowlist access, the provider written, no Claude plugin enabled', async () => {
    const a = agent(true)
    const r = await post(a, 'telegram', { botToken: TOKEN, allowFrom: ['123456'] })
    expect(r.status).toBe(200)
    const access = JSON.parse(readFileSync(accessPath(a), 'utf-8'))
    expect([access.dmPolicy, access.allowFrom]).toEqual(['allowlist', ['123456']])
    expect(h.calls).toContainEqual(['writeAgentChannelProvider', a, 'telegram'])
    expect(existsSync(settingsPath(a))).toBe(false)
  })

  it('telegram without allowFrom, or with an empty one: 400 with the reason, nothing checked or written', async () => {
    for (const data of [{ botToken: TOKEN }, { botToken: TOKEN, allowFrom: [] }, { botToken: TOKEN, allowFrom: '123456' }]) {
      const a = agent(true)
      const r = await post(a, 'telegram', data)
      expect([r.status, r.body?.error], JSON.stringify(data)).toEqual([400, NEEDS_ALLOW])
      expect(existsSync(accessPath(a))).toBe(false)
    }
    expect(names()).toEqual([])
  })

  it('telegram as an extra channel: 400 with the old text', async () => {
    const a = agent(true)
    const r = await post(a, 'telegram', { botToken: TOKEN, allowFrom: ['123456'], extra: true })
    expect([r.status, r.body?.error]).toEqual([400, REFUSED])
    expect(names()).toEqual([])
  })

  it('any other provider: 400 with the old text, before the owner gate', async () => {
    for (const provider of ['slack', 'discord', 'googlechat', 'teams']) {
      const a = agent(true)
      const r = await post(a, provider, { botToken: TOKEN, allowFrom: ['123456'] }, undefined)
      expect([r.status, r.body?.error], provider).toEqual([400, REFUSED])
    }
    expect(names()).toEqual([])
  })

  it('setupAgentChannel itself (the agent-create path) applies the same rule', async () => {
    const a = agent(true)
    expect(await setupAgentChannel(a, 'telegram', { botToken: TOKEN })).toEqual({ status: 400, body: { error: NEEDS_ALLOW } })
    expect(await setupAgentChannel(a, 'slack', { botToken: TOKEN, allowFrom: ['1'] })).toEqual({ status: 400, body: { error: REFUSED } })
    expect(names()).toEqual([])
  })
})

describe('channel removal stops the Codex Telegram bridge first', () => {
  it('DELETE telegram: the bridge is stopped while the token is still on disk, then the token is gone', async () => {
    const a = agent(true)
    expect((await post(a, 'telegram', { botToken: TOKEN, allowFrom: ['123456'] })).status).toBe(200)
    expect(existsSync(envPath(a))).toBe(true)
    h.calls.length = 0
    const r = await del(a, 'telegram')
    expect([r.status, r.body]).toEqual([200, { ok: true }])
    expect(h.calls.filter((c) => c[0] === 'stopTelegramCodexBridge')).toEqual([['stopTelegramCodexBridge', a, true]])
    expect(existsSync(envPath(a))).toBe(false)
  })

  it('DELETE of another provider does not touch the bridge', async () => {
    const a = agent(false)
    const r = await del(a, 'slack')
    expect(r.status).toBe(200)
    expect(names()).not.toContain('stopTelegramCodexBridge')
  })
})

describe('channel setup of a Claude agent is unchanged', () => {
  it('telegram without allowFrom: pairing, the Claude plugin enabled', async () => {
    const a = agent(false)
    const r = await post(a, 'telegram', { botToken: TOKEN })
    expect(r.status).toBe(200)
    expect(JSON.parse(readFileSync(accessPath(a), 'utf-8')).dmPolicy).toBe('pairing')
    expect(JSON.parse(readFileSync(settingsPath(a), 'utf-8')).enabledPlugins).toBeTruthy()
  })
})
