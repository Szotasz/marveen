import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

const sandbox = mkdtempSync(join(resolve('.'), '.engine-api-'))
const runtime = vi.hoisted(() => ({ running: false }))
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => join(sandbox, 'test-home'),
}))
mkdirSync(join(sandbox, 'store'))
// Keep the relay's project walk inside this fixture, away from the host's .codex.
mkdirSync(join(sandbox, '.git'))
vi.mock('../config.js', async original => ({
  ...await original<typeof import('../config.js')>(), PROJECT_ROOT: sandbox, STORE_DIR: join(sandbox, 'store'),
}))
vi.mock('../web/mcp-inheritance.js', async original => ({
  ...await original<typeof import('../web/mcp-inheritance.js')>(),
  readInheritableMcpServerNames: () => new Set(['dashboard']),
}))
// No dashboard login in this sandbox: the shared token is the first-run owner of the create gate (T17).
vi.mock('../db.js', async original => ({
  ...await original<typeof import('../db.js')>(), countDashboardUsers: () => 0,
}))
vi.mock('../web/agent-process.js', async original => ({
  ...await original<typeof import('../web/agent-process.js')>(),
  isAgentRunning: vi.fn(() => false), agentHasChannel: () => false,
}))
vi.mock('../web/agent-scaffold.js', async original => ({
  ...await original<typeof import('../web/agent-scaffold.js')>(),
  generateClaudeMd: async () => '# T generated\n',
  generateSoulMd: async () => '# soul\n',
}))
// Exercise both model gates without probing the host's Claude CLI.
vi.mock('../web/claude-cli-version.js', async original => ({
  ...await original<typeof import('../web/claude-cli-version.js')>(),
  measureClaudeCliVersion: async () => ({ version: null, measuredAt: 0, error: 'not probed in tests', source: 'probe' as const }),
}))
const { tryHandleAgents, listAgentSummaries } = await import('../web/routes/agents.js')
const { isAgentRunning } = await import('../web/agent-process.js')
const { agentDir, readAgentEngineConfig } = await import('../web/agent-config.js')
const { CODEX_WEB_SEARCH_MACOS_ONLY, CODEX_WEB_SEARCH_MIN } = await import('../web/codex-cli.js')
const { scaffoldAgentDir } = await import('../web/agent-scaffold.js')
const { codexLaunchFilePath } = await import('../web/agent-engine.js')
const { engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
const { seedAgentConfig, seedEngineBoundary } = await import('./helpers/engine-boundary-seed.js')
afterAll(() => rmSync(sandbox, { recursive: true, force: true }))

async function request(path: string, method: string, body: unknown, auth: RouteContext['auth'] = { kind: 'session' } as RouteContext['auth']): Promise<{ status: number; body: any }> {
  const req = new EventEmitter() as unknown as RouteContext['req']
  Object.assign(req, { headers: {}, url: path })
  const result = { status: 0, body: null as any }
  const res = {
    writeHead(status: number) { result.status = status; return res },
    end(chunk?: string) { if (chunk) result.body = JSON.parse(chunk) }, setHeader() {},
  }
  process.nextTick(() => {
    ;(req as unknown as EventEmitter).emit('data', Buffer.from(JSON.stringify(body)))
    ;(req as unknown as EventEmitter).emit('end')
  })
  await tryHandleAgents({ req, res, path, method, url: new URL(path, 'http://localhost'), auth } as unknown as RouteContext, sandbox)
  return result
}

it('T13 rejects inherited non-stdio MCP before creating an agent or CODEX_HOME', async () => {
  const rootMcp = join(sandbox, '.mcp.json')
  const before = existsSync(rootMcp) ? readFileSync(rootMcp) : undefined
  const home = join(sandbox, 'create-preflight-home')
  try {
    writeFileSync(rootMcp, JSON.stringify({ mcpServers: { dashboard: { url: 'http://127.0.0.1:9/mcp' } } }))
    // Explicit full-access: under the relay default an inherited server other than the dashboard is dropped, not rendered.
    const response = await request('/api/agents', 'POST', { name: 'pilot', description: 'x', engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' })
    expect(response.status).toBe(400)
    expect(response.body.error).toContain('stdio')
    expect(existsSync(agentDir('pilot'))).toBe(false)
    expect(existsSync(home)).toBe(false)
  } finally {
    if (before === undefined) rmSync(rootMcp, { force: true })
    else writeFileSync(rootMcp, before)
  }
})

describe('engine API and scaffold wiring', () => {
  it('rejects invalid engines and channel bindings on creation before probing Claude', async () => {
    // CODEXUI1213: { engine: 'codex' } alone is no longer a refusal: the server gives the home (its own test below).
    for (const config of [{ engine: 'gpt' }, { engine: 'codex', codexConfigDir: 'relative/home' }, { engine: 'codex', codexConfigDir: join(sandbox, 'home'), slack: 'bound' }]) {
      const response = await request('/api/agents', 'POST', { name: 'pilot', description: 'Disposable pilot', ...config })
      expect(response.status).toBe(400)
      expect(existsSync(agentDir('pilot'))).toBe(false)
    }
  })
  it('accepts and persists Codex through PUT, scaffolds config and copies instructions', async () => {
    const dir = agentDir('pilot')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'CLAUDE.md'), '# Disposable pilot\n')
    writeFileSync(join(sandbox, '.mcp.json'), JSON.stringify({ mcpServers: { dashboard: { command: 'node', args: ['dashboard.mjs'] } } }))
    const home = join(sandbox, 'codex-home')
    const response = await request('/api/agents/pilot', 'PUT', { engine: 'codex', codexConfigDir: home })
    expect(response.status).toBe(200)
    expect(readAgentEngineConfig('pilot')).toEqual({ engine: 'codex', codexConfigDir: home, codexIdentity: 'seat', codexSandbox: 'relay' })
    // relay is the default and is not persisted; the inherited non-dashboard server is not rendered.
    expect(JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf-8'))).not.toHaveProperty('codexSandbox')
    const toml = readFileSync(join(home, 'config.toml'), 'utf-8')
    expect(toml).toContain('sandbox_mode = "workspace-write"')
    expect(toml).not.toContain('danger-full-access')
    expect(toml).not.toContain('[mcp_servers."dashboard"]')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toBe('# Disposable pilot\n')
  })
  it('rejects channel assignment on an existing Codex agent', async () => {
    // TELEGRAMCODEX: its own Telegram bot needs an explicit allowFrom; every other provider stays refused.
    const telegram = await request('/api/agents/pilot/channels/telegram', 'POST', {})
    expect([telegram.status, telegram.body.error]).toEqual([400, "a Codex agent's Telegram channel needs allowFrom (the user ids that may write to it)"])
    const response = await request('/api/agents/pilot/channels/slack', 'POST', {})
    expect(response.status).toBe(400)
    expect(response.body.error).toContain('channel bindings')
  })
  it('rejects a binding stored under a provider other than the install default', async () => {
    const dir = agentDir('bound-pilot')
    const channelDir = join(dir, '.claude', 'channels', 'teams')
    mkdirSync(channelDir, { recursive: true })
    writeFileSync(join(channelDir, '.env'), 'TEAMS_BOT_APP_ID=fixture\n')
    const response = await request('/api/agents/bound-pilot', 'PUT', { engine: 'codex', codexConfigDir: join(sandbox, 'bound-home') })
    expect(response.status).toBe(400)
    expect(response.body.error).toContain('channel bindings')
    expect(existsSync(join(dir, 'agent-config.json'))).toBe(false)
  })
  it('rejects invalid updates before writing instructions', async () => {
    const response = await request('/api/agents/pilot', 'PUT', { engine: 'gpt', claudeMd: 'overwrite' })
    expect(response.status).toBe(400)
    expect(readFileSync(join(agentDir('pilot'), 'CLAUDE.md'), 'utf-8')).toBe('# Disposable pilot\n')
  })
  it('keeps an imported engine visible while its machine-specific home needs configuration', () => {
    const dir = agentDir('imported-pilot')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'agent-config.json'), '{}')
    // CODEXCONFHATAR1212: an import writes the engine into the store record (agent-engine-boundary.ts), not the file.
    seedEngineBoundary(join(sandbox, 'store'), 'imported-pilot', { engine: 'codex' })
    expect(readAgentEngineConfig('imported-pilot')).toEqual({ engine: 'codex', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'relay' })
  })
  it('leaves the scaffold unchanged for agents without engine configuration', () => {
    scaffoldAgentDir('legacy')
    expect(readAgentEngineConfig('legacy').engine).toBe('claude')
    expect(existsSync(join(agentDir('legacy'), '.claude', 'skills'))).toBe(true)
    expect(existsSync(join(agentDir('legacy'), 'AGENTS.md'))).toBe(false)
  })
})

