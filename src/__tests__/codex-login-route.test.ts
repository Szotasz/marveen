import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

// CODEXLOGIN1213: the codex-login routes, with a fake `codex`. The API key is typed by the owner, never read from the vault.
const sandbox = mkdtempSync(join(resolve('.'), '.codex-login-route-'))
mkdirSync(join(sandbox, 'store'))
mkdirSync(join(sandbox, '.git'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(), PROJECT_ROOT: sandbox, STORE_DIR: join(sandbox, 'store'),
}))
vi.mock('../db.js', async original => ({
  ...await original<typeof import('../db.js')>(), countDashboardUsers: () => 1,
}))
vi.mock('../web/agent-process.js', async original => ({
  ...await original<typeof import('../web/agent-process.js')>(),
  isAgentRunning: vi.fn(() => false), agentHasChannel: () => false,
}))
const KEY = 'sk-route-' + 'y'.repeat(24)
const logLines: string[] = []
vi.mock('../logger.js', async (orig) => {
  const real = (await orig<typeof import('../logger.js')>()).logger
  const capture = (level: string) => (obj: unknown, msg?: string) => { logLines.push(`${level} ${JSON.stringify(obj)} ${msg ?? ''}`) }
  return { logger: new Proxy(real, { get: (t, k) => (k === 'info' || k === 'warn' || k === 'error' || k === 'debug' ? capture(String(k)) : Reflect.get(t, k)) }) }
})

