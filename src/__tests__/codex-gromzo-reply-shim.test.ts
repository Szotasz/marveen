import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  preflightCodexHome,
  renderCodexConfig,
  renderCodexOverrides,
  scaffoldCodexHome,
  upgradeRelaySeatGromzoShim,
} from '../web/agent-engine.js'

// CODEXGROMZOREPLY1214: a relay-mode Codex agent with Gromzo answers through the relay MCP shim. The shim entry used to
// be rendered only when the agent's .mcp.json named a marveen-dashboard server, which no agent on the owner's install
// does: the agent received Gromzo messages and had no tool to reply.

let projectRoot: string | undefined
vi.mock('../config.js', async original => {
  const config = await original<typeof import('../config.js')>()
  return { ...config, get PROJECT_ROOT() { return projectRoot ?? config.PROJECT_ROOT } }
})

let root: string
let ws: string
let home: string
const AGENT = 'relay-gromzo'
const relay = { profile: 'relay', agentName: AGENT } as const
const noDashboard = { 'aiam-blog': { command: 'node', args: ['/x/blog.mjs'] } }
const SHIM_HEADER = '[mcp_servers."marveen-dashboard"]'

beforeEach(() => {
  vi.stubEnv('HOME', '/marveen-gromzo-shim-fixed/user-home')
  root = mkdtempSync(join(tmpdir(), 'codex-gromzo-shim-'))
  mkdirSync(join(root, '.git'))
  projectRoot = join(root, 'project')
  ws = join(projectRoot, 'ws')
  home = join(root, 'home')
  mkdirSync(ws, { recursive: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  projectRoot = undefined
  rmSync(root, { recursive: true, force: true })
})

const configToml = () => readFileSync(join(home, 'config.toml'), 'utf8')

describe('relay shim for a Gromzo Codex agent (CODEXGROMZOREPLY1214)', () => {
  it('renders the shim for gromzo: true without a marveen-dashboard entry, and only the shim', () => {
    const toml = renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, gromzo: true })
    expect(toml).toContain(SHIM_HEADER)
    expect(toml).toContain(`args = ${JSON.stringify([join(projectRoot!, 'scripts', 'codex-relay', 'mcp-shim.mjs')])}`)
    expect(toml).toContain(`"MARVEEN_AGENT_NAME" = ${JSON.stringify(AGENT)}`)
    expect(toml).toContain(`"MARVEEN_RELAY_DIR" = ${JSON.stringify(join(projectRoot!, 'store', 'codex-relay', AGENT))}`)
    expect(toml).not.toContain('aiam-blog')
    expect(toml).not.toMatch(/token/i)
  })

  it('keeps no MCP server for a relay agent with neither Gromzo nor a marveen-dashboard entry (unchanged)', () => {
    for (const gromzo of [false, undefined]) {
      const toml = renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, gromzo })
      expect(toml).not.toContain('marveen-dashboard')
      expect(toml.trimEnd().endsWith('[mcp_servers]')).toBe(true)
    }
  })

  it('gives the full-access profile nothing new for gromzo: true (Gromzo stays refused there)', () => {
    expect(renderCodexConfig(ws, noDashboard, { gromzo: true })).toBe(renderCodexConfig(ws, noDashboard, {}))
  })

  it('renders the shim in the overrides identity too', () => {
    const over = renderCodexOverrides(ws, noDashboard, { ...relay, codexHome: home, gromzo: true })
    expect(over.some((line) => line.startsWith('mcp_servers.marveen-dashboard.args=') && line.includes('mcp-shim.mjs'))).toBe(true)
    expect(over.join('\n')).not.toContain('aiam-blog')
    expect(renderCodexOverrides(ws, noDashboard, { ...relay, codexHome: home }).join('\n')).not.toContain('marveen-dashboard')
  })

  it('brings an existing Gromzo seat rendered without the shim up to a fresh render, once, and the strict check accepts it', () => {
    scaffoldCodexHome(home, ws, noDashboard, 'seat', relay)
    expect(configToml()).not.toContain('marveen-dashboard')
    scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })
    const upgraded = configToml()
    expect(upgraded).toBe(renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home, gromzo: true }))
    expect(statSync(join(home, 'config.toml')).mode & 0o777).toBe(0o600)
    expect(() => preflightCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })).not.toThrow()
    expect(upgradeRelaySeatGromzoShim(home, ws, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(upgraded)
  })

  it('does not touch a seat without Gromzo, a non-relay seat or the overrides identity', () => {
    scaffoldCodexHome(home, ws, noDashboard, 'seat', relay)
    const before = configToml()
    scaffoldCodexHome(home, ws, noDashboard, 'seat', relay)
    expect(configToml()).toBe(before)
    expect(upgradeRelaySeatGromzoShim(home, ws, 'seat', { agentName: AGENT, codexHome: home, gromzo: true })).toBe(false)
    expect(upgradeRelaySeatGromzoShim(home, ws, 'overrides', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(before)
  })

  it('leaves a seat that already names marveen-dashboard to the strict check, and writes through no link', () => {
    scaffoldCodexHome(home, ws, noDashboard, 'seat', { ...relay, gromzo: true })
    const withShim = configToml()
    expect(upgradeRelaySeatGromzoShim(home, ws, 'seat', { ...relay, codexHome: home, gromzo: true })).toBe(false)
    expect(configToml()).toBe(withShim)
    // a seat without the shim behind a link: refused, the link target is not written
    const target = join(root, 'elsewhere.toml')
    writeFileSync(target, renderCodexConfig(ws, noDashboard, { ...relay, codexHome: home }))
    rmSync(join(home, 'config.toml'))
    symlinkSync(target, join(home, 'config.toml'))
    expect(() => upgradeRelaySeatGromzoShim(home, ws, 'seat', { ...relay, codexHome: home, gromzo: true })).toThrow(/not a plain file/)
    expect(readFileSync(target, 'utf8')).not.toContain('marveen-dashboard')
  })

  it('the agent start and the engine edit pass the agent\'s own gromzo flag (source pin)', () => {
    const scaffold = readFileSync(join(__dirname, '..', 'web', 'agent-scaffold.ts'), 'utf8')
    expect(scaffold).toContain('scaffoldCodexHome(engineConfig.codexConfigDir!, dir, servers, engineConfig.codexIdentity, { profile: engineConfig.codexSandbox, agentName: name, gromzo: readAgentGromzo(name) })')
    const route = readFileSync(join(__dirname, '..', 'web', 'routes', 'agents.ts'), 'utf8')
    expect(route).toContain('preflightCodexHome(nextEngineConfig.codexConfigDir!, agentDir(name), servers, nextEngineConfig.codexIdentity, { profile: nextEngineConfig.codexSandbox, agentName: name, gromzo: readAgentGromzo(name) })')
  })
})