it('T5 refuses invalid MCP before persisting any PUT fields or creating CODEX_HOME', async () => {
  const dir = agentDir('agent-a')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'agent-config.json')
  // The owner's full-access opt-in is what makes the non-stdio server a refusal; under relay it would be dropped.
  // CODEXCONFHATAR1212: the opt-in travels in the owner PUT; a value in the agent's own file no longer counts.
  const before = '{ "engine": "claude", "memoryIsolation": false }\n'
  writeFileSync(configPath, before)
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { dashboard: { url: 'http://127.0.0.1:9/mcp' } } }))
  const home = join(sandbox, 'preflight-home')
  const response = await request('/api/agents/agent-a', 'PUT', { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access', memoryIsolation: true })
  expect(response.status).toBe(400)
  expect(response.body.error).toContain('stdio')
  expect(readFileSync(configPath, 'utf-8')).toBe(before)
  expect(existsSync(home)).toBe(false)
})

it('T10 lists both agents when one has an unknown engine', () => {
  for (const [name, config] of [['agent-a', '{"engine":"gpt"}'], ['agent-b', '{}']]) {
    const dir = agentDir(name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'agent-config.json'), config)
  }
  expect(() => listAgentSummaries()).not.toThrow()
  const summaries = listAgentSummaries()
  expect(summaries.map(agent => agent.name)).toEqual(expect.arrayContaining(['agent-a', 'agent-b']))
  expect(summaries.find(agent => agent.name === 'agent-a')?.engine).toBe('claude')
})

it('T14 preflights inherited MCP when the existing agent has no MCP file', async () => {
  const dir = agentDir('agent-b')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'agent-config.json')
  // The owner's full-access opt-in (in the PUT below) is what makes the non-stdio server a refusal.
  writeFileSync(configPath, '{ "engine": "claude", "memoryIsolation": false }\n')
  scaffoldAgentDir('agent-b')
  rmSync(join(dir, '.mcp.json'))
  const before = readFileSync(configPath)
  const rootMcp = join(sandbox, '.mcp.json')
  const rootBefore = existsSync(rootMcp) ? readFileSync(rootMcp) : undefined
  const home = join(sandbox, 'missing-mcp-preflight-home')
  try {
    writeFileSync(rootMcp, JSON.stringify({ mcpServers: { dashboard: { url: 'http://127.0.0.1:9/mcp' } } }))
    const response = await request('/api/agents/agent-b', 'PUT', { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' })
    expect(response.status).toBe(400)
    expect(response.body.error).toContain('stdio')
    expect(readFileSync(configPath)).toEqual(before)
    expect(existsSync(home)).toBe(false)
  } finally {
    if (rootBefore === undefined) rmSync(rootMcp, { force: true })
    else writeFileSync(rootMcp, rootBefore)
  }
})

it('T15 refuses remote hosts for Codex while allowing clearing and Claude remote hosts', async () => {
  const dir = agentDir('agent-a')
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'agent-config.json')
  seedAgentConfig(dir, 'agent-a', join(sandbox, 'store'), { engine: 'codex', codexConfigDir: join(sandbox, 'remote-codex-home') })
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }))
  scaffoldAgentDir('agent-a')
  const before = readFileSync(configPath)
  const response = await request('/api/agents/agent-a/remote', 'PUT', { host: 'h1', workdir: '/w' })
  expect(response.status).toBe(400)
  expect(response.body.error).toBe('Codex pilot agents must run locally as the dashboard user')
  expect(readFileSync(configPath)).toEqual(before)
  expect((await request('/api/agents/agent-a/remote', 'PUT', { host: '', workdir: '' })).status).toBe(200)

  const claudeDir = agentDir('agent-b')
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(join(claudeDir, 'agent-config.json'), '{ "engine": "claude" }\n')
  scaffoldAgentDir('agent-b')
  const claudeResponse = await request('/api/agents/agent-b/remote', 'PUT', { host: 'h1', workdir: '/w' })
  expect(claudeResponse.status).toBe(200)
})

it.each([
  { name: 'agent-a', config: { engine: 'claude', runAsUser: 'svc-user' } },
  { name: 'agent-b', config: { engine: 'claude', remoteHost: 'h1' } },
])('T16 refuses switching $name with existing execution settings to Codex before writing', async ({ name, config }) => {
  const dir = agentDir(name)
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, 'agent-config.json')
  writeFileSync(configPath, JSON.stringify(config))
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }))
  const before = readFileSync(configPath)
  const home = join(sandbox, 't16-codex-home')
  rmSync(home, { recursive: true, force: true })
  const response = await request(`/api/agents/${name}`, 'PUT', { engine: 'codex', codexConfigDir: home })
  expect.soft(response.status).toBe(400)
  expect.soft(response.body.error).toBe('Codex pilot agents must run locally as the dashboard user')
  expect.soft(readFileSync(configPath)).toEqual(before)
  expect.soft(existsSync(home)).toBe(false)
})