const fakeBin = join(sandbox, 'fake-codex.mjs')
writeFileSync(fakeBin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = ${JSON.stringify(sandbox)}
writeFileSync(join(dir, 'argv.json'), JSON.stringify(process.argv.slice(2)))
if (process.argv[2] === 'logout') {
  // CODEXLOGOUT1213: as measured on codex-cli 0.172.0
  import('node:fs').then(({ rmSync }) => { rmSync(join(process.env.CODEX_HOME, 'auth.json'), { force: true }); process.exit(0) })
} else if (process.argv.includes('--with-api-key')) {
  let input = ''
  process.stdin.on('data', (c) => { input += c })
  process.stdin.on('end', () => { writeFileSync(join(dir, 'stdin.txt'), input); writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), '{}'); process.exit(0) })
} else {
  process.stdout.write('Open https://auth.example.test/codex/device and enter ABCD-12345\\n')
  setInterval(() => {}, 1000)
}
`)
chmodSync(fakeBin, 0o755)
process.env.MARVEEN_CODEX_BIN = fakeBin

const { tryHandleAgents } = await import('../web/routes/agents.js')
const { agentDir } = await import('../web/agent-config.js')
const { codexHomeFor } = await import('../web/agent-engine.js')
const { resetCodexLoginSessionsForTest } = await import('../web/codex-login.js')
const { seedAgentConfig } = await import('./helpers/engine-boundary-seed.js')
const agentProcess = await import('../web/agent-process.js')
afterEach(() => resetCodexLoginSessionsForTest())
afterAll(() => { delete process.env.MARVEEN_CODEX_BIN; rmSync(sandbox, { recursive: true, force: true }) })

const owner = { kind: 'session' } as RouteContext['auth']
async function request(path: string, method: string, body: unknown, auth: RouteContext['auth'] = owner): Promise<{ status: number; body: any }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  Object.assign(req, { headers: {}, url: path, method })
  const result = { status: 0, body: null as any }
  const res = {
    writeHead(status: number) { result.status = status; return res },
    end(chunk?: string) { if (chunk) result.body = JSON.parse(chunk) }, setHeader() {},
  }
  process.nextTick(() => {
    if (body !== undefined) (req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  await tryHandleAgents({ req, res, path, method, url: new URL(path, 'http://localhost'), auth } as unknown as RouteContext, sandbox)
  return result
}

function seedCodex(name: string, extra: Record<string, unknown> = {}): string {
  const home = codexHomeFor(name)
  seedAgentConfig(agentDir(name), name, join(sandbox, 'store'), { engine: 'codex', codexConfigDir: home, ...extra })
  return home
}

describe('codex-login routes', () => {
  it('are owner-only: the shared token is refused before any lookup', async () => {
    seedCodex('cx-token')
    const token = { kind: 'token' } as RouteContext['auth']
    for (const [p, m] of [['/api/agents/cx-token/codex-login', 'GET'], ['/api/agents/cx-token/codex-login/device', 'POST'], ['/api/agents/cx-token/codex-login/api-key', 'POST'], ['/api/agents/cx-token/codex-login', 'DELETE']]) {
      const r = await request(p, m, { apiKey: KEY }, token)
      expect(r.status).toBe(403)
      expect(JSON.stringify(r.body)).not.toContain(KEY)
    }
    expect(existsSync(join(sandbox, 'argv.json'))).toBe(false)
    expect(existsSync(join(sandbox, 'stdin.txt'))).toBe(false)
  })

  it('refuse a Claude agent, a shared seat, and an unknown agent', async () => {
    seedAgentConfig(agentDir('cl-agent'), 'cl-agent', join(sandbox, 'store'), { engine: 'claude' })
    expect((await request('/api/agents/cl-agent/codex-login', 'GET', undefined)).status).toBe(400)
    // a Claude agent whose files still name a Codex home is not a Codex agent either
    seedAgentConfig(agentDir('cl-home'), 'cl-home', join(sandbox, 'store'), { engine: 'claude', codexConfigDir: codexHomeFor('cl-home') })
    expect((await request('/api/agents/cl-home/codex-login', 'GET', undefined)).status).toBe(400)
    seedCodex('cx-shared', { codexIdentity: 'overrides' })
    const shared = await request('/api/agents/cx-shared/codex-login/device', 'POST', {})
    expect(shared.status).toBe(400)
    expect(shared.body.error).toMatch(/shared Codex home/)
    expect((await request('/api/agents/nobody/codex-login', 'GET', undefined)).status).toBe(404)
    expect((await request('/api/agents/cx-shared/codex-login', 'PUT', {})).status).toBe(405)
  })

  // CODEXLOGOUT1213
  it('DELETE signs a stopped agent out with codex logout, and refuses a running one', async () => {
    const home = seedCodex('cx-logout')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'auth.json'), '{"secret":"never-shown"}')
    vi.mocked(agentProcess.isAgentRunning).mockReturnValueOnce(true)
    const running = await request('/api/agents/cx-logout/codex-login', 'DELETE', undefined)
    expect(running.status).toBe(409)
    expect(running.body.error).toMatch(/Stop the agent first/)
    expect(existsSync(join(home, 'auth.json'))).toBe(true)
    expect(existsSync(join(sandbox, 'argv.json')) && readFileSync(join(sandbox, 'argv.json'), 'utf-8').includes('logout')).toBe(false)
    const r = await request('/api/agents/cx-logout/codex-login', 'DELETE', undefined)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, loggedIn: false })
    expect(JSON.parse(readFileSync(join(sandbox, 'argv.json'), 'utf-8'))).toEqual(['logout'])
    expect(existsSync(join(home, 'auth.json'))).toBe(false)
    expect((await request('/api/agents/cx-logout/codex-login', 'GET', undefined)).body).toEqual({ loggedIn: false, device: null, running: false })
    // a shared seat is not signed out from here either
    seedCodex('cx-shared-out', { codexIdentity: 'overrides' })
    expect((await request('/api/agents/cx-shared-out/codex-login', 'DELETE', undefined)).status).toBe(400)
  })

  it('GET shows signed in or not, never a value', async () => {
    const home = seedCodex('cx-status')
    expect((await request('/api/agents/cx-status/codex-login', 'GET', undefined)).body).toEqual({ loggedIn: false, device: null, running: false })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'auth.json'), '{"secret":"never-shown"}')
    const r = await request('/api/agents/cx-status/codex-login', 'GET', undefined)
    expect(r.body).toEqual({ loggedIn: true, device: null, running: false })
    // CODEXLOGOUT1213 (Samu 97176): a running agent is reported, so the page can say so before the click
    vi.mocked(agentProcess.isAgentRunning).mockReturnValueOnce(true)
    expect((await request('/api/agents/cx-status/codex-login', 'GET', undefined)).body).toEqual({ loggedIn: true, device: null, running: true })
  })

  it('device: starts in the agent\'s own home, hands the address and code over, and cancels', async () => {
    const home = seedCodex('cx-device')
    const r = await request('/api/agents/cx-device/codex-login/device', 'POST', undefined)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, device: { status: 'pending', url: 'https://auth.example.test/codex/device', code: 'ABCD-12345' } })
    expect(existsSync(home)).toBe(true)
    const del = await request('/api/agents/cx-device/codex-login/device', 'DELETE', undefined)
    expect(del.body).toEqual({ ok: true, cancelled: true })
    expect(logLines.join('\n')).not.toMatch(/ABCD-12345|auth\.example\.test/)
  })

  it('api-key: the typed key reaches codex on stdin only, and no answer, log line or file of ours keeps it', async () => {
    seedCodex('cx-key')
    logLines.length = 0
    const r = await request('/api/agents/cx-key/codex-login/api-key', 'POST', { apiKey: `  ${KEY}  ` })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, loggedIn: true })
    expect(readFileSync(join(sandbox, 'stdin.txt'), 'utf-8')).toBe(`${KEY}\n`)
    expect(JSON.parse(readFileSync(join(sandbox, 'argv.json'), 'utf-8'))).toEqual(['login', '--with-api-key'])
    const logs = logLines.join('\n')
    expect(logs).not.toContain(KEY)
    expect(logs).not.toContain('vault')
    expect(readFileSync(join(agentDir('cx-key'), 'agent-config.json'), 'utf-8')).not.toContain(KEY)
  })

  it('api-key: refuses an empty, a blank, a too long and a non-text key, and an unknown field, naming no key', async () => {
    seedCodex('cx-key2')
    for (const f of ['argv.json', 'stdin.txt']) rmSync(join(sandbox, f), { force: true })
    logLines.length = 0
    const long = 'sk-' + 'z'.repeat(1030)
    for (const body of [{}, { apiKey: '' }, { apiKey: '   ' }, { apiKey: long }, { apiKey: 42 }, { apiKey: KEY, vaultSecretId: 'x' }]) {
      const r = await request('/api/agents/cx-key2/codex-login/api-key', 'POST', body)
      expect(r.status).toBe(400)
      expect(JSON.stringify(r.body)).not.toContain(KEY)
      expect(JSON.stringify(r.body)).not.toContain(long)
    }
    expect(logLines.join('\n')).not.toContain(KEY)
    expect(existsSync(join(sandbox, 'argv.json'))).toBe(false)
  })

  it('api-key: a key of exactly the limit is taken', async () => {
    seedCodex('cx-key3')
    const edge = 'sk-' + 'q'.repeat(1021)
    const r = await request('/api/agents/cx-key3/codex-login/api-key', 'POST', { apiKey: edge })
    expect(r.status).toBe(200)
    expect(readFileSync(join(sandbox, 'stdin.txt'), 'utf-8')).toBe(`${edge}\n`)
  })
})
