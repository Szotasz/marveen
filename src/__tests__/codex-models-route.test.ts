import { afterAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

// CODEXMODELPICK1214: GET /api/codex/models, the list the agent forms offer. Owner-only; the agent's own Codex home first,
// else the dashboard's own (CODEX_HOME); no path from the request; only the listed models' four fields leave.
const sandbox = mkdtempSync(join(resolve('.'), '.codex-models-route-'))
mkdirSync(join(sandbox, 'store'))
mkdirSync(join(sandbox, '.git'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(), PROJECT_ROOT: sandbox, STORE_DIR: join(sandbox, 'store'),
}))
vi.mock('../db.js', async original => ({
  ...await original<typeof import('../db.js')>(), countDashboardUsers: () => 1,
}))

const installHome = join(sandbox, 'install-codex')
mkdirSync(installHome)
const savedCodexHome = process.env.CODEX_HOME
process.env.CODEX_HOME = installHome

const { tryHandleAgents } = await import('../web/routes/agents.js')
const { agentDir } = await import('../web/agent-config.js')
const { codexHomeFor } = await import('../web/agent-engine.js')
const { seedAgentConfig } = await import('./helpers/engine-boundary-seed.js')
afterAll(() => {
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = savedCodexHome
  rmSync(sandbox, { recursive: true, force: true })
})

const owner = { kind: 'session' } as RouteContext['auth']
async function get(path: string, auth: RouteContext['auth'] = owner): Promise<{ status: number; body: any }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  Object.assign(req, { headers: {}, url: path, method: 'GET' })
  const result = { status: 0, body: null as any }
  const res = {
    writeHead(status: number) { result.status = status; return res },
    end(chunk?: string) { if (chunk) result.body = JSON.parse(chunk) }, setHeader() {},
  }
  const handled = await tryHandleAgents({ req, res, path: path.split('?')[0], method: 'GET', url: new URL(path, 'http://localhost'), auth } as unknown as RouteContext, sandbox)
  expect(handled).toBe(true)
  return result
}

const entry = (slug: string) => ({
  slug, display_name: slug, visibility: 'list', default_reasoning_level: 'medium',
  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }], base_instructions: 'not for the page',
})
function writeCache(home: string, slugs: string[]): void {
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ fetched_at: '2026-12-14T16:49:00Z', models: slugs.map(entry) }))
}
writeFileSync(join(installHome, 'auth.json'), JSON.stringify({ tokens: { id_token: 'never-in-the-answer' }, email: 'owner@example.test' }))

describe('GET /api/codex/models', () => {
  it('a token caller (no owner session) is refused before anything is read', async () => {
    writeCache(installHome, ['install-model'])
    const r = await get('/api/codex/models', { kind: 'token' } as RouteContext['auth'])
    expect(r.status).toBe(403)
    expect(r.body.models).toBeUndefined()
  })

  it('the new agent form (no agent): the dashboard\'s own Codex home, the four fields, the source and fetched_at only', async () => {
    writeCache(installHome, ['install-model'])
    const r = await get('/api/codex/models')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      source: 'install', fetchedAt: '2026-12-14T16:49:00Z',
      models: [{ slug: 'install-model', name: 'install-model', defaultEffort: 'medium', efforts: ['low', 'medium'] }],
    })
    const text = JSON.stringify(r.body)
    for (const leak of ['never-in-the-answer', 'owner@', 'not for the page', installHome]) expect(text).not.toContain(leak)
  })

  it('the editor: the agent\'s own Codex home when it holds a cache', async () => {
    writeCache(installHome, ['install-model'])
    const home = codexHomeFor('kodi-own')
    seedAgentConfig(agentDir('kodi-own'), 'kodi-own', join(sandbox, 'store'), { engine: 'codex', codexConfigDir: home })
    writeCache(home, ['agent-model'])
    const r = await get('/api/codex/models?agent=kodi-own')
    expect(r.status).toBe(200)
    expect(r.body.source).toBe('agent')
    expect(r.body.models.map((m: { slug: string }) => m.slug)).toEqual(['agent-model'])
  })

  it('the editor: an agent home without a cache falls back to the dashboard\'s', async () => {
    writeCache(installHome, ['install-model'])
    seedAgentConfig(agentDir('kodi-empty'), 'kodi-empty', join(sandbox, 'store'), { engine: 'codex', codexConfigDir: codexHomeFor('kodi-empty') })
    const r = await get('/api/codex/models?agent=kodi-empty')
    expect(r.body.source).toBe('install')
  })

  it('a Claude agent has no Codex home: the dashboard\'s list', async () => {
    writeCache(installHome, ['install-model'])
    seedAgentConfig(agentDir('claude-one'), 'claude-one', join(sandbox, 'store'), { engine: 'claude' })
    expect((await get('/api/codex/models?agent=claude-one')).body.source).toBe('install')
  })

  it('no cache anywhere: an empty list, source none', async () => {
    rmSync(join(installHome, 'models_cache.json'), { force: true })
    expect((await get('/api/codex/models')).body).toEqual({ models: [], source: 'none', fetchedAt: null })
  })

  it('an unknown agent, a path-shaped name or a dot name is 404, never a path', async () => {
    for (const q of ['no-such-agent', '..', '.', '../store', '%2e%2e', 'a/b']) {
      const r = await get(`/api/codex/models?agent=${encodeURIComponent(q)}`)
      expect(r.status, q).toBe(404)
    }
  })

  it('only GET', async () => {
    const req = new EventEmitter() as unknown as RouteContext['req']
    Object.assign(req, { headers: {}, url: '/api/codex/models', method: 'POST' })
    let status = 0
    const res = { writeHead(s: number) { status = s; return res }, end() {}, setHeader() {} }
    await tryHandleAgents({ req, res, path: '/api/codex/models', method: 'POST', url: new URL('/api/codex/models', 'http://localhost'), auth: owner } as unknown as RouteContext, sandbox)
    expect(status).not.toBe(200)
  })
})