it('T17 a Codex agent with codexSandbox full-access is created by the owner only; the relay default is not gated', async () => {
  const home = join(sandbox, 't17-codex-home')
  rmSync(home, { recursive: true, force: true })
  const token = { kind: 'token' } as RouteContext['auth']
  // The token passes the first-run create gate (no dashboard login in this sandbox), but not the full-access opt-in.
  const refused = await request('/api/agents', 'POST', { name: 't17-full', description: 'x', engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' }, token)
  expect(refused.status).toBe(403)
  expect(refused.body.code).toBe('owner_session_required')
  expect(refused.body.fields).toEqual(['codexSandbox'])
  expect(refused.body.error).toContain('removes the Codex sandbox')
  expect(refused.body.error).toContain('never asks for approval')
  expect(existsSync(agentDir('t17-full'))).toBe(false)
  expect(existsSync(home)).toBe(false)
  // Control: the same token without the opt-in reaches the next refusal (the empty name), so the gate above is the
  // full-access check and not the create gate.
  const relayDefault = await request('/api/agents', 'POST', { name: '', description: 'x', engine: 'codex', codexConfigDir: home }, token)
  expect(relayDefault.status).toBe(400)
  expect(relayDefault.body.fields).toBeUndefined()
  // The owner session passes the full-access check and reaches the same next refusal.
  const owner = await request('/api/agents', 'POST', { name: '', description: 'x', engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' })
  expect(owner.status).toBe(400)
  expect(owner.body.fields).toBeUndefined()
  expect(existsSync(home)).toBe(false)
})

it('T17b CODEXOPEN1214: a Codex create without codexSandbox is full-access with the owner session, relay with the token, and both are stored explicitly', async () => {
  const { readEngineBoundaryStore, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
  const stored = (name: string) => {
    const store = readEngineBoundaryStore(engineBoundaryPath(join(sandbox, 'store')))
    if (!store.ok) throw new Error('store unreadable')
    return store.agents[name]
  }
  const names = ['t17b-owner', 't17b-token', 't17b-explicit']
  try {
    const owner = await request('/api/agents', 'POST', { name: 't17b-owner', description: 'x', engine: 'codex' })
    expect(owner.status).toBeLessThan(300)
    expect(readAgentEngineConfig('t17b-owner').codexSandbox).toBe('full-access')
    expect(stored('t17b-owner').codexSandbox).toBe('full-access')
    // the owner's own create needs no confirmation afterwards
    expect(stored('t17b-owner').pending).toBeUndefined()
    expect(JSON.parse(readFileSync(join(agentDir('t17b-owner'), 'agent-config.json'), 'utf-8')).codexSandbox).toBe('full-access')
    // the token (first-run owner of the create gate here) keeps the relay default: no full-access without the session
    const token = await request('/api/agents', 'POST', { name: 't17b-token', description: 'x', engine: 'codex' }, { kind: 'token' } as RouteContext['auth'])
    expect(token.status).toBeLessThan(300)
    expect(readAgentEngineConfig('t17b-token').codexSandbox).toBe('relay')
    expect(stored('t17b-token').codexSandbox).toBe('relay')
    // the owner can still ask for relay
    const explicit = await request('/api/agents', 'POST', { name: 't17b-explicit', description: 'x', engine: 'codex', codexSandbox: 'relay' })
    expect(explicit.status).toBeLessThan(300)
    expect(readAgentEngineConfig('t17b-explicit').codexSandbox).toBe('relay')
    // an existing relay agent keeps relay on a PUT that does not name the sandbox
    const put = await request('/api/agents/t17b-explicit', 'PUT', { displayName: 'T17b Y' })
    expect(put.status).toBe(200)
    expect(readAgentEngineConfig('t17b-explicit').codexSandbox).toBe('relay')
    expect(stored('t17b-explicit').codexSandbox).toBe('relay')
  } finally {
    for (const name of names) rmSync(agentDir(name), { recursive: true, force: true })
  }
})

it('T17c a create naming codexBinary needs the owner session; the owner value goes to the record only', async () => {
  const { readEngineBoundaryStore, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
  const bin = '/opt/canary/bin/codex'
  try {
    // The token passes the first-run create gate here, but may not name an executable.
    const refused = await request('/api/agents', 'POST', { name: 't17c-token', description: 'x', engine: 'codex', codexBinary: bin }, { kind: 'token' } as RouteContext['auth'])
    expect(refused.status).toBe(403)
    expect(refused.body.code).toBe('owner_session_required')
    expect(refused.body.fields).toEqual(['codexBinary'])
    expect(existsSync(agentDir('t17c-token'))).toBe(false)
    const owner = await request('/api/agents', 'POST', { name: 't17c-owner', description: 'x', engine: 'codex', codexBinary: bin })
    expect(owner.status).toBeLessThan(300)
    expect(readAgentEngineConfig('t17c-owner').codexBinary).toBe(bin)
    const store = readEngineBoundaryStore(engineBoundaryPath(join(sandbox, 'store')))
    if (!store.ok) throw new Error('store unreadable')
    expect(store.agents['t17c-owner'].codexBinary).toBe(bin)
    expect(JSON.parse(readFileSync(join(agentDir('t17c-owner'), 'agent-config.json'), 'utf-8'))).not.toHaveProperty('codexBinary')
  } finally {
    for (const name of ['t17c-token', 't17c-owner']) rmSync(agentDir(name), { recursive: true, force: true })
  }
})

it('T17d a create naming a codexBinary inside the new agent\'s workspace is refused before anything is written', async () => {
  const { readEngineBoundaryStore, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
  try {
    const response = await request('/api/agents', 'POST', { name: 't17d-ws', description: 'x', engine: 'codex', codexBinary: join(agentDir('t17d-ws'), 'codex') })
    expect(response.status).toBe(400)
    expect(String(response.body.error)).toMatch(/must not be inside/)
    expect(existsSync(agentDir('t17d-ws'))).toBe(false)
    const store = readEngineBoundaryStore(engineBoundaryPath(join(sandbox, 'store')))
    if (!store.ok) throw new Error('store unreadable')
    expect(store.agents).not.toHaveProperty('t17d-ws')
  } finally {
    rmSync(agentDir('t17d-ws'), { recursive: true, force: true })
  }
})

it('T17e a create naming a codexBinary inside the codexConfigDir it gives is refused before anything is written', async () => {
  const { readEngineBoundaryStore, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
  const home = join(sandbox, 't17e-home')
  try {
    const response = await request('/api/agents', 'POST', { name: 't17e-home', description: 'x', engine: 'codex', codexConfigDir: home, codexBinary: join(home, 'bin', 'codex') })
    expect(response.status).toBe(400)
    expect(String(response.body.error)).toMatch(/must not be inside/)
    expect(existsSync(agentDir('t17e-home'))).toBe(false)
    const store = readEngineBoundaryStore(engineBoundaryPath(join(sandbox, 'store')))
    if (!store.ok) throw new Error('store unreadable')
    expect(store.agents).not.toHaveProperty('t17e-home')
  } finally {
    rmSync(agentDir('t17e-home'), { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

it('T17f a create naming a symlink into the new agent\'s workspace-to-be is refused before anything is written', async () => {
  const { readEngineBoundaryStore, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
  const link = join(sandbox, 't17f-link')
  symlinkSync(join(agentDir('t17f-ws'), 'codex'), link)
  try {
    const response = await request('/api/agents', 'POST', { name: 't17f-ws', description: 'x', engine: 'codex', codexBinary: link })
    expect(response.status).toBe(400)
    expect(String(response.body.error)).toMatch(/must not be inside/)
    expect(existsSync(agentDir('t17f-ws'))).toBe(false)
    const store = readEngineBoundaryStore(engineBoundaryPath(join(sandbox, 'store')))
    if (!store.ok) throw new Error('store unreadable')
    expect(store.agents).not.toHaveProperty('t17f-ws')
  } finally {
    rmSync(link, { force: true })
    rmSync(agentDir('t17f-ws'), { recursive: true, force: true })
  }
})

it('T18 creates a Codex agent with persisted engine config and synchronized instructions', async () => {
  const dir = agentDir('t18-codex')
  const home = join(sandbox, 't18-codex-home')
  try {
    const response = await request('/api/agents', 'POST', { name: 't18-codex', description: 'x', engine: 'codex', codexConfigDir: home })
    expect(response.status).toBeGreaterThanOrEqual(200)
    expect(response.status).toBeLessThan(300)
    const configPath = join(dir, 'agent-config.json')
    expect(existsSync(configPath)).toBe(true)
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    expect(config.engine).toBe('codex')
    expect.soft(config.model).toEqual(expect.stringMatching(/\S/))
    expect.soft(config.securityProfile).toEqual(expect.stringMatching(/\S/))
    expect(readAgentEngineConfig('t18-codex').engine).toBe('codex')
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true)
    const claudeMd = readFileSync(join(dir, 'CLAUDE.md'), 'utf-8')
    expect(claudeMd).toBe('# T generated\n')
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf-8')).toBe(claudeMd)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

it('T19 creates a plain Claude agent without engine config or Codex instructions', async () => {
  const dir = agentDir('t19-claude')
  try {
    const response = await request('/api/agents', 'POST', { name: 't19-claude', description: 'x' })
    expect(response.status).toBeGreaterThanOrEqual(200)
    expect(response.status).toBeLessThan(300)
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true)
    const configPath = join(dir, 'agent-config.json')
    expect(existsSync(configPath)).toBe(true)
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    expect(Object.prototype.hasOwnProperty.call(config, 'engine')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(config, 'codexConfigDir')).toBe(false)
    expect(readAgentEngineConfig('t19-claude').engine).toBe('claude')
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('T20 preserves the display name alongside the engine config when creating a Codex agent', async () => {
  const displayName = 'T20 Codex Display'
  const dir = agentDir('t20-codex-display')
  const home = join(sandbox, 't20-codex-home')
  try {
    // The route sanitizes this name to t20-codex-display and stores the original as displayName.
    const response = await request('/api/agents', 'POST', { name: displayName, description: 'x', engine: 'codex', codexConfigDir: home })
    expect(response.status).toBeGreaterThanOrEqual(200)
    expect(response.status).toBeLessThan(300)
    const config = JSON.parse(readFileSync(join(dir, 'agent-config.json'), 'utf-8'))
    expect(config.displayName).toBe(displayName)
    expect(config.engine).toBe('codex')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})

// CODEXCONFHATAR1212: the owner routes write the engine boundary into the store; the agent's own file never decides it.
describe('engine boundary store through the owner routes', () => {
  const storeDir = join(sandbox, 'store')
  const record = async (name: string) => {
    const { readEngineBoundaryStore, engineBoundaryPath } = await import('../web/agent-engine-boundary.js')
    const store = readEngineBoundaryStore(engineBoundaryPath(storeDir))
    if (!store.ok) throw new Error('store unreadable')
    return store.agents[name]
  }
  const codexAgent = (name: string) => {
    const dir = agentDir(name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {} }))
    return dir
  }

  it('the scaffold renders the store home, not a broken boundary in the agent file', async () => {
    const dir = codexAgent('scaffold-store')
    const home = join(sandbox, 'scaffold-store-home')
    seedAgentConfig(dir, 'scaffold-store', storeDir, { engine: 'codex', codexConfigDir: home })
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ engine: 'codex', codexSandbox: 'banana' }))
    expect(() => scaffoldAgentDir('scaffold-store')).not.toThrow()
    expect(readFileSync(join(home, 'config.toml'), 'utf-8')).toContain('sandbox_mode = "workspace-write"')
  })

  it('a pending record renders no Codex home at scaffold', () => {
    const dir = codexAgent('scaffold-pending')
    const home = join(sandbox, 'scaffold-pending-home')
    seedAgentConfig(dir, 'scaffold-pending', storeDir, { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' })
    seedEngineBoundary(storeDir, 'scaffold-pending', { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' }, { pending: ['codexSandbox'] })
    scaffoldAgentDir('scaffold-pending')
    expect(existsSync(join(home, 'config.toml'))).toBe(false)
  })

  it('PUT writes the record; only a PUT that sets the pending field clears it', async () => {
    const dir = codexAgent('c4-agent')
    const home = join(sandbox, 'c4-home')
    seedAgentConfig(dir, 'c4-agent', storeDir, { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' })
    seedEngineBoundary(storeDir, 'c4-agent', { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' }, { origin: 'migration', pending: ['codexSandbox'] })
    expect((await request('/api/agents/c4-agent', 'PUT', { codexIdentity: 'seat' })).status).toBe(200)
    expect((await record('c4-agent'))?.pending).toEqual(['codexSandbox'])
    expect((await request('/api/agents/c4-agent', 'PUT', { memoryIsolation: true })).status).toBe(200)
    expect((await record('c4-agent'))?.pending).toEqual(['codexSandbox'])
    expect((await request('/api/agents/c4-agent', 'PUT', { codexSandbox: 'full-access' })).status).toBe(200)
    expect(await record('c4-agent')).toEqual({ engine: 'codex', codexConfigDir: home, codexIdentity: 'seat', codexSandbox: 'full-access', origin: 'api' })
    expect(readAgentEngineConfig('c4-agent').pending).toBeUndefined()
  })

  it('confirming only the sandbox keeps the record\'s origin, so the review still lists the carried values', async () => {
    const dir = codexAgent('origin-kept')
    const home = join(sandbox, 'origin-kept-home')
    seedAgentConfig(dir, 'origin-kept', storeDir, { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' })
    seedEngineBoundary(storeDir, 'origin-kept', { engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' }, { origin: 'migration', pending: ['codexSandbox'] })
    expect((await request('/api/agents/origin-kept', 'PUT', { codexSandbox: 'full-access' })).status).toBe(200)
    expect(await record('origin-kept')).toEqual({ engine: 'codex', codexConfigDir: home, codexIdentity: 'seat', codexSandbox: 'full-access', origin: 'migration' })
    const review = await request('/api/engine-boundary/review', 'GET', {})
    expect(review.body.carried.map((r: { name: string }) => r.name)).toContain('origin-kept')
    // A PUT that sets a carried value (here the home) makes the record the owner's.
    expect((await request('/api/agents/origin-kept', 'PUT', { codexConfigDir: home })).status).toBe(200)
    expect((await record('origin-kept'))?.origin).toBe('api')
  })

  it('a record waiting on both engine and sandbox: one claude confirmation leaves nothing waiting (Samu 96096)', async () => {
    const dir = codexAgent('both-pending')
    writeFileSync(join(dir, 'agent-config.json'), '{}')
    seedEngineBoundary(storeDir, 'both-pending', { engine: 'claude' }, { origin: 'import', pending: ['engine', 'codexSandbox'] })
    expect(readAgentEngineConfig('both-pending').pending).toEqual(['engine', 'codexSandbox'])
    expect((await request('/api/agents/both-pending', 'PUT', { engine: 'claude' })).status).toBe(200)
    expect(await record('both-pending')).toEqual({ engine: 'claude', origin: 'api' })
    expect(readAgentEngineConfig('both-pending')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
  })

  it('a pending engine is cleared by a PUT that sets the engine, not by another engine field', async () => {
    const dir = codexAgent('c4-engine')
    writeFileSync(join(dir, 'agent-config.json'), '{}')
    seedEngineBoundary(storeDir, 'c4-engine', { engine: 'claude' }, { origin: 'migration', pending: ['engine'] })
    expect((await request('/api/agents/c4-engine', 'PUT', { codexConfigDir: '' })).status).toBe(200)
    expect((await record('c4-engine'))?.pending).toEqual(['engine'])
    expect((await request('/api/agents/c4-engine', 'PUT', { engine: 'claude' })).status).toBe(200)
    expect(await record('c4-engine')).toEqual({ engine: 'claude', origin: 'api' })
  })

  it('with no record, no Codex value of the file comes over: the engine waits as claude (Dani B1)', async () => {
    const dir = codexAgent('no-record-full')
    const home = join(sandbox, 'no-record-full-home')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: home, codexIdentity: 'overrides', codexSandbox: 'full-access' }))
    expect(readAgentEngineConfig('no-record-full')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access', pending: ['engine'] })
    const dirRelay = codexAgent('no-record-relay')
    writeFileSync(join(dirRelay, 'agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: join(sandbox, 'nr-relay-home'), codexSandbox: 'relay' }))
    expect(readAgentEngineConfig('no-record-relay')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access', pending: ['engine'] })
    expect(listAgentSummaries().find(a => a.name === 'no-record-relay')).toMatchObject({ engine: 'claude', pending: ['engine'] })
  })

  it('with no record, a claude file beside a Codex trace waits for the engine; without the trace it is plain claude (Dani B5)', async () => {
    const plain = { engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' }
    const traced = codexAgent('no-record-traced')
    writeFileSync(join(traced, 'agent-config.json'), JSON.stringify({ engine: 'claude' }))
    writeFileSync(join(traced, '.codex-overrides'), '')
    expect(readAgentEngineConfig('no-record-traced')).toEqual({ ...plain, pending: ['engine'] })
    const clean = codexAgent('no-record-clean')
    writeFileSync(join(clean, 'agent-config.json'), JSON.stringify({ engine: 'claude' }))
    expect(readAgentEngineConfig('no-record-clean')).toEqual(plain)
  })

  it('with no record, a bare codex PUT builds on the defaults, never on the file\'s values (Dani B2)', async () => {
    const dir = codexAgent('no-record-bare')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: join(sandbox, 'no-record-bare-file-home'), codexIdentity: 'overrides', codexSandbox: 'full-access' }))
    // No home in the PUT and none taken from the file: refused, nothing written.
    expect((await request('/api/agents/no-record-bare', 'PUT', { engine: 'codex' })).status).toBe(400)
    expect(await record('no-record-bare')).toBeUndefined()
    // The owner names the home only: the identity and the sandbox are the defaults, not the file's overrides and full-access.
    const ownerHome = join(sandbox, 'no-record-bare-owner-home')
    expect((await request('/api/agents/no-record-bare', 'PUT', { engine: 'codex', codexConfigDir: ownerHome })).status).toBe(200)
    expect(await record('no-record-bare')).toEqual({ engine: 'codex', codexConfigDir: ownerHome, codexIdentity: 'seat', codexSandbox: 'relay', origin: 'api' })
  })

  it('with no record, the owner\'s confirmation sets claude and the agent is a plain claude agent', async () => {
    const dir = codexAgent('no-record-confirm')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: join(sandbox, 'nrc-home'), codexSandbox: 'relay' }))
    expect((await request('/api/agents/no-record-confirm', 'PUT', { engine: 'claude' })).status).toBe(200)
    expect(readAgentEngineConfig('no-record-confirm')).toEqual({ engine: 'claude', codexConfigDir: null, codexIdentity: 'seat', codexSandbox: 'full-access' })
  })

  it('PUT takes the current boundary from the store: the file cannot smuggle full-access into another field change', async () => {
    const dir = codexAgent('put-smuggle')
    const home = join(sandbox, 'put-smuggle-home')
    seedAgentConfig(dir, 'put-smuggle', storeDir, { engine: 'codex', codexConfigDir: home })
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ engine: 'codex', codexConfigDir: home, codexSandbox: 'full-access' }))
    expect((await request('/api/agents/put-smuggle', 'PUT', { codexIdentity: 'seat' })).status).toBe(200)
    expect((await record('put-smuggle'))?.codexSandbox).toBe('relay')
    expect(readAgentEngineConfig('put-smuggle').codexSandbox).toBe('relay')
  })

  it('a switch to Codex takes the sandbox from the PUT and the default, never from the agent file', async () => {
    const dir = codexAgent('switch-smuggle')
    writeFileSync(join(dir, 'agent-config.json'), JSON.stringify({ engine: 'claude', codexSandbox: 'full-access' }))
    seedEngineBoundary(storeDir, 'switch-smuggle', { engine: 'claude' })
    const home = join(sandbox, 'switch-smuggle-home')
    expect((await request('/api/agents/switch-smuggle', 'PUT', { engine: 'codex', codexConfigDir: home })).status).toBe(200)
    expect(await record('switch-smuggle')).toEqual({ engine: 'codex', codexConfigDir: home, codexIdentity: 'seat', codexSandbox: 'relay', origin: 'api' })
  })

  it('the review lists pending and carried-over records, for the owner only', async () => {
    seedEngineBoundary(storeDir, 'review-carried', { engine: 'codex', codexConfigDir: join(sandbox, 'rc-home'), codexSandbox: 'relay' }, { origin: 'migration' })
    seedEngineBoundary(storeDir, 'review-pending', { engine: 'codex', codexConfigDir: join(sandbox, 'rp-home'), codexSandbox: 'full-access' }, { origin: 'migration', pending: ['codexSandbox'] })
    const refused = await request('/api/engine-boundary/review', 'GET', {}, { kind: 'token' } as RouteContext['auth'])
    expect(refused.status).toBe(403)
    const review = await request('/api/engine-boundary/review', 'GET', {})
    expect(review.status).toBe(200)
    expect(review.body.pending).toContainEqual({ name: 'review-pending', fields: ['codexSandbox'], engine: 'codex', codexSandbox: 'full-access' })
    expect(review.body.carried.map((r: { name: string }) => r.name)).toEqual(expect.arrayContaining(['review-carried', 'review-pending']))
    expect(review.body.pending.map((r: { name: string }) => r.name)).not.toContain('review-carried')
  })

  it('the summary carries the pending mark for the banner', async () => {
    const dir = codexAgent('summary-pending')
    writeFileSync(join(dir, 'agent-config.json'), '{}')
    seedEngineBoundary(storeDir, 'summary-pending', { engine: 'claude' }, { origin: 'migration', pending: ['engine'] })
    expect(listAgentSummaries().find(a => a.name === 'summary-pending')).toMatchObject({ engine: 'claude', pending: ['engine'] })
  })

  it('DELETE removes the record, so a new agent of the same name starts from nothing', async () => {
    const dir = codexAgent('deleted-codex')
    seedAgentConfig(dir, 'deleted-codex', storeDir, { engine: 'codex', codexConfigDir: join(sandbox, 'deleted-home') })
    const launchFile = codexLaunchFilePath('deleted-codex')
    mkdirSync(join(launchFile, '..'), { recursive: true })
    writeFileSync(launchFile, 'x')
    expect(await record('deleted-codex')).toBeDefined()
    expect((await request('/api/agents/deleted-codex', 'DELETE', {})).status).toBe(200)
    expect(await record('deleted-codex')).toBeUndefined()
    expect(existsSync(launchFile)).toBe(false)
  })
})

// CODEXUI1213: the form's Codex create (no path: the server gives the home), the model and the effort as owner values
// in the boundary store, and their PUT, which needs no stop.
describe('Codex create from the form, model and effort', () => {
  const store = () => JSON.parse(readFileSync(join(sandbox, 'store', 'agent-engine-boundary.json'), 'utf-8')).agents

  it('a Codex create without a path gets store/codex-homes/<id> by the sanitized id', async () => {
    // CODEXOPEN1214: the form runs with the owner session, so a new Codex agent is open (full-access) by default.
    const response = await request('/api/agents', 'POST', { name: 'Codex Form', description: 'Disposable pilot', engine: 'codex' })
    expect(response.status).toBe(200)
    expect(readAgentEngineConfig('codex-form')).toEqual({ engine: 'codex', codexConfigDir: join(sandbox, 'store', 'codex-homes', 'codex-form'), codexIdentity: 'seat', codexSandbox: 'full-access' })
    expect(store()['codex-form']).toMatchObject({ engine: 'codex', codexConfigDir: join(sandbox, 'store', 'codex-homes', 'codex-form'), codexSandbox: 'full-access', origin: 'api' })
  })

  it('an API caller\'s own codexConfigDir still applies', async () => {
    const home = join(sandbox, 'api-given-home')
    const response = await request('/api/agents', 'POST', { name: 'codex-api', description: 'Disposable pilot', engine: 'codex', codexConfigDir: home })
    expect(response.status).toBe(200)
    expect(readAgentEngineConfig('codex-api').codexConfigDir).toBe(home)
  })

  it('a Claude create gets no Codex home', async () => {
    const response = await request('/api/agents', 'POST', { name: 'plain-form', description: 'Disposable pilot' })
    expect(response.status).toBe(200)
    expect(store()['plain-form']).toBeUndefined()
    expect(existsSync(join(sandbox, 'store', 'codex-homes', 'plain-form'))).toBe(false)
  })

  it('model and effort go to the store record, never into the agent file', async () => {
    const response = await request('/api/agents', 'POST', { name: 'codex-tuned', description: 'Disposable pilot', engine: 'codex', codexModel: 'gpt-5.1-codex', codexEffort: 'high' })
    expect(response.status).toBe(200)
    expect(store()['codex-tuned']).toMatchObject({ codexModel: 'gpt-5.1-codex', codexEffort: 'high' })
    expect(readAgentEngineConfig('codex-tuned')).toMatchObject({ codexModel: 'gpt-5.1-codex', codexEffort: 'high' })
    const file = JSON.parse(readFileSync(join(agentDir('codex-tuned'), 'agent-config.json'), 'utf-8'))
    expect(file).not.toHaveProperty('codexModel')
    expect(file).not.toHaveProperty('codexEffort')
  })

  it.each([
    ['an argv-unsafe model', { engine: 'codex', codexModel: 'gpt 5' }, 'codexModel must be'],
    ['an argv-unsafe effort', { engine: 'codex', codexEffort: 'hi"gh' }, 'codexEffort must be'],
    // CODEXLAUNCHDASH1213: a value that starts with a dash could read as an option on the launch argv.
    ['a model that starts with a dash', { engine: 'codex', codexModel: '--version' }, 'codexModel must be'],
    ['an effort that starts with a dash', { engine: 'codex', codexEffort: '-high' }, 'codexEffort must be'],
    ['a model on a Claude agent', { codexModel: 'gpt-5' }, 'only valid for engine=codex'],
  ])('refuses %s before anything is created', async (_, extra, message) => {
    const response = await request('/api/agents', 'POST', { name: 'codex-refused', description: 'Disposable pilot', ...extra })
    expect(response.status).toBe(400)
    expect(response.body.error).toContain(message)
    expect(existsSync(agentDir('codex-refused'))).toBe(false)
  })

  it('a PUT of the model and the effort works on a running agent, keeps the home, and null clears', async () => {
    vi.mocked(isAgentRunning).mockReturnValue(true)
    try {
      const set = await request('/api/agents/codex-form', 'PUT', { codexModel: 'gpt-5.1-codex-mini', codexEffort: 'low' })
      expect(set.status).toBe(200)
      expect(readAgentEngineConfig('codex-form')).toEqual({ engine: 'codex', codexConfigDir: join(sandbox, 'store', 'codex-homes', 'codex-form'), codexIdentity: 'seat', codexSandbox: 'full-access', codexModel: 'gpt-5.1-codex-mini', codexEffort: 'low' })
      expect(store()['codex-form'].origin).toBe('api')
      const clear = await request('/api/agents/codex-form', 'PUT', { codexModel: null })
      expect(clear.status).toBe(200)
      expect(readAgentEngineConfig('codex-form')).toEqual({ engine: 'codex', codexConfigDir: join(sandbox, 'store', 'codex-homes', 'codex-form'), codexIdentity: 'seat', codexSandbox: 'full-access', codexEffort: 'low' })
      // An engine field on a running agent is still refused: only the launch values skip the stop.
      expect((await request('/api/agents/codex-form', 'PUT', { codexIdentity: 'overrides' })).status).toBe(409)
    } finally {
      vi.mocked(isAgentRunning).mockReturnValue(false)
    }
  })

  it('a PUT refuses a bad value and leaves the record as it was', async () => {
    const before = store()['codex-form']
    const response = await request('/api/agents/codex-form', 'PUT', { codexEffort: 'a b' })
    expect(response.status).toBe(400)
    expect(store()['codex-form']).toEqual(before)
  })

  it('the shared token cannot set them', async () => {
    const response = await request('/api/agents/codex-form', 'PUT', { codexModel: 'gpt-5' }, { kind: 'token' } as RouteContext['auth'])
    expect(response.status).toBe(403)
    expect(response.body.fields).toEqual(['codexModel'])
  })

  describe('codexBinary (owner-only canary binary)', () => {
    const bin = '/opt/canary/bin/codex'
    // The boundary record file and every file of the agent's folder, as bytes: a refused PUT must leave all of them.
    const snapshot = (agent = 'codex-form') => {
      const files: Record<string, string> = {}
      const walk = (d: string) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, e.name)
          if (e.isDirectory()) walk(p)
          else if (e.isFile()) files[p] = readFileSync(p).toString('base64')
        }
      }
      walk(agentDir(agent))
      return { record: readFileSync(join(sandbox, 'store', 'agent-engine-boundary.json')).toString('base64'), files }
    }
    it('the shared token cannot set it', async () => {
      const response = await request('/api/agents/codex-form', 'PUT', { codexBinary: bin }, { kind: 'token' } as RouteContext['auth'])
      expect(response.status).toBe(403)
      expect(response.body.fields).toEqual(['codexBinary'])
      expect(readAgentEngineConfig('codex-form')).not.toHaveProperty('codexBinary')
    })

    it('the owner session sets it into the record, not agent-config.json; null removes it', async () => {
      const set = await request('/api/agents/codex-form', 'PUT', { codexBinary: bin })
      expect(set.status).toBe(200)
      expect(readAgentEngineConfig('codex-form').codexBinary).toBe(bin)
      expect(store()['codex-form'].codexBinary).toBe(bin)
      const file = JSON.parse(readFileSync(join(agentDir('codex-form'), 'agent-config.json'), 'utf-8'))
      expect(file).not.toHaveProperty('codexBinary')
      const clear = await request('/api/agents/codex-form', 'PUT', { codexBinary: null })
      expect(clear.status).toBe(200)
      expect(readAgentEngineConfig('codex-form')).not.toHaveProperty('codexBinary')
      expect(store()['codex-form']).not.toHaveProperty('codexBinary')
    })

    it('a PUT while the agent runs answers 409 and changes nothing', async () => {
      const before = snapshot()
      vi.mocked(isAgentRunning).mockReturnValue(true)
      try {
        const response = await request('/api/agents/codex-form', 'PUT', { codexBinary: bin })
        expect(response.status).toBe(409)
        expect(String(response.body.error)).toMatch(/stop/i)
        expect(readAgentEngineConfig('codex-form')).not.toHaveProperty('codexBinary')
        // With other fields in the same body: the refusal comes before their writes too.
        const mixed = await request('/api/agents/codex-form', 'PUT', { codexBinary: bin, claudeMd: '# changed by a refused PUT\n', memoryIsolation: true })
        expect(mixed.status).toBe(409)
        expect(String(mixed.body.error)).toMatch(/codexBinary/)
      } finally {
        vi.mocked(isAgentRunning).mockReturnValue(false)
      }
      expect(snapshot()).toEqual(before)
    })

    it.each([
      ['a relative path', 'codex-form', 'bin/codex'],
      ['a parent segment', 'codex-form', '/opt/../codex'],
      ['a control character', 'codex-form', '/opt/co\u0007dex'],
      ['a non-string', 'codex-form', 42],
      ['a Claude agent', 'plain-form', bin],
    ])('an invalid value (%s) answers 400 and changes nothing', async (_label, agent, value) => {
      const before = snapshot(agent)
      const response = await request(`/api/agents/${agent}`, 'PUT', { codexBinary: value, claudeMd: '# changed by a refused PUT\n' })
      expect(response.status).toBe(400)
      expect(String(response.body.error)).toMatch(/codexBinary/)
      expect(snapshot(agent)).toEqual(before)
    })

    // CODEXBINWS1216
    it('a binary inside the agent workspace is refused with 400', async () => {
      const response = await request('/api/agents/codex-form', 'PUT', { codexBinary: join(agentDir('codex-form'), 'bin', 'codex') })
      expect(response.status).toBe(400)
      expect(String(response.body.error)).toMatch(/must not be inside the agent's workspace or its codexConfigDir/)
      expect(readAgentEngineConfig('codex-form')).not.toHaveProperty('codexBinary')
    })

    it('a binary inside the codexConfigDir is refused with 400', async () => {
      const response = await request('/api/agents/codex-form', 'PUT', { codexBinary: join(readAgentEngineConfig('codex-form').codexConfigDir!, 'codex') })
      expect(response.status).toBe(400)
      expect(String(response.body.error)).toMatch(/must not be inside the agent's workspace or its codexConfigDir/)
      expect(readAgentEngineConfig('codex-form')).not.toHaveProperty('codexBinary')
    })
  })
})

// CODEXWEBSEARCH1224: the owner's web search switch of a closed Codex agent.
describe('codexWebSearch', () => {
  const NAME = 'codex-search'
  const TOKEN = { kind: 'token' } as RouteContext['auth']
  const put = (body: unknown, auth?: RouteContext['auth']) => request(`/api/agents/${NAME}`, 'PUT', body, auth)
  const toml = () => readFileSync(join(readAgentEngineConfig(NAME).codexConfigDir!, 'config.toml'), 'utf-8')
  // The PUT asks the Codex a start would run for its version: a stand-in here, never the host's.
  // [during]: a shell line it runs before it answers.
  const codexIs = (version: string | null, during = ':') => {
    const bin = join(sandbox, 'codex-stand-in')
    writeFileSync(bin, `#!/bin/sh\n${during}\n${version === null ? 'exit 1' : `echo 'codex-cli ${version}'`}\n`, { mode: 0o700 })
    vi.stubEnv('MARVEEN_CODEX_BIN', bin)
  }
  // The system is given too, so both answers run on any machine: macOS unless a case says otherwise.
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const systemIs = (value: string) => Object.defineProperty(process, 'platform', { ...realPlatform, value })
  beforeEach(() => { codexIs('0.177.4'); systemIs('darwin') })
  afterEach(() => { vi.unstubAllEnvs(); Object.defineProperty(process, 'platform', realPlatform) })

  it.each(['linux', 'win32'])('on %s it cannot be turned on, by an edit or a create; one already on can be turned off', async (system) => {
    const create = (name: string, extra: Record<string, unknown> = {}) =>
      request('/api/agents', 'POST', { name, description: 'x', engine: 'codex', codexSandbox: 'relay', ...extra })
    const listed = () => listAgentSummaries().find(a => a.name === NAME)
    const refusal = { code: 'web_search_macos_only', error: CODEX_WEB_SEARCH_MACOS_ONLY }
    try {
      expect((await create(NAME)).status).toBe(200)
      expect(listed()).toMatchObject({ codexWebSearchAvailable: true })
      systemIs(system)
      expect(listed()).toMatchObject({ codexWebSearchAvailable: false })
      expect(await put({ codexWebSearch: true })).toMatchObject({ status: 409, body: refusal })
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
      expect(await create('codex-search-new', { codexWebSearch: true })).toMatchObject({ status: 409, body: refusal })
      expect(existsSync(agentDir('codex-search-new'))).toBe(false)

      systemIs('darwin')
      expect((await put({ codexWebSearch: true })).status).toBe(200)
      systemIs(system)
      expect(readAgentEngineConfig(NAME).codexWebSearch).toBe(true)
      expect((await put({ codexWebSearch: false })).status).toBe(200)
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
    } finally {
      for (const name of [NAME, 'codex-search-new']) rmSync(agentDir(name), { recursive: true, force: true })
    }
  })

  it('an older or unreadable Codex refuses the switch at once and stores nothing; turning it off never asks', async () => {
    try {
      expect((await request('/api/agents', 'POST', { name: NAME, description: 'x', engine: 'codex', codexSandbox: 'relay' })).status).toBe(200)
      for (const bad of ['0.177.3', '0.178.0-alpha.1', null]) {
        codexIs(bad)
        const refused = await put({ codexSandbox: 'relay', codexWebSearch: true })
        expect(refused.status).toBe(409)
        expect(refused.body).toMatchObject({ code: 'codex_too_old', needed: '0.177.4', version: bad === '0.177.3' ? bad : null })
        expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
        codexIs('0.177.4')
        expect((await put({ codexWebSearch: true })).status).toBe(200)
        codexIs(bad)
        expect((await put({ codexWebSearch: false })).status).toBe(200)
        expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
      }
    } finally { rmSync(agentDir(NAME), { recursive: true, force: true }) }
  })

  it('a create with the switch on asks the version too: an older or unreadable Codex refuses it and creates nothing', async () => {
    const create = () => request('/api/agents', 'POST', { name: NAME, description: 'x', engine: 'codex', codexSandbox: 'relay', codexWebSearch: true })
    const store = engineBoundaryPath(join(sandbox, 'store'))
    try {
      for (const bad of ['0.177.3', null]) {
        codexIs(bad)
        const before = existsSync(store) ? readFileSync(store, 'utf-8') : null
        const refused = await create()
        expect(refused.status).toBe(409)
        expect(refused.body).toMatchObject({ code: 'codex_too_old', needed: '0.177.4', version: bad })
        expect(existsSync(agentDir(NAME))).toBe(false)
        expect(existsSync(store) ? readFileSync(store, 'utf-8') : null).toBe(before)
      }
      codexIs('0.177.4')
      expect((await create()).status).toBe(200)
      expect(readAgentEngineConfig(NAME).codexWebSearch).toBe(true)
    } finally { rmSync(agentDir(NAME), { recursive: true, force: true }) }
  })

  it('what others write while the version is asked is kept; an agent deleted meanwhile is not made again', async () => {
    try {
      expect((await request('/api/agents', 'POST', { name: NAME, description: 'x', engine: 'codex', codexSandbox: 'relay' })).status).toBe(200)
      const file = join(agentDir(NAME), 'agent-config.json')
      const store = engineBoundaryPath(join(sandbox, 'store'))
      const boundary = JSON.parse(readFileSync(store, 'utf-8'))
      boundary.agents[NAME].codexEffort = 'low'
      writeFileSync(join(sandbox, 'config-meanwhile'), JSON.stringify({ ...(existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : {}), displayName: 'Meanwhile' }))
      writeFileSync(join(sandbox, 'store-meanwhile'), JSON.stringify(boundary))
      codexIs('0.177.4', `cp '${join(sandbox, 'config-meanwhile')}' '${file}' && cp '${join(sandbox, 'store-meanwhile')}' '${store}'`)
      expect((await put({ codexWebSearch: true })).status).toBe(200)
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toMatchObject({ displayName: 'Meanwhile' })
      expect(readAgentEngineConfig(NAME)).toMatchObject({ codexEffort: 'low', codexWebSearch: true })

      codexIs('0.177.4', `rm -rf '${agentDir(NAME)}'`)
      expect((await put({ codexWebSearch: true })).status).toBe(404)
      expect(existsSync(agentDir(NAME))).toBe(false)
    } finally { rmSync(agentDir(NAME), { recursive: true, force: true }) }
  })

  it('a .mcp.json that does not parse is refused by its name, without its text', async () => {
    try {
      expect((await request('/api/agents', 'POST', { name: NAME, description: 'x', engine: 'codex', codexSandbox: 'relay' })).status).toBe(200)
      const mcpJson = join(agentDir(NAME), '.mcp.json')
      writeFileSync(mcpJson, '{"k":quoted-text')
      expect(await put({ codexEffort: 'low', codexSandbox: 'relay' })).toEqual({ status: 400, body: { error: `${mcpJson} is not a valid JSON object` } })
    } finally { rmSync(agentDir(NAME), { recursive: true, force: true }) }
  })

  it('the launcher holds the same limit', () => {
    const [, minor, patch] = CODEX_WEB_SEARCH_MIN.split('.')
    expect(readFileSync(join(resolve('.'), 'scripts/codex-agent.sh'), 'utf-8')).toContain(`(minor < ${minor} || (minor == ${minor} && patch < ${patch}))`)
  })

  it('off by default; the owner turns it on and off, and config.toml follows', async () => {
    try {
      expect((await request('/api/agents', 'POST', { name: NAME, description: 'x', engine: 'codex', codexSandbox: 'relay' })).status).toBe(200)
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
      scaffoldAgentDir(NAME) // the start's render
      expect(toml()).toContain('web_search = "disabled"\n')

      const on = await put({ codexWebSearch: true })
      expect(on.status, JSON.stringify(on.body)).toBe(200)
      expect(readAgentEngineConfig(NAME).codexWebSearch).toBe(true)
      expect(listAgentSummaries().find(a => a.name === NAME)).toMatchObject({ codexWebSearch: true })
      scaffoldAgentDir(NAME)
      expect(toml()).toContain('web_search = "cached"\n')

      // An unrelated engine field keeps the switch; Closed to Open turns it off, and back to Closed leaves it off.
      expect((await put({ codexEffort: 'low' })).status).toBe(200)
      expect(readAgentEngineConfig(NAME).codexWebSearch).toBe(true)
      expect((await put({ codexSandbox: 'full-access' })).status).toBe(200)
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
      expect((await put({ codexSandbox: 'relay' })).status).toBe(200)
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
      scaffoldAgentDir(NAME)
      expect(toml()).toContain('web_search = "disabled"\n')

      expect((await put({ codexWebSearch: true })).status).toBe(200)
      expect((await put({ codexWebSearch: false })).status).toBe(200)
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
      scaffoldAgentDir(NAME)
      expect(toml()).toContain('web_search = "disabled"\n')
    } finally { rmSync(agentDir(NAME), { recursive: true, force: true }) }
  })

  it('refused: the shared token, a running agent, any value but true or false, an open agent', async () => {
    try {
      expect((await request('/api/agents', 'POST', { name: 'codex-search-token', description: 'x', engine: 'codex', codexSandbox: 'relay', codexWebSearch: true }, TOKEN)).body.fields).toEqual(['codexWebSearch'])
      expect(existsSync(agentDir('codex-search-token'))).toBe(false)
      expect((await request('/api/agents', 'POST', { name: NAME, description: 'x', engine: 'codex', codexSandbox: 'relay' })).status).toBe(200)
      const token = await put({ codexWebSearch: true }, TOKEN)
      expect([token.status, token.body.fields]).toEqual([403, ['codexWebSearch']])
      vi.mocked(isAgentRunning).mockReturnValue(true)
      try {
        expect((await put({ codexWebSearch: true })).status).toBe(409)
      } finally { vi.mocked(isAgentRunning).mockReturnValue(false) }
      for (const value of ['live', 'cached', 'indexed', 1, 'true']) {
        const bad = await put({ codexWebSearch: value })
        expect([bad.status, bad.body.error]).toEqual([400, 'codexWebSearch must be true or false'])
      }
      const open = await put({ codexSandbox: 'full-access', codexWebSearch: true })
      expect([open.status, open.body.error]).toEqual([400, `codexWebSearch needs engine 'codex' with codexSandbox 'relay'`])
      expect(readAgentEngineConfig(NAME)).toMatchObject({ codexSandbox: 'relay' })
      expect(readAgentEngineConfig(NAME)).not.toHaveProperty('codexWebSearch')
    } finally { rmSync(agentDir(NAME), { recursive: true, force: true }) }
  })
})

// CODEXBINWS1216: its own codex agent, so the engine switch leaves the 'codex-form' fixture alone.
describe('codexBinary and an engine switch', () => {
  const bin = '/opt/canary/bin/codex'
  it('a switch to claude is refused while a binary is stored, and passes once the codex-only fields are cleared', async () => {
    try {
      expect((await request('/api/agents', 'POST', { name: 'codex-bin-switch', description: 'x', engine: 'codex' })).status).toBe(200)
      expect((await request('/api/agents/codex-bin-switch', 'PUT', { codexBinary: bin })).status).toBe(200)
      const refused = await request('/api/agents/codex-bin-switch', 'PUT', { engine: 'claude' })
      expect(refused.status).toBe(400)
      expect(String(refused.body.error)).toMatch(/is only valid for engine=codex/)
      expect(readAgentEngineConfig('codex-bin-switch').codexBinary).toBe(bin)
      const onlyBinary = await request('/api/agents/codex-bin-switch', 'PUT', { engine: 'claude', codexIdentity: null, codexSandbox: null })
      expect(onlyBinary.status).toBe(400)
      expect(String(onlyBinary.body.error)).toMatch(/codexBinary is only valid for engine=codex/)
      expect(readAgentEngineConfig('codex-bin-switch').codexBinary).toBe(bin)
      const switched = await request('/api/agents/codex-bin-switch', 'PUT', { engine: 'claude', codexBinary: null, codexIdentity: null, codexSandbox: null })
      expect(switched.status, JSON.stringify(switched.body)).toBe(200)
      const after = readAgentEngineConfig('codex-bin-switch')
      expect(after.engine).toBe('claude')
      expect(after).not.toHaveProperty('codexBinary')
    } finally { rmSync(agentDir('codex-bin-switch'), { recursive: true, force: true }) }
  })
})
