// GROMZOORGWARN1129: GET /api/gromzo/status carries orgBlock for the Gromzo agents whose channel the organization's
// claude.ai managed settings leave off, and the Gromzo card shows it. The route runs against a FAKE dash.sock; the
// fleet is mocked to three agents (two on Gromzo), each with its own config dir and working dir in a temp folder.
// What is pinned: only Gromzo agents are read (the main agent too, when it takes Gromzo); a blocked agent and an agent
// whose newest MCP log has the skipped line get a row; an allowed one does not; with no row the field is absent;
// the card's helper turns the rows into the line, which exists in both languages.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import http from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeMxdDash, type FakeMxdDash } from './helpers/fake-mxd-dash.js'

const h = vi.hoisted(() => ({
  root: '',
  gromzo: new Set<string>(),
  agents: ['helper', 'writer', 'plain'] as string[],
  extras: [] as string[],
  env: {} as Record<string, string>,
}))

vi.mock('../notify.js', () => ({ notifyChannel: vi.fn(async () => {}), notifyTelegram: vi.fn(async () => {}), notifySecurityEvent: vi.fn(async () => {}) }))
vi.mock('../logger.js', () => {
  const l: Record<string, unknown> = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} }
  l.child = () => l
  return { logger: l }
})
vi.mock('../env.js', async (orig) => ({
  ...(await orig<typeof import('../env.js')>()),
  readEnvFile: (keys?: string[]) => (keys ? Object.fromEntries(keys.filter((k) => k in h.env).map((k) => [k, h.env[k]!])) : { ...h.env }),
}))
vi.mock('../web/agent-config.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => [...h.agents],
  readAgentGromzo: (name: string) => h.gromzo.has(name),
  agentDir: (name: string) => join(h.root, 'agents', name),
}))
vi.mock('../web/main-transcript-root.js', async (orig) => ({
  ...(await orig<typeof import('../web/main-transcript-root.js')>()),
  configDirFor: (name: string) => join(h.root, 'cfg', name),
}))
vi.mock('../web/agent-process.js', async (orig) => ({
  ...(await orig<typeof import('../web/agent-process.js')>()),
  readExtraChannelPluginIds: () => [...h.extras],
}))

const { tryHandleGromzo, resetGromzoOrgBlocksForTest } = await import('../web/routes/gromzo.js')
const { MAIN_AGENT_ID, PROJECT_ROOT } = await import('../config.js')
const { cwdSlug, GROMZO_MCP_LOG_DIR } = await import('../web/org-managed-settings.js')

let fake: FakeMxdDash
let server: http.Server
let origin = ''
const savedHome = process.env.HOME
const SKIPPED = 'Channel notifications skipped: plugin gromzo-channel@gromzo-local is not on the approved channels allowlist'

function settings(agent: string, value: unknown): void {
  const d = join(h.root, 'cfg', agent)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, 'remote-settings.json'), JSON.stringify(value))
}
function skippedLog(cwd: string): void {
  // claudeCacheRoot() on this platform, under the temp HOME.
  const cacheRoot = process.platform === 'darwin' ? join(h.root, 'home', 'Library', 'Caches', 'claude-cli-nodejs') : join(h.root, 'home', '.cache', 'claude-cli-nodejs')
  const d = join(cacheRoot, cwdSlug(cwd), GROMZO_MCP_LOG_DIR)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, '2026-11-29T08-00-00-000Z.jsonl'), JSON.stringify({ debug: SKIPPED }) + '\n')
}
const status = async () => (await (await fetch(origin + '/api/gromzo/status')).json()) as Record<string, unknown>

beforeAll(async () => {
  process.env.NODE_ENV = 'test'
  fake = await startFakeMxdDash()
  h.env.MXD_DASH_SOCK = fake.path
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const ctx = { req, res, path: url.pathname, method: req.method ?? 'GET', url, auth: { kind: 'session', user: 'owner' } } as never
    if (!(await tryHandleGromzo(ctx))) { res.writeHead(404); res.end() }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(async () => {
  server.close(); await fake.close()
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome
})
beforeEach(() => {
  if (h.root) rmSync(h.root, { recursive: true, force: true })
  h.root = mkdtempSync(join(tmpdir(), 'orgwarn-route-'))
  process.env.HOME = join(h.root, 'home')
  h.gromzo = new Set(['helper', 'writer'])
  h.extras = []
  fake.script.clear()
  fake.script.set('status', { ok: true, running: true, linked: true })
  resetGromzoOrgBlocksForTest()
})

describe('GET /api/gromzo/status: orgBlock', () => {
  it('no organization settings anywhere: no orgBlock field', async () => {
    settings('helper', {})
    expect(await status()).toEqual({ available: true, running: true, linked: true })
  })

  it('a Gromzo agent whose organization settings leave the channel off gets a row; an allowed one does not', async () => {
    settings('helper', { channelsEnabled: true })
    settings('writer', { channelsEnabled: true, allowedChannelPlugins: [{ plugin: 'gromzo-channel', marketplace: 'gromzo-local' }] })
    expect((await status()).orgBlock).toEqual([{ agent: 'helper', reason: 'no-allowlist', logSeen: false }])
  })

  it('an agent that is not on Gromzo is not read, even with a blocking file', async () => {
    settings('plain', { channelsEnabled: true })
    expect((await status()).orgBlock).toBeUndefined()
  })

  it('the skipped line in the newest MCP log of a Gromzo agent\'s working dir gives a row', async () => {
    skippedLog(join(h.root, 'agents', 'writer'))
    expect((await status()).orgBlock).toEqual([{ agent: 'writer', reason: null, logSeen: true }])
  })

  it('the main agent is read when it takes Gromzo as an extra channel, from the project root', async () => {
    settings(MAIN_AGENT_ID, { channelsEnabled: true, allowedChannelPlugins: [] })
    expect((await status()).orgBlock).toBeUndefined()
    resetGromzoOrgBlocksForTest()
    h.extras = ['gromzo-channel@gromzo-local']
    expect((await status()).orgBlock).toEqual([{ agent: MAIN_AGENT_ID, reason: 'not-listed', logSeen: false }])
    resetGromzoOrgBlocksForTest()
    rmSync(join(h.root, 'cfg', MAIN_AGENT_ID), { recursive: true, force: true })
    skippedLog(PROJECT_ROOT)
    expect((await status()).orgBlock).toEqual([{ agent: MAIN_AGENT_ID, reason: null, logSeen: true }])
  })

  it('the rows are kept for a while: a changed file shows only after the cache window (or a reset)', async () => {
    settings('helper', {})
    expect((await status()).orgBlock).toBeUndefined()
    settings('helper', { channelsEnabled: true })
    expect((await status()).orgBlock).toBeUndefined()
    resetGromzoOrgBlocksForTest()
    expect((await status()).orgBlock).toEqual([{ agent: 'helper', reason: 'no-allowlist', logSeen: false }])
  })
})

describe('the Gromzo card: gromzoOrgWarn (web/app.js)', () => {
  const APP = readFileSync(join(__dirname, '../../web/app.js'), 'utf-8')
  const fn = APP.match(/^function gromzoOrgWarn\(s\) \{[\s\S]*?\n\}$/m)
  if (!fn) throw new Error('gromzoOrgWarn not found in web/app.js')
  const warn = new Function(`${fn[0]}\nreturn gromzoOrgWarn`)() as (s: unknown) => { key: string; params: { agents: string } } | null

  it('rows name the agents; no rows, no field, a bad shape: nothing', () => {
    expect(warn({ available: true, orgBlock: [{ agent: 'helper', reason: 'no-allowlist' }, { agent: 'writer', logSeen: true }] }))
      .toEqual({ key: 'gromzo.org_warn', params: { agents: 'helper, writer' } })
    for (const s of [null, {}, { orgBlock: [] }, { orgBlock: 'x' }, { orgBlock: [{ agent: 3 }] }]) expect(warn(s), JSON.stringify(s)).toBeNull()
  })

  it('the line exists in both languages, with the {agents} slot and the fix', () => {
    for (const lang of ['hu', 'en']) {
      const src = readFileSync(join(__dirname, `../../web/lang/${lang}.js`), 'utf-8')
      const m = src.match(/'gromzo\.org_warn': '((?:[^'\\]|\\.)*)'/)
      expect(m, lang).not.toBeNull()
      expect(m![1]).toContain('{agents}')
      expect(m![1]).toContain('gromzo-channel@gromzo-local')
      expect(m![1]).toContain('allowedChannelPlugins')
    }
  })

  it('the card has the warning element and loadStatus fills it from the status', () => {
    const html = readFileSync(join(__dirname, '../../web/index.html'), 'utf-8')
    expect(html).toMatch(/id="gromzoOrgWarn" role="alert" hidden/)
    expect(APP).toContain('      const line = gromzoStatusLine(s, Date.now())\n      showOrgWarn(s)\n')
  })
})
